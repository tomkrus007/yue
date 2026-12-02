//! 企业通讯录（Coremail `oab:*` 私有 RPC）。
//!
//! 为什么是这套结构（见 `doc/Coremail接入路线决策.md` §3、§5 与
//! `doc/Coremail日程与通讯录接入实测.md` §5）：
//!
//! - 企业通讯录**只能**走私有 `POST /coremail/s?func=oab:<method>&sid=<sid>`，而它要求
//!   一张**完整的 Web 会话 Cookie**（`Coremail.sid` / `uid` / `JSESSIONID` /
//!   `tgw_l7_route` / `X-BackEndCookie` …），只带 sid 会被判 `FA_SECURITY`。这些 Cookie
//!   是 HttpOnly，页面 JS 读不到，浏览器之外也拼不出来；
//! - 会话由**内嵌 WebView** 取得：默认用系统钥匙串里的邮箱密码在隐藏窗口里自动填表
//!   （`oab_auto_login`，密码不经过前端、不落盘），失败或需要二次验证时再亮出窗口让
//!   用户自己登录；Cookie 由 `WebviewWindow::cookies()` 从 WebView 的 Cookie 仓库整体读出；
//! - 读 Cookie 之后 HTTP 请求放 Rust 侧发：前端直连要进 capability 白名单，而且会把
//!   Cookie 暴露给页面上下文；Rust 侧只把结构化通讯录结果交给前端。
//!
//! 硬约束：
//! - `sid` / Cookie **只存在内存**，不落盘、不进日志、不回传前端（前端只会拿到
//!   `session` 状态与账号邮箱）；
//! - 会话窗口的「关闭」改成「隐藏」：窗口一销毁 WebView 就没了，Cookie 也就读不到；
//!   隐藏期间关掉后台节流（`BackgroundThrottlingPolicy::Disabled`），让页面自己的保活
//!   心跳继续跑，会话能撑得更久（能撑多久取决于服务端策略，未实测，所以过期是常态路径）；
//! - 私有接口没有版本承诺，所以整套能力只挂在通讯录页，失败不影响邮件与日程。

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::async_runtime::spawn_blocking;
use tauri::webview::cookie::Cookie;
use tauri::{
    AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::contacts_store::{
    ContactsDb, DirNode, Member, MemberHit, MemberSnapshot, NameMatch, TreeSnapshot,
};

/// 会话窗口标签（capability 里只给 `main` 授权，本窗口不需要任何命令权限）。
pub const WINDOW_LABEL: &str = "oab-session";
/// 默认邮箱站点（与 `mail.rs` 的默认一致，前端可用邮箱账号覆盖）。
pub const DEFAULT_HOST: &str = "mail.yuexiu-finance.com";
/// 带它才说明登录成功。
const SESSION_COOKIE: &str = "Coremail.sid";
/// 它的值是 URL 编码后的邮箱，用来给缓存分账号。
const UID_COOKIE: &str = "uid";
/// 登录探测结果的复用时间：窗口开着时前端会轮询状态，避免每轮都打网络。
const PROBE_TTL_SECONDS: i64 = 30;
/// 「窗口还开着、登录没完成」的缓存时间要短：用户刚点完登录，不能让他等 30 秒。
const PENDING_PROBE_TTL_SECONDS: i64 = 3;
/// 自动登录最多等多久；超时后把隐藏窗口亮出来交给用户。
const AUTO_LOGIN_TIMEOUT_MS: u64 = 15_000;
/// 自动登录的轮询间隔（每轮重新注入一次填表脚本，兼容登录重定向）。
const AUTO_LOGIN_POLL_MS: u64 = 400;
/// 检测到会话 Cookie 后再等一会儿，避开登录重定向中途（此时 probe 会误判）。
const AUTO_LOGIN_SETTLE_MS: u64 = 600;
/// 单部门一次拉取的成员上限。
const MEMBER_LIMIT: u32 = 200;
/// 单个部门最多翻页取多少人，防止异常 total 把请求拖死。
const MAX_MEMBER_FETCH: usize = 5000;
/// 全量同步的并发数（再多对服务端不礼貌，也没快多少）。
const SYNC_WORKERS: usize = 4;
/// 全量同步时进度事件的最小间隔（按完成部门数计）。
const SYNC_PROGRESS_STEP: u32 = 8;
/// 这些返回码都表示「会话不可用」，需要让用户重新登录。
const SESSION_CODES: [&str; 4] = [
    "FA_INVALID_SESSION",
    "FA_SECURITY",
    "FA_NEED_LOGIN",
    "FA_NEED_VERIFY_CODE",
];

fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ------------------------------------------------------------------ 错误

/// 通讯录命令的错误。前端按 `code` 决定是弹「登录」还是「重试」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OabError {
    /// `not_logged_in` | `session_expired` | `network` | `server` | `internal`
    pub code: String,
    pub message: String,
}

impl OabError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn not_logged_in() -> Self {
        Self::new("not_logged_in", "还没有登录企业通讯录，请先登录一次")
    }

    fn session(message: impl Into<String>) -> Self {
        Self::new("session_expired", message)
    }
}

/// 把一个服务端返回码映射成错误；`None` 表示成功。
fn error_from_code(code: &str, envelope: &Envelope) -> Option<OabError> {
    if code == "S_OK" || code == "S_PARTIAL_OK" {
        return None;
    }
    let summary = envelope.summary();
    let text = if summary.is_empty() {
        format!("服务端返回 {code}")
    } else {
        format!("{code}: {summary}")
    };
    if SESSION_CODES.contains(&code) {
        Some(OabError::session(text))
    } else {
        Some(OabError::new("server", text))
    }
}

// ------------------------------------------------------------- Cookie jar

/// 一次 Web 会话的 Cookie 快照（只在内存里活着）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CookieJar {
    pub host: String,
    pub sid: String,
    /// 从 `uid` Cookie 解出的账号邮箱（没有就为空）。
    pub account: Option<String>,
    /// 直接塞进请求头的 `name=value; ...`。
    pub header: String,
    pub captured_at: i64,
}

/// `%40` 这类转义（`uid` Cookie 是 `peng.zhiqiang%40yuexiu-finance.com`）。
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 从 WebView 的 Cookie 仓库里挑出属于 `host` 的会话 Cookie。
///
/// `cookies()` 给的是整个应用数据仓库（所有域），必须按域过滤；`None` 表示还没有
/// 登录（没有 `Coremail.sid`）。
pub(crate) fn jar_from_cookies(host: &str, cookies: &[Cookie<'static>]) -> Option<CookieJar> {
    let host = host
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    let mut pairs: Vec<String> = Vec::new();
    let mut sid: Option<String> = None;
    let mut account: Option<String> = None;
    for cookie in cookies {
        let domain = cookie
            .domain()
            .unwrap_or_default()
            .trim_start_matches('.')
            .to_ascii_lowercase();
        // 同域，或 `.yuexiu-finance.com` 这类父域 Cookie（子域 Cookie 不会发给我们，跳过）。
        let owned = !domain.is_empty()
            && (domain == host || host.ends_with(&format!(".{domain}")));
        if !owned {
            continue;
        }
        let name = cookie.name();
        let value = cookie.value();
        if name == SESSION_COOKIE {
            sid = Some(value.to_string());
        } else if name == UID_COOKIE {
            let decoded = percent_decode(value);
            if decoded.contains('@') {
                account = Some(decoded.to_ascii_lowercase());
            }
        }
        pairs.push(format!("{name}={value}"));
    }
    let sid = sid?;
    Some(CookieJar {
        host,
        sid,
        account,
        header: pairs.join("; "),
        captured_at: now_seconds(),
    })
}

/// 从会话窗口读 Cookie；窗口不在（或还没登录）返回 `None`。
fn read_jar(app: &AppHandle, host: &str) -> Result<Option<CookieJar>, String> {
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return Ok(None);
    };
    let cookies = window
        .cookies()
        .map_err(|e| format!("读取网页会话失败：{e}"))?;
    Ok(jar_from_cookies(host, &cookies))
}

// ------------------------------------------------------------- 内存会话

#[derive(Default)]
pub struct OabState {
    inner: Mutex<Inner>,
    /// 全量同步的取消开关（worker 线程共享同一份）。
    cancel: Arc<AtomicBool>,
    /// 是否已有一场全量同步在跑（同一时刻只允许一场，否则写库会互相踩）。
    syncing: Mutex<bool>,
}

#[derive(Default)]
struct Inner {
    jar: Option<CookieJar>,
    /// 最近一次登录探测：`(sid 指纹, 状态, 时间, 说明)`。
    probe: Option<(String, SessionState, i64, Option<String>)>,
}

/// 会话状态（前端据此决定展示「登录」还是「组织树」）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    /// 没开过窗口、也没有会话。
    Closed,
    /// 窗口开着，但还没登录成功（用户正在输密码 / 还要二次验证）。
    Pending,
    /// 会话可用。
    Ready,
    /// 会话被服务端失效，需要重新登录。
    Expired,
    /// 网络或服务端异常，会话状态未知。
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub state: SessionState,
    /// 会话所属邮箱（来自 `uid` Cookie），可空。
    pub account: Option<String>,
    /// 会话窗口是否还在（隐藏也算在）。
    pub window_open: bool,
    /// 最近一次探测时间。
    pub checked_at: Option<i64>,
    /// 给用户看的说明；`null` 表示无异常。
    pub message: Option<String>,
}

impl OabState {
    fn stored_jar(&self, host: &str) -> Option<CookieJar> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.jar.clone())
            .filter(|jar| jar.host == host)
    }

    fn store_jar(&self, jar: &CookieJar) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.jar = Some(jar.clone());
        }
    }

    fn cached_probe(&self, jar: &CookieJar) -> Option<(SessionState, i64, Option<String>)> {
        let inner = self.inner.lock().ok()?;
        let (fingerprint, state, at, message) = inner.probe.as_ref()?;
        let ttl = match state {
            // 登录中的结论一会儿就过时，别拿它挡住下一次真实探测
            SessionState::Pending => PENDING_PROBE_TTL_SECONDS,
            _ => PROBE_TTL_SECONDS,
        };
        if fingerprint != &jar.sid || now_seconds() - at > ttl {
            return None;
        }
        Some((*state, *at, message.clone()))
    }

    fn store_probe(&self, jar: &CookieJar, state: SessionState, message: Option<String>) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.jar = Some(jar.clone());
            inner.probe = Some((jar.sid.clone(), state, now_seconds(), message));
        }
    }

    fn clear(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.jar = None;
            inner.probe = None;
        }
    }

    /// 开始一场全量同步；已有一场在跑时返回 `busy`。
    fn begin_sync(&self) -> Result<Arc<AtomicBool>, OabError> {
        let mut guard = self
            .syncing
            .lock()
            .map_err(|_| OabError::new("internal", "通讯录同步状态不可用"))?;
        if *guard {
            return Err(OabError::new("busy", "企业通讯录正在同步，等这一轮跑完再试"));
        }
        *guard = true;
        self.cancel.store(false, Ordering::SeqCst);
        Ok(self.cancel.clone())
    }

    fn end_sync(&self) {
        if let Ok(mut guard) = self.syncing.lock() {
            *guard = false;
        }
    }

    fn request_cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }
}

/// 取一个能用的会话 Cookie：优先现场从窗口读（可能已重新登录），回落上次快照。
fn active_jar(
    app: &AppHandle,
    state: &OabState,
    host: &str,
) -> Result<CookieJar, OabError> {
    if let Some(jar) = read_jar(app, host).map_err(|e| OabError::new("internal", e))? {
        state.store_jar(&jar);
        return Ok(jar);
    }
    state.stored_jar(host).ok_or_else(OabError::not_logged_in)
}

// --------------------------------------------------------------- 协议层

/// Coremail 的响应信封：`{code, var, total, messages}`。
#[derive(Debug, Default, Deserialize)]
pub(crate) struct Envelope {
    #[serde(default)]
    code: String,
    #[serde(default)]
    var: Option<Value>,
    #[serde(default)]
    total: Option<Value>,
    #[serde(default)]
    messages: Vec<Value>,
}

impl Envelope {
    pub(crate) fn code(&self) -> &str {
        &self.code
    }

    /// 错误摘要（Coremail 把人类可读的原因放在 `messages[0].summary`）。
    pub(crate) fn summary(&self) -> String {
        self.messages
            .iter()
            .find_map(|item| item.get("summary").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string()
    }

    fn var(&self) -> Value {
        self.var.clone().unwrap_or(Value::Null)
    }

    fn total(&self) -> u32 {
        self.total
            .as_ref()
            .and_then(|value| match value {
                Value::Number(number) => number.as_u64(),
                Value::String(text) => text.parse().ok(),
                _ => None,
            })
            .unwrap_or(0) as u32
    }
}

fn json_str(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// `oab:getDirectories` 的递归结果压平成「dn → 父 dn」的数组（父节点一定在前）。
pub(crate) fn flatten_tree(roots: &[Value]) -> Vec<DirNode> {
    let mut out = Vec::new();
    for root in roots {
        flatten_node(root, "", &mut out);
    }
    out
}

fn flatten_node(node: &Value, prefix: &str, out: &mut Vec<DirNode>) {
    let Some(id) = json_str(node, "id") else {
        return;
    };
    // 根节点的 dn 直接用服务端给的（实测是 `a` / `group` 这种短名）；子节点拼路径，
    // 与 `oab:listEx` / `searchEx` 认的 dn 一致。
    let dn = if prefix.is_empty() {
        json_str(node, "dn").unwrap_or_else(|| id.clone())
    } else {
        format!("{prefix}/{id}")
    };
    let child_count = node
        .get("childCount")
        .and_then(|value| match value {
            Value::Number(number) => number.as_u64(),
            Value::String(text) => text.parse().ok(),
            _ => None,
        })
        .unwrap_or(0) as u32;
    out.push(DirNode {
        parent_dn: prefix.to_string(),
        dn: dn.clone(),
        name: json_str(node, "name").unwrap_or_else(|| id.clone()),
        child_count,
        email: json_str(node, "email"),
    });
    if let Some(children) = node.get("ou").and_then(Value::as_array) {
        for child in children {
            flatten_node(child, &dn, out);
        }
    }
}

/// 把 `listEx` / `searchEx` / `autoMatch` 的成员数组统一成 [`Member`]。
///
/// - `listEx` / `autoMatch`：对象，字段是 `@id` / `@type` / `email` / `true_name`；
/// - `searchEx`：实测可能是**邮箱字符串**数组，也可能给对象，两种都吃。
pub(crate) fn parse_people(var: &Value) -> Vec<Member> {
    let Some(items) = var.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        if let Some(email) = item.as_str() {
            let email = email.trim();
            if email.is_empty() {
                continue;
            }
            out.push(Member {
                id: email.to_string(),
                kind: "U".to_string(),
                name: local_part(email),
                email: email.to_string(),
            });
            continue;
        }
        let email = json_str(item, "email").unwrap_or_default();
        if email.is_empty() {
            continue;
        }
        let kind = json_str(item, "@type")
            .or_else(|| json_str(item, "type"))
            .unwrap_or_else(|| "U".to_string());
        let name = json_str(item, "true_name")
            .or_else(|| json_str(item, "name"))
            .unwrap_or_else(|| local_part(&email));
        let id = json_str(item, "@id")
            .or_else(|| json_str(item, "id"))
            .unwrap_or_else(|| email.clone());
        out.push(Member {
            id,
            kind,
            name,
            email,
        });
    }
    out
}

fn local_part(email: &str) -> String {
    email
        .split('@')
        .next()
        .unwrap_or(email)
        .to_string()
}

fn http_client() -> Result<reqwest::blocking::Client, OabError> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent("YX contacts")
        .build()
        .map_err(|e| OabError::new("internal", format!("初始化 HTTP 客户端失败：{e}")))
}

/// 发一次 `oab:*` 调用。请求头与 Stage 0 脚本一致（缺 `Referer` / Cookie 会被判
/// `FA_SECURITY`）。
fn rpc_call(
    client: &reqwest::blocking::Client,
    jar: &CookieJar,
    method: &str,
    params: &Value,
) -> Result<Envelope, OabError> {
    let url = format!(
        "https://{}/coremail/s?func={}&sid={}",
        jar.host, method, jar.sid
    );
    let referer = format!(
        "https://{}/coremail/XT/index.jsp?sid={}",
        jar.host, jar.sid
    );
    let response = client
        .post(&url)
        .header(reqwest::header::ACCEPT, "text/x-json")
        .header(
            reqwest::header::CONTENT_TYPE,
            "text/x-json; tz=\"Asia/Shanghai\"",
        )
        .header(reqwest::header::REFERER, referer)
        .header(reqwest::header::COOKIE, jar.header.as_str())
        .body(params.to_string())
        .send()
        .map_err(|e| OabError::new("network", format!("请求通讯录服务失败：{e}")))?;

    let status = response.status().as_u16();
    let body = response
        .text()
        .map_err(|e| OabError::new("network", format!("读取通讯录响应失败：{e}")))?;
    parse_envelope(method, status, &body)
}

/// 解析一次响应体（纯函数，便于用真实抓包样本做回归）。
fn parse_envelope(method: &str, status: u16, body: &str) -> Result<Envelope, OabError> {
    let trimmed = body.trim();
    let envelope: Envelope = serde_json::from_str(trimmed).map_err(|_| {
        // 会话失效时站点可能直接给一张 HTML 登录页（302/200 都可能），这里按服务端问题报。
        let head: String = trimmed.chars().take(120).collect();
        OabError::new(
            "server",
            format!(
                "{method} 返回非 JSON（HTTP {status}）：{}",
                head.replace('\n', " ")
            ),
        )
    })?;
    if let Some(error) = error_from_code(envelope.code(), &envelope) {
        return Err(error);
    }
    Ok(envelope)
}

/// 探测会话是否真的可用（`getDirectories` 一次要给 400KB，用它太贵）。
fn probe_session(client: &reqwest::blocking::Client, jar: &CookieJar) -> Result<(), OabError> {
    let keyword = jar
        .account
        .as_deref()
        .map(local_part)
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "a".to_string());
    let params = serde_json::json!({
        "keyword": keyword,
        "limit": 1,
        "returnLimit": 1,
        "attrId": ["@id", "@type", "email", "true_name"],
    });
    rpc_call(client, jar, "oab:autoMatch", &params).map(|_| ())
}

fn session_window_url(host: &str) -> Result<Url, String> {
    Url::parse(&format!("https://{host}/")).map_err(|e| format!("通讯录站点地址不合法：{e}"))
}

// ------------------------------------------------------- 部门与成员拉取

/// `oab:listEx` 认的部门 dn 形状。
///
/// 网页版自己的组织树（`X.fe3ef.js` 里的 `ztFmt`）只拼**两段**：
/// `<根目录>/<部门 id>`，即使部门在树的第 7 层也一样（`o` = 把 dn 从第一个 `/`
/// 处截断）。早期实现按完整路径拼 dn，深层部门的 `listEx` 永远返回 0，这才
/// 是「只能看到目录、看不到人」的根因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DnScheme {
    /// `<根目录>/<部门 id>`（与网页版一致，默认）。
    Flat,
    /// 完整路径 `<根>/<子>/<孙>`（旧行为，留作服务端漂移时的兜底）。
    Full,
}

impl DnScheme {
    fn label(self) -> &'static str {
        match self {
            Self::Flat => "flat",
            Self::Full => "full",
        }
    }

    fn other(self) -> Self {
        match self {
            Self::Flat => Self::Full,
            Self::Full => Self::Flat,
        }
    }
}

/// 把组织树里存的完整路径折算成 `listEx` 要的 dn。
pub fn remote_dn(dn: &str, scheme: DnScheme) -> String {
    match scheme {
        DnScheme::Full => dn.to_string(),
        DnScheme::Flat => {
            if !dn.contains('/') {
                return dn.to_string();
            }
            let root = dn.split('/').next().unwrap_or(dn);
            let id = dn.rsplit('/').next().unwrap_or(dn);
            format!("{root}/{id}")
        }
    }
}

/// 拉一页 `listEx`（`total` 是服务端给的直属成员总数）。
fn list_ex_page(
    client: &reqwest::blocking::Client,
    jar: &CookieJar,
    dn: &str,
    start: u32,
    limit: u32,
) -> Result<(Vec<Member>, u32), OabError> {
    let envelope = rpc_call(
        client,
        jar,
        "oab:listEx",
        &serde_json::json!({
            "dn": dn,
            "returnAttrs": ["@id", "@type", "email", "true_name"],
            "start": start,
            "limit": limit,
        }),
    )?;
    Ok((parse_people(&envelope.var()), envelope.total()))
}

/// 按 `start` 翻页取全某个部门的直属成员。
fn fetch_members(
    client: &reqwest::blocking::Client,
    jar: &CookieJar,
    dn: &str,
    limit: u32,
) -> Result<(Vec<Member>, u32), OabError> {
    let mut members: Vec<Member> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut total = 0u32;
    let mut start = 0u32;
    loop {
        let (page, page_total) = list_ex_page(client, jar, dn, start, limit)?;
        let page_len = page.len() as u32;
        total = page_total.max(total).max(members.len() as u32 + page_len);
        if page.is_empty() {
            break;
        }
        let mut added = 0usize;
        for member in page {
            if seen.insert(member.email.to_ascii_lowercase()) {
                members.push(member);
                added += 1;
            }
        }
        start = start.saturating_add(page_len.max(1));
        if members.len() >= total as usize || members.len() >= MAX_MEMBER_FETCH {
            break;
        }
        // 服务端忽略 start 时翻页会原地打转（全是被去重过的同一页），立即收手。
        if added == 0 {
            break;
        }
    }
    total = total.max(members.len() as u32);
    Ok((members, total))
}

/// 交互式取一个部门：先按网页版的 dn 形状要，空结果再退回完整路径。
///
/// 空部门会多打一次请求（很少），换来「服务端改回完整路径也不致于看不到人」。
fn fetch_members_any(
    client: &reqwest::blocking::Client,
    jar: &CookieJar,
    dn: &str,
) -> Result<(Vec<Member>, u32), OabError> {
    let mut last = (Vec::new(), 0u32);
    for scheme in [DnScheme::Flat, DnScheme::Full] {
        let (members, total) = fetch_members(client, jar, &remote_dn(dn, scheme), MEMBER_LIMIT)?;
        if !members.is_empty() {
            return Ok((members, total));
        }
        last = (members, total);
    }
    Ok(last)
}

/// 全量同步前先用几个部门试一下服务端认哪种 dn（大概率一次就中）。
///
/// 只拿**叶子部门**探：深层部门的 dn 在两种形状下不一样，探它才能分辨；浅层部门
/// 两种形状拼出来一样，拿它探测会误判成 Flat。
fn pick_scheme(
    client: &reqwest::blocking::Client,
    jar: &CookieJar,
    nodes: &[DirNode],
) -> DnScheme {
    let leaves: Vec<&DirNode> = nodes.iter().filter(|node| node.child_count == 0).collect();
    let mut candidates: Vec<&DirNode> = leaves.iter().copied().take(4).collect();
    if candidates.is_empty() {
        candidates = nodes.iter().take(5).collect();
    }
    for scheme in [DnScheme::Flat, DnScheme::Full] {
        for node in &candidates {
            if let Ok((members, total)) = list_ex_page(client, jar, &remote_dn(&node.dn, scheme), 0, 5) {
                if total > 0 || !members.is_empty() {
                    return scheme;
                }
            }
        }
    }
    DnScheme::Flat
}

/// 全量同步的进度事件（前端监听 `oab-sync-progress`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    /// `tree`（组织树）或 `members`（各部门成员）。
    pub stage: String,
    pub done: u32,
    pub total: u32,
    /// 已落库的成员数。
    pub members: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSummary {
    pub directories: u32,
    /// 同步后本地库里的成员总数（不是本轮新增）。
    pub members: u32,
    /// 拉取失败但被跳过的部门数（下一轮同步会重试）。
    pub failed: u32,
    pub synced_at: i64,
    pub members_synced_at: i64,
    /// 实际使用的 dn 形状（`flat` / `full`），排障用。
    pub scheme: String,
    pub cancelled: bool,
}

#[derive(Default)]
struct SyncCounters {
    done: AtomicU32,
    members: AtomicU32,
    failed: AtomicU32,
}

/// 并行拉全所有部门的成员并逐个落库。
///
/// 返回 `(本轮拿到的成员数, 失败部门数)`；会话失效会作为 `Err` 返回（已拿到的部分
/// 保留在库里）。取消时提前返回，不报错。
fn sync_members(
    app: &AppHandle,
    db: &ContactsDb,
    jar: &CookieJar,
    account: &str,
    dirs: &[String],
    scheme: DnScheme,
    cancel: &Arc<AtomicBool>,
) -> Result<(u32, u32), OabError> {
    let total = dirs.len() as u32;
    let counters = SyncCounters::default();
    let stop = Mutex::new(None::<OabError>);
    let next = AtomicU32::new(0);
    let workers = SYNC_WORKERS.min(dirs.len()).max(1);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let client = match http_client() {
                    Ok(client) => client,
                    Err(error) => {
                        if let Ok(mut guard) = stop.lock() {
                            guard.get_or_insert(error);
                        }
                        return;
                    }
                };
                loop {
                    if cancel.load(Ordering::SeqCst) {
                        return;
                    }
                    if stop.lock().map(|guard| guard.is_some()).unwrap_or(false) {
                        return;
                    }
                    let index = next.fetch_add(1, Ordering::SeqCst) as usize;
                    let Some(dn) = dirs.get(index) else {
                        return;
                    };
                    match fetch_members(&client, jar, &remote_dn(dn, scheme), MEMBER_LIMIT) {
                        Ok((members, member_total)) => {
                            match db.put_members(account, dn, &members, member_total, now_seconds()) {
                                Ok(()) => {
                                    counters.members.fetch_add(members.len() as u32, Ordering::SeqCst);
                                }
                                Err(error) => {
                                    counters.failed.fetch_add(1, Ordering::SeqCst);
                                    eprintln!("[oab] 写入部门成员失败（{dn}）：{error}");
                                }
                            }
                        }
                        Err(error) => {
                            if error.code == "session_expired" {
                                if let Ok(mut guard) = stop.lock() {
                                    guard.get_or_insert(error);
                                }
                                return;
                            }
                            counters.failed.fetch_add(1, Ordering::SeqCst);
                            eprintln!("[oab] 拉取部门成员失败（{dn}）：{}", error.message);
                        }
                    }
                    let done = counters.done.fetch_add(1, Ordering::SeqCst) + 1;
                    if done % SYNC_PROGRESS_STEP == 0 || done == total {
                        let _ = app.emit(
                            "oab-sync-progress",
                            SyncProgress {
                                stage: "members".to_string(),
                                done,
                                total,
                                members: counters.members.load(Ordering::SeqCst),
                            },
                        );
                    }
                }
            });
        }
    });
    if let Some(error) = stop.into_inner().unwrap_or(None) {
        return Err(error);
    }
    Ok((
        counters.members.load(Ordering::SeqCst),
        counters.failed.load(Ordering::SeqCst),
    ))
}

// ----------------------------------------------------------------- 命令

/// 组装一个会话状态。
fn session_status(
    state: SessionState,
    jar: &CookieJar,
    window_open: bool,
    message: Option<String>,
) -> SessionStatus {
    SessionStatus {
        state,
        account: jar.account.clone(),
        window_open,
        checked_at: Some(now_seconds()),
        message,
    }
}

/// 建（或复用）通讯录会话窗口。`visible = false` 时先隐藏，供自动登录用。
///
/// 关窗一律改成隐藏：WebView 一销毁就读不到会话 Cookie 了，所以只有「退出会话」才
/// `destroy()`；隐藏期间关掉后台节流，让页面自己的保活心跳继续跑。
fn session_window(app: &AppHandle, host: &str, visible: bool) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        if visible {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        return Ok(window);
    }
    let target = session_window_url(host)?;
    let handle = app.clone();
    let window = WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::External(target))
        .title("登录企业通讯录")
        .inner_size(1000.0, 760.0)
        .min_inner_size(720.0, 520.0)
        .center()
        .visible(visible)
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .build()
        .map_err(|e| format!("打开通讯录登录窗口失败：{e}"))?;
    // 关窗改成隐藏：WebView 一销毁就读不到会话 Cookie 了。
    let hider = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = hider.hide();
            let _ = handle.emit("oab-window-hidden", ());
        }
    });
    let _ = app.emit("oab-window-opened", host.to_string());
    Ok(window)
}

/// 打开（或聚焦）企业通讯录的登录窗口。用户在里面登录一次即可。
#[tauri::command]
pub async fn oab_open_window(app: AppHandle, host: Option<String>) -> Result<(), String> {
    let host = host
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    session_window(&app, &host, true).map(|_| ())
}

/// 往登录页注入「填账号密码 + 点登录」的脚本。
///
/// 只做 DOM 赋值与点击：SM2 加密由页面自己的提交逻辑完成，YX 不碰加密、也不存
/// 密码。`__oabAutoLogin` 保证同一张页面只提交一次（登录重定向后会重新注入）。
fn login_fill_script(uid: &str, password: &str) -> String {
    let uid = serde_json::to_string(uid).unwrap_or_else(|_| "\"\"".to_string());
    let password = serde_json::to_string(password).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"(function () {{
  try {{
    if (window.__oabAutoLogin) return 'done';
    // 页面没加载完时按钮事件还没绑，点了也没用：等 readyState 变 complete 再填。
    if (document.readyState !== 'complete') return 'loading';
    var uid = document.querySelector('#uid');
    var pwd = document.querySelector('#password');
    var btn = document.querySelector('button.j-submit');
    if (!uid || !pwd || !btn) return 'wait';
    window.__oabAutoLogin = true;
    uid.value = {uid};
    pwd.value = {password};
    var fake = document.querySelector('#fakePassword');
    if (fake) fake.value = {password};
    [uid, pwd, fake].forEach(function (el) {{
      if (!el) return;
      el.dispatchEvent(new Event('input', {{ bubbles: true }}));
      el.dispatchEvent(new Event('change', {{ bubbles: true }}));
    }});
    btn.click();
    return 'submitted';
  }} catch (e) {{
    window.__oabAutoLogin = false;
    return 'error';
  }}
}})();"#
    )
}

/// 自动登录：用系统钥匙串里的邮箱密码，在**隐藏**窗口里替用户填表登录。
///
/// - 成功：隐藏窗口并返回 `ready`，整个流程用户无感；
/// - 需要二次验证 / 超时：把窗口亮出来交给用户，返回 `pending`；
/// - 钥匙串里没有密码：返回 `not_logged_in`，前端回退到手动登录窗口。
///
/// 密码只在 Rust 内存里过一遍，不经过前端 IPC、不落盘、不进日志。
#[tauri::command]
pub async fn oab_auto_login(
    app: AppHandle,
    state: State<'_, OabState>,
    account_email: Option<String>,
    host: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<SessionStatus, OabError> {
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let email = account_email
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .ok_or_else(OabError::not_logged_in)?;
    let password = spawn_blocking({
        let email = email.clone();
        move || crate::mail::resolve_password(&email, None)
    })
    .await
    .map_err(|e| OabError::new("internal", format!("读取系统钥匙串失败：{e}")))?
    .map_err(|_| OabError::not_logged_in())?;
    let window = session_window(&app, &host, false).map_err(|e| OabError::new("internal", e))?;
    let script = login_fill_script(&email, &password);
    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(AUTO_LOGIN_TIMEOUT_MS)
            .clamp(3_000, 60_000),
    );
    let deadline = Instant::now() + timeout;
    // 同一份 Cookie 只 probe 一次：登录重定向中途 probe 可能误判，别反复打服务端。
    let mut probed_sid: Option<String> = None;
    loop {
        let _ = window.eval(&script);
        if let Some(jar) = read_jar(&app, &host).map_err(|e| OabError::new("internal", e))? {
            if probed_sid.as_deref() != Some(jar.sid.as_str()) {
                // 等重定向稳定后再 probe：登录后可能还要走二次验证。
                tokio::time::sleep(Duration::from_millis(AUTO_LOGIN_SETTLE_MS)).await;
                let settled = read_jar(&app, &host)
                    .map_err(|e| OabError::new("internal", e))?
                    .unwrap_or_else(|| jar.clone());
                probed_sid = Some(settled.sid.clone());
                let probe = settled.clone();
                let result = spawn_blocking(move || {
                    let client = http_client()?;
                    probe_session(&client, &probe)
                })
                .await
                .map_err(|e| OabError::new("internal", format!("探测通讯录会话失败：{e}")))?;
                match result {
                    Ok(()) => {
                        let _ = window.hide();
                        state.store_probe(&settled, SessionState::Ready, None);
                        return Ok(session_status(SessionState::Ready, &settled, true, None));
                    }
                    // 明确要二次验证：立刻亮出窗口让用户完成。
                    Err(error) if error.message.starts_with("FA_NEED_VERIFY_CODE") => {
                        let _ = window.show();
                        let _ = window.set_focus();
                        state.store_probe(
                            &settled,
                            SessionState::Pending,
                            Some(error.message.clone()),
                        );
                        return Ok(session_status(
                            SessionState::Pending,
                            &settled,
                            true,
                            Some(error.message),
                        ));
                    }
                    // 其他失败（重定向中途 / 网络）：继续等，同一份 Cookie 不再重复 probe。
                    Err(_) => {}
                }
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(AUTO_LOGIN_POLL_MS)).await;
    }
    // 超时：亮出窗口让用户接管。
    let _ = window.show();
    let _ = window.set_focus();
    Ok(SessionStatus {
        state: SessionState::Pending,
        account: Some(email),
        window_open: true,
        checked_at: Some(now_seconds()),
        message: Some("自动登录超时，请手动完成登录".to_string()),
    })
}

/// 隐藏登录窗口（会话保留）。
#[tauri::command]
pub async fn oab_hide_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window.hide().map_err(|e| format!("隐藏窗口失败：{e}"))?;
    }
    Ok(())
}

/// 退出通讯录会话：销毁窗口、清内存 Cookie，并清掉该账号的缓存。
#[tauri::command]
pub async fn oab_sign_out(
    app: AppHandle,
    state: State<'_, OabState>,
    db: State<'_, ContactsDb>,
    account: Option<String>,
) -> Result<(), String> {
    state.clear();
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window.destroy().map_err(|e| format!("关闭窗口失败：{e}"))?;
    }
    if let Some(account) = account.map(|value| value.trim().to_ascii_lowercase()) {
        if !account.is_empty() {
            let db = db.inner().clone();
            spawn_blocking(move || db.clear(&account))
                .await
                .map_err(|e| format!("清理通讯录缓存失败：{e}"))??;
        }
    }
    Ok(())
}

/// 会话状态。窗口开着时前端会轮询，结果有 30 秒缓存。
#[tauri::command]
pub async fn oab_status(
    app: AppHandle,
    state: State<'_, OabState>,
    host: Option<String>,
    force: Option<bool>,
) -> Result<SessionStatus, String> {
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let window = app.get_webview_window(WINDOW_LABEL);
    let window_open = window.is_some();
    // 只有「窗口可见」才说明用户正处在登录流程里；自动登录成功后窗口是隐藏的，
    // 此时 probe 失败应当如实报 expired，而不是永远挂成 pending。
    let window_visible = window
        .as_ref()
        .map(|item| item.is_visible().unwrap_or(false))
        .unwrap_or(false);
    let jar = match read_jar(&app, &host)? {
        Some(jar) => Some(jar),
        None => state.stored_jar(&host),
    };
    let Some(jar) = jar else {
        return Ok(SessionStatus {
            state: SessionState::Closed,
            account: None,
            window_open,
            checked_at: None,
            message: None,
        });
    };
    if force != Some(true) {
        if let Some((state_value, at, message)) = state.cached_probe(&jar) {
            return Ok(SessionStatus {
                state: state_value,
                account: jar.account.clone(),
                window_open,
                checked_at: Some(at),
                message,
            });
        }
    }
    let probe_jar = jar.clone();
    let result = spawn_blocking(move || {
        let client = http_client()?;
        probe_session(&client, &probe_jar)
    })
    .await
    .map_err(|e| format!("探测通讯录会话失败：{e}"))?;
    let (session_state, message) = match result {
        Ok(()) => (SessionState::Ready, None),
        Err(error) if error.code == "session_expired" => {
            (SessionState::Expired, Some(error.message))
        }
        Err(error) => (SessionState::Error, Some(error.message)),
    };
    // 窗口还开着 = 用户可能正处在「登录页 → 邮箱首页」的重定向里，Cookie 还没换全
    // （这时探测会拿到 `FA_SECURITY`）。先报 pending 让前端继续轮询，不要一上来就
    // 告诉用户「会话已过期」。
    let session_state = if window_visible && session_state != SessionState::Ready {
        SessionState::Pending
    } else {
        session_state
    };
    state.store_probe(&jar, session_state, message.clone());
    Ok(SessionStatus {
        state: session_state,
        account: jar.account.clone(),
        window_open,
        checked_at: Some(now_seconds()),
        message,
    })
}

/// 只读缓存的组织树（不联网，秒回）。
#[tauri::command]
pub async fn oab_tree(
    db: State<'_, ContactsDb>,
    account_id: String,
) -> Result<TreeSnapshot, String> {
    let db = db.inner().clone();
    spawn_blocking(move || {
        let requested = account_id.trim().to_ascii_lowercase();
        let snapshot = db.tree(&requested)?;
        if !snapshot.nodes.is_empty() || requested.is_empty() {
            return Ok(snapshot);
        }
        // 冷启动时拿不到通讯录会话，前端只能用邮箱账号猜缓存键；猜不中时回退到
        // 最近同步过的账号，免得本地明明有数据却显示为空。
        let latest = db.latest_account()?;
        if latest.is_empty() || latest == requested {
            return Ok(snapshot);
        }
        db.tree(&latest)
    })
    .await
    .map_err(|e| format!("读取通讯录缓存失败：{e}"))?
}

/// 从服务端整体同步组织树（`oab:getDirectories`，实测 3865 节点约 403KB / 150ms）。
#[tauri::command]
pub async fn oab_sync_tree(
    app: AppHandle,
    state: State<'_, OabState>,
    db: State<'_, ContactsDb>,
    account_id: String,
    host: Option<String>,
) -> Result<TreeSnapshot, OabError> {
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let jar = active_jar(&app, &state, &host)?;
    let db = db.inner().clone();
    let probe_jar = jar.clone();
    let account = if account_id.trim().is_empty() {
        jar.account.clone().unwrap_or_default()
    } else {
        account_id.trim().to_ascii_lowercase()
    };
    let synced = spawn_blocking(move || {
        let client = http_client()?;
        let envelope = rpc_call(
            &client,
            &jar,
            "oab:getDirectories",
            &serde_json::json!({
                "recursive": true,
                "attrIds": ["email"],
                "needChildCount": true,
                "depth": 6,
            }),
        )?;
        let nodes = flatten_tree(envelope.var().as_array().cloned().unwrap_or_default().as_slice());
        let synced_at = now_seconds();
        db.replace_tree(&account, &nodes, synced_at)
            .map_err(|e| OabError::new("internal", e))?;
        // 同步组织树不会动成员，把库里已有的成员元信息一并带回去。
        let snapshot = db
            .tree(&account)
            .map_err(|e| OabError::new("internal", e))?;
        Ok::<TreeSnapshot, OabError>(snapshot)
    })
    .await
    .map_err(|e| OabError::new("internal", format!("同步通讯录失败：{e}")))?;
    match &synced {
        Ok(_) => {}
        Err(error) if error.code == "session_expired" => {
            state.store_probe(&probe_jar, SessionState::Expired, Some(error.message.clone()));
        }
        Err(_) => {}
    }
    synced
}

/// 某个部门的直属成员（有缓存先给缓存）。
///
/// 默认**不再因为缓存过期就联网**：数据新鲜度由页面上的「同步」统一负责，展开部门
/// 应该秒开（离线也一样）。要强制回源就传 `force`。
#[tauri::command]
pub async fn oab_members(
    app: AppHandle,
    state: State<'_, OabState>,
    db: State<'_, ContactsDb>,
    account_id: String,
    dn: String,
    host: Option<String>,
    force: Option<bool>,
) -> Result<MemberSnapshot, OabError> {
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let db = db.inner().clone();
    let account = account_id.trim().to_ascii_lowercase();
    if force != Some(true) {
        let cached = db
            .members(&account, &dn)
            .map_err(|e| OabError::new("internal", e))?;
        if let Some(snapshot) = cached {
            return Ok(snapshot);
        }
    }
    let jar = active_jar(&app, &state, &host)?;
    let probe_jar = jar.clone();
    let member_dn = dn.clone();
    let result = spawn_blocking(move || {
        let client = http_client()?;
        let (members, total) = fetch_members_any(&client, &jar, &member_dn)?;
        let fetched_at = now_seconds();
        db.put_members(&account, &member_dn, &members, total, fetched_at)
            .map_err(|e| OabError::new("internal", e))?;
        Ok::<MemberSnapshot, OabError>(MemberSnapshot {
            dn: member_dn,
            members,
            total,
            fetched_at,
        })
    })
    .await
    .map_err(|e| OabError::new("internal", format!("读取部门成员失败：{e}")))?;
    if let Err(error) = &result {
        if error.code == "session_expired" {
            state.store_probe(&probe_jar, SessionState::Expired, Some(error.message.clone()));
        }
    }
    result
}

/// 全量同步：组织树 + 所有部门的直属成员，全部落 `contacts.db`。
///
/// 部门数上千，所以是后台线程池（`SYNC_WORKERS`）慢慢跑，过程通过
/// `oab-sync-progress` 推给前端；`oab_cancel_sync` 可以中途停。
#[tauri::command]
pub async fn oab_sync_all(
    app: AppHandle,
    state: State<'_, OabState>,
    db: State<'_, ContactsDb>,
    account_id: String,
    host: Option<String>,
) -> Result<SyncSummary, OabError> {
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let jar = active_jar(&app, &state, &host)?;
    let db = db.inner().clone();
    let account = if account_id.trim().is_empty() {
        jar.account.clone().unwrap_or_default()
    } else {
        account_id.trim().to_ascii_lowercase()
    };
    if account.is_empty() {
        return Err(OabError::new(
            "internal",
            "还没拿到通讯录账号，请重新登录一次",
        ));
    }
    let cancel = state.begin_sync()?;
    let probe_jar = jar.clone();
    let app_handle = app.clone();
    let result = spawn_blocking(move || -> Result<SyncSummary, OabError> {
        let client = http_client()?;
        let _ = app_handle.emit(
            "oab-sync-progress",
            SyncProgress {
                stage: "tree".to_string(),
                done: 0,
                total: 1,
                members: 0,
            },
        );
        let envelope = rpc_call(
            &client,
            &jar,
            "oab:getDirectories",
            &serde_json::json!({
                "recursive": true,
                "attrIds": ["email"],
                "needChildCount": true,
                "depth": 6,
            }),
        )?;
        let nodes = flatten_tree(envelope.var().as_array().cloned().unwrap_or_default().as_slice());
        // 空树一律当成异常：不能让 replace_tree 把本地已有的组织树抹掉。
        if nodes.is_empty() {
            return Err(OabError::new(
                "server",
                "服务端没有返回任何部门，已放弃本次同步（本地数据不变）",
            ));
        }
        let synced_at = now_seconds();
        db.replace_tree(&account, &nodes, synced_at)
            .map_err(|e| OabError::new("internal", e))?;
        let dirs: Vec<String> = nodes.iter().map(|node| node.dn.clone()).collect();
        let _ = app_handle.emit(
            "oab-sync-progress",
            SyncProgress {
                stage: "members".to_string(),
                done: 0,
                total: dirs.len() as u32,
                members: 0,
            },
        );
        let mut scheme = pick_scheme(&client, &jar, &nodes);
        let mut outcome = sync_members(&app_handle, &db, &jar, &account, &dirs, scheme, &cancel)?;
        // 一个成员都没拿到 = dn 形状猜错了（服务端改回完整路径等），换另一种再跑一遍。
        if outcome.0 == 0 && !cancel.load(Ordering::SeqCst) && !dirs.is_empty() {
            let previous = scheme;
            scheme = scheme.other();
            eprintln!(
                "[oab] 按 {} 形状没拉到成员，改用 {} 重跑一轮",
                previous.label(),
                scheme.label()
            );
            outcome = sync_members(&app_handle, &db, &jar, &account, &dirs, scheme, &cancel)?;
        }
        let cancelled = cancel.load(Ordering::SeqCst);
        let (total, members_synced_at) = db
            .finalize_members(
                &account,
                if cancelled { None } else { Some(now_seconds()) },
            )
            .map_err(|e| OabError::new("internal", e))?;
        Ok(SyncSummary {
            directories: nodes.len() as u32,
            members: total,
            failed: outcome.1,
            synced_at,
            members_synced_at,
            scheme: scheme.label().to_string(),
            cancelled,
        })
    })
    .await
    .map_err(|e| OabError::new("internal", format!("同步通讯录失败：{e}")));
    state.end_sync();
    let summary = result?;
    if let Err(error) = &summary {
        if error.code == "session_expired" {
            state.store_probe(&probe_jar, SessionState::Expired, Some(error.message.clone()));
        }
    }
    summary
}

/// 请求停止正在跑的全量同步（已拉到的部分保留）。
#[tauri::command]
pub async fn oab_cancel_sync(state: State<'_, OabState>) -> Result<(), String> {
    state.request_cancel();
    Ok(())
}

/// 本地通讯录搜索（不联网）：姓名 / 邮箱 / 账号子串匹配。
///
/// 写信补全与日程参会人优先用它；`account_id` 为空时 Rust 侧取最近同步的账号。
#[tauri::command]
pub async fn oab_search_local(
    db: State<'_, ContactsDb>,
    account_id: Option<String>,
    keyword: String,
    limit: Option<u32>,
) -> Result<Vec<MemberHit>, String> {
    let db = db.inner().clone();
    let limit = limit.unwrap_or(8).clamp(1, 50);
    spawn_blocking(move || db.search_members(account_id.as_deref(), &keyword, limit))
        .await
        .map_err(|e| format!("本地搜索通讯录失败：{e}"))?
}

/// 按邮箱批量取姓名（邮件页把收件人/抄送邮箱换成名字）。
///
/// 只查本地 `contacts.db`，不联网、不需要通讯录会话；查不到的邮箱不返回，
/// 由前端继续显示原邮箱。
#[tauri::command]
pub async fn oab_names(
    db: State<'_, ContactsDb>,
    account_id: Option<String>,
    emails: Vec<String>,
) -> Result<Vec<NameMatch>, String> {
    let db = db.inner().clone();
    let emails: Vec<String> = emails.into_iter().take(200).collect();
    spawn_blocking(move || db.names_by_emails(account_id.as_deref(), &emails))
        .await
        .map_err(|e| format!("读取成员姓名失败：{e}"))?
}

/// 全局搜索（`oab:searchEx`：必须带 `dn` + `recursive`，否则永远空）。
///
/// 组织树有三个并列根目录（`越秀资本` / `集团通讯录` / `特殊账号`），`searchEx` 一次只
/// 搜一棵，所以按根目录逐个查再合并；前端传空（比如树还没同步）时退回实测能用的 `a`。
#[tauri::command]
pub async fn oab_search(
    app: AppHandle,
    state: State<'_, OabState>,
    host: Option<String>,
    keyword: String,
    dns: Option<Vec<String>>,
    limit: Option<u32>,
) -> Result<Vec<Member>, OabError> {
    let keyword = keyword.trim().to_string();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let jar = active_jar(&app, &state, &host)?;
    let limit = limit.unwrap_or(20).clamp(1, 50);
    let roots: Vec<String> = dns
        .unwrap_or_default()
        .into_iter()
        .map(|dn| dn.trim().to_string())
        .filter(|dn| !dn.is_empty())
        .take(5)
        .collect();
    let roots = if roots.is_empty() {
        vec!["a".to_string()]
    } else {
        roots
    };
    let probe_jar = jar.clone();
    let result = spawn_blocking(move || {
        let client = http_client()?;
        let mut members: Vec<Member> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        let mut last_error: Option<OabError> = None;
        for dn in &roots {
            let envelope = match rpc_call(
                &client,
                &jar,
                "oab:searchEx",
                &serde_json::json!({
                    "dn": dn,
                    "recursive": true,
                    "conditions": [{
                        "field": "@general",
                        "operator": "contains",
                        "operand": keyword,
                    }],
                    "limit": limit,
                }),
            ) {
                Ok(envelope) => envelope,
                Err(error) if error.code == "session_expired" => return Err(error),
                Err(error) => {
                    last_error = Some(error);
                    continue;
                }
            };
            for member in parse_people(&envelope.var()) {
                let key = member.email.to_ascii_lowercase();
                if seen.contains(&key) {
                    continue;
                }
                seen.push(key);
                members.push(member);
                if members.len() >= limit as usize {
                    return Ok(members);
                }
            }
        }
        if members.is_empty() {
            if let Some(error) = last_error {
                return Err(error);
            }
        }
        Ok(members)
    })
    .await
    .map_err(|e| OabError::new("internal", format!("搜索通讯录失败：{e}")))?;
    if let Err(error) = &result {
        if error.code == "session_expired" {
            state.store_probe(&probe_jar, SessionState::Expired, Some(error.message.clone()));
        }
    }
    result
}

/// 写信收件人补全（`oab:autoMatch`：Stage 0 实测最省事的一个）。
#[tauri::command]
pub async fn oab_auto_match(
    app: AppHandle,
    state: State<'_, OabState>,
    host: Option<String>,
    keyword: String,
    limit: Option<u32>,
) -> Result<Vec<Member>, OabError> {
    let keyword = keyword.trim().to_string();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }
    let host = host
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_HOST.to_string());
    let jar = active_jar(&app, &state, &host)?;
    let probe_jar = jar.clone();
    let limit = limit.unwrap_or(8).clamp(1, 20);
    let result = spawn_blocking(move || {
        let client = http_client()?;
        let envelope = rpc_call(
            &client,
            &jar,
            "oab:autoMatch",
            &serde_json::json!({
                "keyword": keyword,
                "limit": limit,
                "returnLimit": limit,
                "attrId": ["@id", "@type", "email", "true_name"],
            }),
        )?;
        Ok::<Vec<Member>, OabError>(parse_people(&envelope.var()))
    })
    .await
    .map_err(|e| OabError::new("internal", format!("查询收件人失败：{e}")))?;
    match &result {
        Ok(_) => {}
        Err(error) if error.code == "session_expired" => {
            state.store_probe(
                &probe_jar,
                SessionState::Expired,
                Some(error.message.clone()),
            );
        }
        Err(_) => {}
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cookie(name: &str, value: &str, domain: &str) -> Cookie<'static> {
        Cookie::build((name.to_string(), value.to_string()))
            .domain(domain.to_string())
            .path("/".to_string())
            .build()
    }

    #[test]
    fn percent_decode_handles_encoded_at() {
        assert_eq!(
            percent_decode("peng.zhiqiang%40yuexiu-finance.com"),
            "peng.zhiqiang@yuexiu-finance.com"
        );
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("bad%zz"), "bad%zz");
    }

    #[test]
    fn jar_takes_only_the_target_host_and_extracts_account() {
        let cookies = vec![
            cookie("Coremail.sid", "sid-value", "mail.yuexiu-finance.com"),
            cookie("uid", "peng.zhiqiang%40yuexiu-finance.com", "mail.yuexiu-finance.com"),
            cookie("JSESSIONID", "js", "mail.yuexiu-finance.com"),
            cookie("Coremail.sid", "other", "coremail.yuexiu.com"),
            cookie("auth_token_saaslink_sso_cookie", "x", "www.bingolink.biz"),
        ];
        let jar = jar_from_cookies("mail.yuexiu-finance.com", &cookies).expect("有会话");
        assert_eq!(jar.sid, "sid-value");
        assert_eq!(
            jar.account.as_deref(),
            Some("peng.zhiqiang@yuexiu-finance.com")
        );
        assert_eq!(jar.header, "Coremail.sid=sid-value; uid=peng.zhiqiang%40yuexiu-finance.com; JSESSIONID=js");
    }

    #[test]
    fn jar_accepts_parent_domain_cookies() {
        let cookies = vec![
            cookie("Coremail.sid", "sid", ".yuexiu-finance.com"),
            cookie("tgw_l7_route", "route", "yuexiu-finance.com"),
        ];
        let jar = jar_from_cookies("mail.yuexiu-finance.com", &cookies).expect("父域 Cookie 也算");
        assert_eq!(jar.sid, "sid");
        assert!(jar.header.contains("tgw_l7_route=route"));
    }

    #[test]
    fn jar_is_none_without_session_cookie() {
        let cookies = vec![cookie("locale", "zh_CN", "mail.yuexiu-finance.com")];
        assert!(jar_from_cookies("mail.yuexiu-finance.com", &cookies).is_none());
    }

    #[test]
    fn flatten_tree_builds_dn_paths_like_the_probe() {
        let roots = vec![json!({
            "id": "a",
            "name": "越秀资本",
            "childCount": 2,
            "ou": [
                { "id": "disable", "name": "特殊账号", "childCount": 0 },
                {
                    "id": "1",
                    "name": "办公室",
                    "childCount": 1,
                    "ou": [{ "id": "9", "name": "综合组", "childCount": 0 }]
                }
            ]
        })];
        let nodes = flatten_tree(&roots);
        let pairs: Vec<(&str, &str, &str)> = nodes
            .iter()
            .map(|node| (node.dn.as_str(), node.parent_dn.as_str(), node.name.as_str()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("a", "", "越秀资本"),
                ("a/disable", "a", "特殊账号"),
                ("a/1", "a", "办公室"),
                ("a/1/9", "a/1", "综合组"),
            ]
        );
    }

    #[test]
    fn flatten_tree_prefers_server_dn_for_roots() {
        let roots = vec![json!({ "id": "root", "dn": "group", "name": "集团" })];
        let nodes = flatten_tree(&roots);
        assert_eq!(nodes[0].dn, "group");
        assert_eq!(nodes[0].parent_dn, "");
        assert_eq!(nodes[0].child_count, 0);
    }

    #[test]
    fn parse_list_ex_members() {
        let var = json!([
            { "@id": "u1", "@type": "U", "email": "a@x.com", "true_name": "张三" },
            { "@id": "e1", "@type": "X", "email": "b@outside.com", "true_name": "李四" },
            { "@type": "U", "email": "" }
        ]);
        let members = parse_people(&var);
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].name, "张三");
        assert_eq!(members[1].kind, "X");
        assert_eq!(members[1].id, "e1");
    }

    #[test]
    fn parse_search_ex_strings() {
        // `oab:searchEx` 实测直接回邮箱字符串。
        let var = json!(["zhang.san@yuexiu-finance.com", "", "li.si@yuexiu-finance.com"]);
        let members = parse_people(&var);
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].name, "zhang.san");
        assert_eq!(members[0].email, "zhang.san@yuexiu-finance.com");
        assert_eq!(members[0].kind, "U");
    }

    #[test]
    fn parse_auto_match_objects_without_ids() {
        let var = json!([{ "@type": "U", "email": "peng.zhiqiang@x.com", "true_name": "彭志强" }]);
        let members = parse_people(&var);
        assert_eq!(members[0].id, "peng.zhiqiang@x.com");
        assert_eq!(members[0].name, "彭志强");
    }

    #[test]
    fn session_codes_map_to_session_expired() {
        let envelope = Envelope {
            code: "FA_INVALID_SESSION".into(),
            messages: vec![json!({ "summary": "会话已失效" })],
            ..Default::default()
        };
        // Stage 0 复测时用过期 Cookie 打真实服务端，返回的就是这个码。
        let error = error_from_code("FA_INVALID_SESSION", &envelope).expect("应报错");
        assert_eq!(error.code, "session_expired");
        assert!(error.message.contains("会话已失效"));

        let security = Envelope {
            code: "FA_SECURITY".into(),
            ..Default::default()
        };
        assert_eq!(
            error_from_code("FA_SECURITY", &security).unwrap().code,
            "session_expired"
        );
    }

    #[test]
    fn success_and_other_codes() {
        let ok = Envelope {
            code: "S_OK".into(),
            ..Default::default()
        };
        assert!(error_from_code("S_OK", &ok).is_none());
        let other = Envelope {
            code: "FA_INVALID_PARAMETER".into(),
            messages: vec![json!({ "summary": "参数错误" })],
            ..Default::default()
        };
        let error = error_from_code("FA_INVALID_PARAMETER", &other).unwrap();
        assert_eq!(error.code, "server");
        assert!(error.message.contains("FA_INVALID_PARAMETER"));
    }

    #[test]
    fn envelope_total_accepts_number_and_string() {
        let number: Envelope = serde_json::from_str(r#"{"code":"S_OK","total":7}"#).unwrap();
        assert_eq!(number.total(), 7);
        let text: Envelope = serde_json::from_str(r#"{"code":"S_OK","total":"12"}"#).unwrap();
        assert_eq!(text.total(), 12);
    }

    #[test]
    fn parse_envelope_reads_tree_payload() {
        // 形状取自 Stage 0 实测（根目录 3 个、`ou` 递归、childCount 是数字）。
        let body = r#"{"code":"S_OK","var":[{"id":"a","name":"越秀资本","childCount":1,
            "ou":[{"id":"1","name":"办公室","childCount":0}]}],"total":0}"#;
        let envelope = parse_envelope("oab:getDirectories", 200, body).unwrap();
        let nodes = flatten_tree(envelope.var().as_array().unwrap());
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[1].dn, "a/1");
    }

    #[test]
    fn parse_envelope_rejects_html_login_page() {
        // 会话失效时站点可能直接回登录页（HTTP 200 + HTML），不能当成空结果。
        let error = parse_envelope("oab:listEx", 200, "<!DOCTYPE html>\n<html>登录</html>")
            .expect_err("应报错");
        assert_eq!(error.code, "server");
        assert!(error.message.contains("HTTP 200"));
        assert!(error.message.contains("oab:listEx"));
    }

    #[test]
    fn parse_envelope_maps_security_rejection() {
        // 只带 sid 不带完整 Cookie 时实测就是这个码（HTTP 202）。
        let body = r#"{"code":"FA_SECURITY","messages":[{"summary":"Cookie not matched!"}]}"#;
        let error = parse_envelope("oab:getDirectories", 202, body).expect_err("应报错");
        assert_eq!(error.code, "session_expired");
        assert!(error.message.contains("Cookie not matched"));
    }

    #[test]
    fn parse_envelope_passes_through_success() {
        let envelope = parse_envelope("oab:autoMatch", 200, r#"{"code":"S_OK","var":[]}"#).unwrap();
        assert_eq!(envelope.code(), "S_OK");
        assert!(parse_people(&envelope.var()).is_empty());
    }

    #[test]
    fn probe_ttl_constants_are_sane() {
        assert!(PENDING_PROBE_TTL_SECONDS < PROBE_TTL_SECONDS);
        assert!(MEMBER_LIMIT > 0);
        assert!(MAX_MEMBER_FETCH as u32 >= MEMBER_LIMIT);
        assert!(SYNC_WORKERS >= 1);
    }

    #[test]
    fn remote_dn_uses_two_segments_like_webmail() {
        // 网页版组织树只拼 `<根>/<部门 id>`，深层部门也一样。
        assert_eq!(remote_dn("a", DnScheme::Flat), "a");
        assert_eq!(remote_dn("a/1", DnScheme::Flat), "a/1");
        assert_eq!(
            remote_dn("b/0141d2336dfb5b498535ec61023716c0/2ed94c40c1b31a4e8f2817eec0bf9fa8", DnScheme::Flat),
            "b/2ed94c40c1b31a4e8f2817eec0bf9fa8"
        );
        assert_eq!(
            remote_dn("b/0141d2336dfb5b498535ec61023716c0/2ed94c40c1b31a4e8f2817eec0bf9fa8", DnScheme::Full),
            "b/0141d2336dfb5b498535ec61023716c0/2ed94c40c1b31a4e8f2817eec0bf9fa8"
        );
        assert_eq!(DnScheme::Flat.other(), DnScheme::Full);
        assert_eq!(DnScheme::Full.other(), DnScheme::Flat);
    }
}
