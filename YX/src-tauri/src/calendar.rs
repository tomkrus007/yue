//! 日程（CalDAV）与会议邀请（iMIP）。
//!
//! 同步策略：集合级 `ctag` 判断是否需要拉取；需要时 `PROPFIND Depth:1` 取每事件
//! `etag`，只对变化的 href 发 `calendar-multiget`，再按 href 集合对齐本地删除。
//! Coremail 已实测支持 `calendar-multiget`（Stage 2 探测，见
//! `doc/Coremail接入路线决策.md` §6.5）。
//!
//! 认证复用邮件保存在本地数据库的密码（`mail::resolve_password`），不新增密码存储。
//! 首期展开 `FREQ=DAILY/WEEKLY/MONTHLY` 的 `RRULE`（含 `INTERVAL` / `COUNT` /
//! `UNTIL` / `BYDAY` / `BYMONTHDAY`）；`RECURRENCE-ID` 覆盖与取消按 UID 对齐。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use chrono::{Datelike, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use dom_query::Document;
use lettre::message::header::ContentType;
use lettre::message::{Mailbox, MultiPart, SinglePart};
use lettre::{Message, Transport};
use serde::{Deserialize, Serialize};
use tauri::State;
use url::Url;

use crate::db::Db;
use crate::calendar_store::{
    normalize_role, CalendarAttendee, CalendarAttendeeInput, CalendarCollectionRow, CalendarDb,
    CalendarDraft, CalendarEvent, CalendarSyncResult,
};
use crate::mail::{html_to_text, resolve_password, MailAccount};
use crate::mail_transport::smtp_transport;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const MULTIGET_BATCH: usize = 40;
const PROPFIND_ETAG: &str = "<d:getetag/>";
const PROPFIND_COLLECTION: &str = "<d:resourcetype/><d:displayname/><cs:getctag/>";
const INVITE_HTML_PROPERTY: &str = "X-YX-INVITE-HTML";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarVerify {
    pub principal: String,
    pub home: String,
    pub collections: Vec<CalendarCollectionRow>,
    pub default_collection: String,
}

/// 邮件正文里附带的 iCalendar（iMIP）处理结果，用于在邮件详情里提示用户。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MailCalendar {
    /// `REQUEST` / `REPLY` / `CANCEL`。
    pub method: String,
    pub uid: String,
    pub summary: String,
    /// `applied`（已回写）/ `imported`（已导入）/ `existing`（本地已有）/
    /// `ignored`（无需处理）/ `error`（解析或写库失败）。
    pub action: String,
    pub detail: String,
    /// 本地日程的 href；空串表示本地没有可跳转的事件（前端据此决定是否给「查看日程」）。
    #[serde(default)]
    pub href: String,
    /// 本地日程所属日历集合（多日历时用来切到正确的那一个）；空串表示未知。
    #[serde(default)]
    pub collection: String,
    /// 本地日程开始时间（Unix 毫秒），用于深链定位到对应月份；0 表示未知。
    #[serde(default)]
    pub start_at: i64,
}

/// 撤销会议的结果。
///
/// `event` 是更新后的本地事件（`imip:` 副本撤销后为 `None`），`notified` 是成功通知到的
/// 参会人数；`warning` 非空表示「日程已取消，但通知没发出去」——这种情况不能报错，
/// 否则用户会以为撤销失败而重复操作。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarCancel {
    pub event: Option<CalendarEvent>,
    pub notified: usize,
    pub warning: Option<String>,
}

#[derive(Debug, Clone)]
struct RemoteEntry {
    href: String,
    etag: String,
}

#[derive(Debug)]
struct Discovery {
    principal: String,
    home: String,
    collections: Vec<CalendarCollectionRow>,
}

/// CalDAV 客户端：Basic 认证 + 手工 Cookie（Coremail 前置代理按
/// `tgw_l7_route` 做后端亲和，丢了会把写请求打到别的节点）。
struct CaldavClient {
    http: reqwest::Client,
    user: String,
    password: String,
    cookies: Mutex<HashMap<String, String>>,
}

struct DavResponse {
    status: u16,
    body: String,
    url: String,
}

impl CaldavClient {
    fn new(user: &str, password: &str) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| format!("初始化 CalDAV 客户端失败：{e}"))?;
        Ok(Self {
            http,
            user: user.to_string(),
            password: password.to_string(),
            cookies: Mutex::new(HashMap::new()),
        })
    }

    fn cookie_header(&self) -> Option<String> {
        let jar = self.cookies.lock().ok()?;
        if jar.is_empty() {
            return None;
        }
        Some(
            jar.iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }

    fn absorb_cookies(&self, headers: &reqwest::header::HeaderMap) {
        let Ok(mut jar) = self.cookies.lock() else {
            return;
        };
        for value in headers.get_all(reqwest::header::SET_COOKIE).iter() {
            let Ok(text) = value.to_str() else { continue };
            let pair = text.split(';').next().unwrap_or_default();
            if let Some((key, val)) = pair.split_once('=') {
                jar.insert(key.trim().to_string(), val.trim().to_string());
            }
        }
    }

    async fn request(
        &self,
        method: &str,
        url: &str,
        depth: Option<u8>,
        body: Option<&str>,
        content_type: Option<&str>,
        extra: &[(&str, String)],
    ) -> Result<DavResponse, String> {
        let mut current = url.to_string();
        let mut method = method.to_string();
        let mut body = body;
        // 调用方可能已经在 `extra` 里给了 Content-Type；这里不能再追加一次，
        // 否则线上请求会出现两个 Content-Type，Coremail 的 WAF 直接回 403。
        let has_content_type = extra
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("content-type"));
        for _ in 0..8 {
            let verb = reqwest::Method::from_bytes(method.as_bytes())
                .map_err(|e| format!("非法 CalDAV 方法 {method}：{e}"))?;
            // 国内网络下 TLS 握手有概率被中途掐断，reqwest 只会报
            // 「error sending request」；幂等方法重试几次基本都能恢复。
            // PUT 可能已经写进服务端，不重试，避免重复创建或 412。
            let attempts: u64 = if is_idempotent(&method) { 3 } else { 1 };
            let mut last_error = String::new();
            let mut sent: Option<reqwest::Response> = None;
            for attempt in 0..attempts {
                let mut req = self
                    .http
                    .request(verb.clone(), &current)
                    .basic_auth(&self.user, Some(&self.password));
                if let Some(depth) = depth {
                    req = req.header("Depth", depth.to_string());
                }
                for (key, value) in extra {
                    req = req.header(*key, value);
                }
                if let Some(cookie) = self.cookie_header() {
                    req = req.header("Cookie", cookie);
                }
                if let Some(payload) = body {
                    req = req.body(payload.to_string());
                    if !has_content_type {
                        req = req.header(
                            "Content-Type",
                            content_type.unwrap_or("application/xml; charset=utf-8"),
                        );
                    }
                }
                match req.send().await {
                    Ok(response) => {
                        sent = Some(response);
                        break;
                    }
                    Err(e) => {
                        last_error = error_chain(&e);
                        if attempt + 1 < attempts {
                            let backoff = Duration::from_millis(400 * (attempt + 1));
                            tokio::time::sleep(backoff).await;
                        }
                    }
                }
            }
            let Some(response) = sent else {
                return Err(format!("访问 CalDAV 失败：{last_error}"));
            };
            self.absorb_cookies(response.headers());
            let status = response.status();
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            if status.is_redirection() {
                if let Some(location) = location {
                    let base = Url::parse(&current)
                        .map_err(|e| format!("URL 无效（{current}）：{e}"))?;
                    let next = base
                        .join(&location)
                        .map_err(|e| format!("解析重定向地址失败：{e}"))?;
                    current = next.to_string();
                    if status.as_u16() == 303 {
                        method = "GET".to_string();
                        body = None;
                    }
                    continue;
                }
            }
            let text = response.text().await.unwrap_or_default();
            return Ok(DavResponse {
                status: status.as_u16(),
                body: text,
                url: current,
            });
        }
        Err("CalDAV 重定向次数过多".into())
    }

    async fn propfind(
        &self,
        url: &str,
        props: &str,
        depth: u8,
    ) -> Result<DavResponse, String> {
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
             <d:propfind xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\" \
             xmlns:cs=\"http://calendarserver.org/ns/\"><d:prop>{props}</d:prop></d:propfind>"
        );
        self.request("PROPFIND", url, Some(depth), Some(&body), None, &[])
            .await
    }
}

fn local_tag(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

/// 幂等的 DAV 方法：传输层失败可以安全重试（PUT 不在内，可能已写入服务端）。
fn is_idempotent(method: &str) -> bool {
    matches!(
        method,
        "PROPFIND" | "REPORT" | "GET" | "HEAD" | "OPTIONS" | "DELETE"
    )
}

/// reqwest 的 `Display` 只给「error sending request」，真正原因（TLS 被掐断、
/// DNS、超时等）在 source 链里；拼进错误文案才有排查价值。
fn error_chain(e: &dyn std::error::Error) -> String {
    let mut text = e.to_string();
    let mut source = e.source();
    while let Some(err) = source {
        let detail = err.to_string();
        if !text.contains(&detail) {
            text.push_str("：");
            text.push_str(&detail);
        }
        source = err.source();
    }
    text
}

fn child_href(node: roxmltree::Node<'_, '_>) -> Option<String> {
    node.children()
        .find(|child| child.is_element() && local_tag(child.tag_name().name()) == "href")
        .and_then(|child| child.text())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn first_text(node: roxmltree::Node<'_, '_>, name: &str) -> Option<String> {
    node.descendants()
        .find(|child| child.is_element() && local_tag(child.tag_name().name()) == name)
        .and_then(|child| child.text())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn xml_document(body: &str) -> Result<roxmltree::Document<'_>, String> {
    roxmltree::Document::parse(body).map_err(|e| format!("解析 CalDAV 响应失败：{e}"))
}

fn join(base: &str, href: &str) -> Result<String, String> {
    let base = Url::parse(base).map_err(|e| format!("URL 无效（{base}）：{e}"))?;
    base.join(href)
        .map(|url| url.to_string())
        .map_err(|e| format!("解析资源地址失败：{e}"))
}

/// 发现 principal、calendar-home 与所有日历集合。
async fn discover(client: &CaldavClient, host: &str) -> Result<Discovery, String> {
    let start = format!("https://{host}/.well-known/caldav");
    let well_known = client
        .propfind(&start, "<d:current-user-principal/>", 0)
        .await?;
    if well_known.status != 207 {
        return Err(format!("CalDAV 发现失败：HTTP {}", well_known.status));
    }
    let doc = xml_document(&well_known.body)?;
    let principal_href = doc
        .descendants()
        .find(|node| {
            node.is_element() && local_tag(node.tag_name().name()) == "current-user-principal"
        })
        .and_then(child_href)
        .ok_or_else(|| "CalDAV 未返回 current-user-principal".to_string())?;
    let principal = join(&well_known.url, &principal_href)?;

    let principal_res = client
        .propfind(&principal, "<c:calendar-home-set/>", 0)
        .await?;
    if principal_res.status != 207 {
        return Err(format!("读取日历首页失败：HTTP {}", principal_res.status));
    }
    let doc = xml_document(&principal_res.body)?;
    let home_href = doc
        .descendants()
        .find(|node| node.is_element() && local_tag(node.tag_name().name()) == "calendar-home-set")
        .and_then(child_href)
        .ok_or_else(|| "CalDAV 未返回 calendar-home-set".to_string())?;
    let home = join(&principal, &home_href)?;

    let home_res = client
        .propfind(&home, PROPFIND_COLLECTION, 1)
        .await?;
    if home_res.status != 207 {
        return Err(format!("列日历失败：HTTP {}", home_res.status));
    }
    let doc = xml_document(&home_res.body)?;
    let mut collections: Vec<CalendarCollectionRow> = Vec::new();
    for response in doc
        .descendants()
        .filter(|node| node.is_element() && local_tag(node.tag_name().name()) == "response")
    {
        let Some(href) = child_href(response) else {
            continue;
        };
        let url = join(&home_res.url, &href)?;
        if !url.ends_with('/') {
            continue;
        }
        if url.trim_end_matches('/') == home.trim_end_matches('/') {
            continue;
        }
        let is_calendar = response.descendants().any(|node| {
            node.is_element() && local_tag(node.tag_name().name()) == "calendar"
        });
        if !is_calendar {
            continue;
        }
        let lower = url.to_ascii_lowercase();
        if lower.contains("/inbox") || lower.contains("/outbox") || lower.contains("/notification")
        {
            continue;
        }
        let display = first_text(response, "displayname").unwrap_or_else(|| "未命名日历".into());
        // Coremail / Exchange 会把「同步问题」等系统文件夹也当成日历集合暴露出来，
        // 里面有冲突副本，混进日历选择器只会让人困惑，直接跳过。
        if is_system_calendar(&display, &url) {
            continue;
        }
        collections.push(CalendarCollectionRow {
            href: url,
            display,
            ctag: first_text(response, "getctag").unwrap_or_default(),
            events: 0,
        });
    }
    if collections.is_empty() {
        return Err("账号下没有可用的 CalDAV 日历".into());
    }
    collections.sort_by(|a, b| {
        let a_default = a.href.trim_end_matches('/').ends_with("/default");
        let b_default = b.href.trim_end_matches('/').ends_with("/default");
        b_default.cmp(&a_default).then_with(|| a.display.cmp(&b.display))
    });
    Ok(Discovery {
        principal,
        home,
        collections,
    })
}

/// 日历选择器里要跳过的系统集合（冲突副本、同步失败记录等）。
fn is_system_calendar(display: &str, href: &str) -> bool {
    let name = display.trim().to_ascii_lowercase();
    let known = [
        "同步问题",
        "冲突",
        "本地失败",
        "服务器失败",
        "sync issues",
        "conflicts",
        "local failures",
        "server failures",
    ];
    if known.iter().any(|item| name == *item) {
        return true;
    }
    let href = href.to_ascii_lowercase();
    [
        "syncissues",
        "sync-issues",
        "conflicts",
        "localfailures",
        "local-failures",
        "serverfailures",
        "server-failures",
    ]
    .iter()
    .any(|item| href.contains(item))
}

fn pick_collection<'a>(
    discovery: &'a Discovery,
    hint: Option<&str>,
) -> Result<&'a CalendarCollectionRow, String> {
    match hint.filter(|value| !value.trim().is_empty()) {
        Some(href) => discovery
            .collections
            .iter()
            .find(|item| item.href == href)
            .or_else(|| discovery.collections.iter().find(|item| item.href.contains(href)))
            .ok_or_else(|| format!("找不到日历集合：{href}")),
        None => discovery
            .collections
            .first()
            .ok_or_else(|| "账号下没有可用的 CalDAV 日历".to_string()),
    }
}

async fn fetch_etags(
    client: &CaldavClient,
    collection: &str,
) -> Result<Vec<RemoteEntry>, String> {
    let response = client
        .propfind(collection, PROPFIND_ETAG, 1)
        .await?;
    if response.status != 207 {
        return Err(format!("读取日程列表失败：HTTP {}", response.status));
    }
    let doc = xml_document(&response.body)?;
    let collection_key = collection.trim_end_matches('/');
    let mut entries = Vec::new();
    for node in doc
        .descendants()
        .filter(|node| node.is_element() && local_tag(node.tag_name().name()) == "response")
    {
        let Some(href) = child_href(node) else { continue };
        let url = join(&response.url, &href)?;
        if url.trim_end_matches('/') == collection_key {
            continue;
        }
        entries.push(RemoteEntry {
            href: url,
            etag: first_text(node, "getetag").unwrap_or_default(),
        });
    }
    Ok(entries)
}

async fn multiget(
    client: &CaldavClient,
    collection: &str,
    entries: &[RemoteEntry],
) -> Result<Vec<(RemoteEntry, String)>, String> {
    let mut hrefs = String::new();
    for entry in entries {
        let url = Url::parse(&entry.href).map_err(|e| format!("URL 无效：{e}"))?;
        hrefs.push_str(&format!(
            "<d:href>{}</d:href>",
            escape_xml(url.path())
        ));
    }
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
         <c:calendar-multiget xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\">\
         <d:prop><d:getetag/><c:calendar-data/></d:prop>{hrefs}</c:calendar-multiget>"
    );
    let response = client
        .request(
            "REPORT",
            collection,
            Some(1),
            Some(&body),
            None,
            &[],
        )
        .await?;
    if response.status != 207 {
        return Err(format!("批量读取日程失败：HTTP {}", response.status));
    }
    let doc = xml_document(&response.body)?;
    let mut out = Vec::new();
    for node in doc
        .descendants()
        .filter(|node| node.is_element() && local_tag(node.tag_name().name()) == "response")
    {
        let Some(href) = child_href(node) else { continue };
        let url = join(&response.url, &href)?;
        let etag = first_text(node, "getetag").unwrap_or_default();
        let data = first_text(node, "calendar-data").unwrap_or_default();
        if data.is_empty() {
            continue;
        }
        out.push((
            RemoteEntry {
                href: url,
                etag,
            },
            data,
        ));
    }
    Ok(out)
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// 同步一个日历集合到本地库。
async fn sync_collection(
    db: &CalendarDb,
    account: &MailAccount,
    password: &str,
    collection_hint: Option<String>,
    force: bool,
) -> Result<CalendarSyncResult, String> {
    let client = CaldavClient::new(&account.username, password)?;
    let discovery = discover(&client, &account.host).await?;
    let collection = pick_collection(&discovery, collection_hint.as_deref())?.clone();
    let stored_ctag = db.sync_ctag(&account.email, &collection.href)?;
    if !force
        && !collection.ctag.is_empty()
        && stored_ctag.as_deref() == Some(collection.ctag.as_str())
    {
        return Ok(CalendarSyncResult {
            collection: collection.href.clone(),
            ctag: collection.ctag,
            fetched: 0,
            removed: 0,
            total: db.count(&account.email, &collection.href)?,
            unchanged: true,
        });
    }

    let remote = fetch_etags(&client, &collection.href).await?;
    let mut local_etags: HashMap<String, String> = HashMap::new();
    for entry in &remote {
        if let Some(event) = db.event_by_href(&account.email, &entry.href)? {
            local_etags.insert(entry.href.clone(), event.etag);
        }
    }
    let changed: Vec<RemoteEntry> = remote
        .iter()
        .filter(|entry| local_etags.get(&entry.href) != Some(&entry.etag))
        .cloned()
        .collect();

    let mut fetched = 0u32;
    for chunk in changed.chunks(MULTIGET_BATCH) {
        let items = multiget(&client, &collection.href, chunk).await?;
        for (entry, ics) in items {
            let Some(parsed) = parse_master(&ics) else {
                continue;
            };
            let event = CalendarEvent {
                href: entry.href.clone(),
                collection: collection.href.clone(),
                etag: entry.etag.clone(),
                uid: parsed.uid,
                summary: parsed.summary,
                location: parsed.location,
                description: parsed.description,
                start_at: parsed.start_at,
                end_at: parsed.end_at,
                all_day: parsed.all_day,
                organizer: parsed.organizer,
                status: parsed.status,
                rrule: parsed.rrule,
                attendees: parsed.attendees,
                raw_ics: ics,
                invite_html: parsed.invite_html,
            };
            db.upsert_event(&account.email, &event)?;
            db.remove_duplicates(&account.email, &event.uid, &event.collection, &event.href)?;
            fetched += 1;
        }
    }

    let keep: Vec<String> = remote.iter().map(|entry| entry.href.clone()).collect();
    let removed = db.remove_missing(&account.email, &collection.href, &keep, 600)?;
    db.set_sync_ctag(&account.email, &collection.href, &collection.ctag)?;
    Ok(CalendarSyncResult {
        collection: collection.href.clone(),
        ctag: collection.ctag,
        fetched,
        removed,
        total: db.count(&account.email, &collection.href)?,
        unchanged: false,
    })
}

#[tauri::command]
pub async fn calendar_verify(
    credentials: State<'_, Db>,
    account: MailAccount,
    password: Option<String>,
) -> Result<CalendarVerify, String> {
    let password = resolve_password(&credentials, &account.email, password)?;
    let client = CaldavClient::new(&account.username, &password)?;
    let discovery = discover(&client, &account.host).await?;
    let mut collections = discovery.collections.clone();
    for item in &mut collections {
        item.events = fetch_etags(&client, &item.href).await.map(|value| value.len() as u32)?;
    }
    let default_collection = collections
        .first()
        .map(|item| item.href.clone())
        .unwrap_or_default();
    Ok(CalendarVerify {
        principal: discovery.principal,
        home: discovery.home,
        collections,
        default_collection,
    })
}

#[tauri::command]
pub async fn calendar_sync(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    collection: Option<String>,
    force: Option<bool>,
) -> Result<CalendarSyncResult, String> {
    let db = db.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    sync_collection(&db, &account, &password, collection, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn calendar_events(
    db: State<'_, CalendarDb>,
    account: String,
    start: i64,
    end: i64,
    collection: Option<String>,
) -> Result<Vec<CalendarEvent>, String> {
    let base = db.events_between(&account, start, end, collection.as_deref())?;
    let mut expanded: Vec<CalendarEvent> = Vec::new();
    for event in &base {
        expanded.extend(expand_series(event, start, end));
    }
    expanded.retain(|event| {
        let event_end = event.end_at.unwrap_or(event.start_at + 1);
        event.start_at < end && event_end >= start
    });
    expanded.sort_by(|left, right| {
        left.start_at
            .cmp(&right.start_at)
            .then_with(|| left.summary.cmp(&right.summary))
    });
    Ok(expanded)
}

#[tauri::command]
pub async fn calendar_create(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    collection: String,
    draft: CalendarDraft,
) -> Result<CalendarEvent, String> {
    if draft.summary.trim().is_empty() {
        return Err("主题不能为空".into());
    }
    let password = resolve_password(&credentials, &account.email, password)?;
    let client = CaldavClient::new(&account.username, &password)?;
    let collection = if collection.ends_with('/') {
        collection
    } else {
        format!("{collection}/")
    };
    let uid = draft.uid.clone().unwrap_or_else(generate_uid);
    // 服务端返回的 href 会把路径段里的 `@` 编码成 `%40`；本地如果按原始 UID
    // 拼 href，同步时同一事件就会以两个 href 各存一条。这里先把路径段规范化，
    // 与 PROPFIND/MULTIGET 返回的形式保持一致。
    let href = format!("{collection}{}.ics", encode_path_segment(&uid));
    let invite_html = clean_invite_html(draft.invite_html.as_deref().unwrap_or(""));
    // 邀请正文是主字段：标准 VEVENT 的 DESCRIPTION 只能放纯文本，由正文去掉
    // HTML 标签生成；旧调用只传 description 时仍原样保留。
    let description = plain_description_for(&invite_html, &draft.description);
    let mut event = CalendarEvent {
        href: href.clone(),
        collection: collection.clone(),
        etag: String::new(),
        uid: uid.clone(),
        summary: draft.summary.trim().to_string(),
        location: draft.location.clone(),
        description,
        start_at: draft.start_at,
        end_at: draft.end_at,
        all_day: draft.all_day,
        organizer: account.email.clone(),
        status: "CONFIRMED".into(),
        rrule: String::new(),
        attendees: attendees_from_inputs(&draft.attendees),
        raw_ics: String::new(),
        invite_html,
    };
    event.raw_ics = build_ics(&event, 0);
    put_event(&client, &href, &event.raw_ics, true).await?;
    event.etag = fetch_single_etag(&client, &href).await.unwrap_or_default();
    db.upsert_event(&account.email, &event)?;
    db.invalidate(&account.email, &collection)?;
    Ok(event)
}

#[tauri::command]
pub async fn calendar_update(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    draft: CalendarDraft,
) -> Result<CalendarEvent, String> {
    if draft.summary.trim().is_empty() {
        return Err("主题不能为空".into());
    }
    let password = resolve_password(&credentials, &account.email, password)?;
    let existing = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    if existing.href.starts_with("imip:") {
        return Err("这是邮件邀请的本地副本，等 CalDAV 同步后才能在客户端编辑".into());
    }
    let client = CaldavClient::new(&account.username, &password)?;
    let sequence = parse_sequence(&existing.raw_ics) + 1;
    let mut event = existing.clone();
    apply_draft_update(&mut event, &draft);
    event.raw_ics = build_ics(&event, sequence);
    // Coremail 的 CalDAV 前置对 `If-Match` 返回 nginx 412（包成 403），
    // 更新时不带条件头；冲突由“最后写入胜出”承担（Stage 2 已知限制）。
    put_event(&client, &href, &event.raw_ics, false).await?;
    event.etag = fetch_single_etag(&client, &href).await.unwrap_or_default();
    db.upsert_event(&account.email, &event)?;
    db.invalidate(&account.email, &event.collection)?;
    Ok(event)
}

#[tauri::command]
pub async fn calendar_delete(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
) -> Result<(), String> {
    let password = resolve_password(&credentials, &account.email, password)?;
    let existing = db.event_by_href(&account.email, &href)?;
    if href.starts_with("imip:") {
        db.remove_event(&account.email, &href)?;
        return Ok(());
    }
    let client = CaldavClient::new(&account.username, &password)?;
    // 同更新：Coremail 不接受 `If-Match`，删除也不带条件头。
    let response = client
        .request("DELETE", &href, None, None, None, &[])
        .await?;
    if !matches!(response.status, 200 | 202 | 204 | 404) {
        return Err(format!("删除日程失败：HTTP {}", response.status));
    }
    db.remove_event(&account.email, &href)?;
    if let Some(event) = existing {
        db.invalidate(&account.email, &event.collection)?;
    }
    Ok(())
}

/// 发送会议邀请（iMIP `METHOD:REQUEST`）。复用邮件 SMTP 传输层。
#[tauri::command]
pub async fn calendar_send_invite(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    to: Vec<CalendarAttendeeInput>,
    message: Option<String>,
    html_message: Option<String>,
) -> Result<(), String> {
    let invitees = attendees_from_inputs(&to);
    if invitees.is_empty() {
        return Err("邀请收件人不能为空".into());
    }
    let password = resolve_password(&credentials, &account.email, password)?;
    let event = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    if event.href.starts_with("imip:") {
        return Err("这是别人发来的邀请，等 CalDAV 同步后再转发".into());
    }
    let recipients: Vec<String> = invitees.iter().map(|item| item.email.clone()).collect();
    let body = message
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("{} 邀请您参加会议。", account.email));
    // 本次调用显式传的富文本优先；否则沿用日程上已保存的邀请正文。
    let html = clean_invite_html_opt(html_message.as_deref())
        .or_else(|| clean_invite_html_opt(Some(event.invite_html.as_str())));
    let sequence = parse_sequence(&event.raw_ics);
    let ics = build_invite_ics(&event, &to, &account.email, "REQUEST", sequence);
    deliver_invite_message(
        &account,
        &password,
        &recipients,
        &format!("邀请：{}", event.summary),
        &body,
        html.as_deref(),
        &ics,
        "REQUEST",
    )
}

/// 撤销（取消）已发出的会议：发 iMIP `METHOD:CANCEL` 通知参会人，并把事件标成
/// `CANCELLED` 写回 CalDAV。
///
/// 为什么不复用 `calendar_delete`：删除只在组织者自己的日历里消失，参会人**收不到任何
/// 通知**，他们那边会留着一个「以为还开」的会议。撤销必须走取消语义（`STATUS:CANCELLED`
/// + `SEQUENCE` 递增 + `METHOD:CANCEL`），这样别人的客户端才会把日程标掉。
///
/// 事件保留在本地日历里（显示为已取消）而不是删除：参会人可能晚点才回复，
/// 保留 UID 才能对上；真想清干净再点「删除」。
///
/// 循环日程撤销的是**整个系列**（CANCEL 带的是不带 `RECURRENCE-ID` 的主实例）；
/// 单次改期的撤销（`EXDATE` / 覆盖实例）没有实现。
#[tauri::command]
pub async fn calendar_cancel(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    message: Option<String>,
    html_message: Option<String>,
) -> Result<CalendarCancel, String> {
    let password = resolve_password(&credentials, &account.email, password)?;
    let existing = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    if existing.href.starts_with("imip:") {
        // 别人发来的邀请副本没有组织者身份，撤销就是把本地副本删掉。
        db.remove_event(&account.email, &href)?;
        return Ok(CalendarCancel {
            event: None,
            notified: 0,
            warning: None,
        });
    }
    if existing.status.eq_ignore_ascii_case("CANCELLED") {
        return Err("该日程已经撤销过了".into());
    }
    let organizer = organizer_address(&existing);
    if !organizer.is_empty() && !organizer.eq_ignore_ascii_case(&account.email) {
        return Err(format!(
            "只有组织者（{organizer}）可以撤销这场会议；参会人请直接删除自己的日程"
        ));
    }
    let invitees = cancel_recipients(&existing);
    if invitees.is_empty() {
        return Err("这场日程没有参会人，直接删除即可".into());
    }
    let recipients: Vec<String> = invitees.iter().map(|item| item.email.clone()).collect();
    let sequence = parse_sequence(&existing.raw_ics) + 1;
    let mut event = existing.clone();
    event.status = "CANCELLED".into();
    // 先把「取消」写回服务端：即使邮件发送失败，其它走 CalDAV 的客户端也能看到取消。
    event.raw_ics = build_cancel_ics(&event, sequence, &invitees, &account.email);
    let client = CaldavClient::new(&account.username, &password)?;
    put_event(&client, &href, &event.raw_ics, false).await?;
    event.etag = fetch_single_etag(&client, &href).await.unwrap_or_default();
    db.upsert_event(&account.email, &event)?;
    db.invalidate(&account.email, &event.collection)?;

    let body = message
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("{} 取消了这场会议。", account.email));
    let html = clean_invite_html_opt(html_message.as_deref());
    let subject = format!("已取消：{}", event.summary);
    // 日程本身已经取消成功了（CalDAV 已写入）：通知失败只降级成 warning，
    // 报错会让人以为没撤销，重复点一遍反而更糟。
    let (notified, warning) = match deliver_invite_message(
        &account,
        &password,
        &recipients,
        &subject,
        &body,
        html.as_deref(),
        &event.raw_ics,
        "CANCEL",
    ) {
        Ok(()) => (recipients.len(), None),
        Err(error) => (
            0,
            Some(format!("{error}（日程已标记为取消，可手动发邮件告知参会人）")),
        ),
    };
    Ok(CalendarCancel {
        event: Some(event),
        notified,
        warning,
    })
}

/// 转发日程：把日历作为 iMIP 邀请发给新的收件人。
///
/// 与「发送邀请」不同，别人发来的邀请（`imip:` 临时副本或 organizer 不是自己）
/// 也允许转发；ORGANIZER 保留原组织者，避免把别人的会议算到自己名下。
#[tauri::command]
pub async fn calendar_forward(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    to: Vec<CalendarAttendeeInput>,
    message: Option<String>,
    html_message: Option<String>,
) -> Result<(), String> {
    let invitees = attendees_from_inputs(&to);
    if invitees.is_empty() {
        return Err("转发收件人不能为空".into());
    }
    let password = resolve_password(&credentials, &account.email, password)?;
    let event = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    let organizer = organizer_address(&event);
    let organizer = if organizer.is_empty() {
        account.email.clone()
    } else {
        organizer
    };
    let recipients: Vec<String> = invitees.iter().map(|item| item.email.clone()).collect();
    let sequence = parse_sequence(&event.raw_ics);
    let ics = build_invite_ics(&event, &to, &organizer, "REQUEST", sequence);
    let subject = format!("转发：{}", event.summary);
    let body = message
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("{} 转发了会议邀请。", account.email));
    let html = clean_invite_html_opt(html_message.as_deref());
    let email = build_invite_message(
        &account.email,
        &recipients,
        &subject,
        &body,
        html.as_deref(),
        &ics,
        "REQUEST",
    )?;
    let transport = smtp_transport(&account, &password)?;
    transport
        .send(&email)
        .map(|_| ())
        .map_err(|e| format!("转发日程失败：{e}"))
}

/// iMIP `REPLY`：按 UID + 参会人邮箱更新本地 `PARTSTAT`。
#[tauri::command]
pub async fn calendar_apply_reply(
    db: State<'_, CalendarDb>,
    account: String,
    ics: String,
) -> Result<bool, String> {
    let reply = parse_reply(&ics)?;
    db.update_partstat(&account, &reply.uid, &reply.email, &reply.partstat)
}

/// 接受 / 拒绝别人发来的会议邀请：发 iMIP `METHOD:REPLY` 给组织者，再更新本地
/// `PARTSTAT`。
///
/// 为什么不写回 CalDAV：参会人对组织者的日历通常只有读权限，`PUT` 会 403；
/// 标准做法就是回一封 `REPLY` 邮件，组织者（或服务端调度器）处理后再通过下次
/// 同步带回最新状态。邮件发送失败时不改本地状态，避免界面显示「已接受」而组织者
/// 毫不知情。
#[tauri::command]
pub async fn calendar_respond(
    credentials: State<'_, Db>,
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    partstat: String,
) -> Result<Option<CalendarEvent>, String> {
    let partstat = partstat.trim().to_ascii_uppercase();
    if partstat != "ACCEPTED" && partstat != "DECLINED" {
        return Err("只支持接受或拒绝".into());
    }
    let password = resolve_password(&credentials, &account.email, password)?;
    let existing = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    if existing.status.eq_ignore_ascii_case("CANCELLED") {
        return Err("该日程已被取消，无法回复".into());
    }
    let organizer = organizer_address(&existing);
    if organizer.is_empty() {
        return Err("找不到组织者邮箱，无法发送回复".into());
    }
    if organizer.eq_ignore_ascii_case(&account.email) {
        return Err("这是你自己组织的日程，不需要接受或拒绝".into());
    }
    let accepted = partstat == "ACCEPTED";
    let ics = build_reply_ics(&existing, &account.email, &partstat);
    let subject = format!("{}：{}", if accepted { "已接受" } else { "已拒绝" }, existing.summary);
    let body = format!(
        "{} {}了这场会议。",
        account.email,
        if accepted { "接受" } else { "拒绝" }
    );
    let email = build_invite_message(
        &account.email,
        std::slice::from_ref(&organizer),
        &subject,
        &body,
        None,
        &ics,
        "REPLY",
    )?;
    let transport = smtp_transport(&account, &password)?;
    transport
        .send(&email)
        .map_err(|e| format!("发送会议回复失败：{e}"))?;
    db.update_partstat(&account.email, &existing.uid, &account.email, &partstat)?;
    db.event_by_href(&account.email, &href)
}

/// 处理邮件正文里附带的 iCalendar（iMIP）。
///
/// - `REPLY`：按 UID + 参会人邮箱回写 `PARTSTAT`；
/// - `CANCEL`：把同一 UID 的本地事件标记为 `CANCELLED`；
/// - `REQUEST`：本地还没有该 UID 时先落一份临时副本（`href = imip:<uid>`），
///   等 CalDAV 同步拿到真实 href 后自动清掉临时副本。
///
/// 返回 `None` 表示不是可处理的日程邮件（没有 VEVENT 或 METHOD 未知）。
pub fn ingest_imip(
    db: &CalendarDb,
    account: &str,
    ics: &str,
) -> Result<Option<MailCalendar>, String> {
    let events = parse_events(ics);
    let Some(first) = events.first() else {
        return Ok(None);
    };
    let method = first.method.trim().to_ascii_uppercase();
    if method.is_empty() {
        return Ok(None);
    }
    let uid = first.uid.clone();
    let summary = first.summary.clone();
    match method.as_str() {
        "REPLY" => {
            let mut changed = 0u32;
            for event in &events {
                for attendee in &event.attendees {
                    if attendee.email.is_empty() {
                        continue;
                    }
                    if db.update_partstat(
                        account,
                        &event.uid,
                        &attendee.email,
                        &attendee.partstat,
                    )? {
                        changed += 1;
                    }
                }
            }
            let detail = if changed > 0 {
                format!("已根据会议回复更新「{summary}」的参会状态")
            } else {
                "收到会议回复，但本地没有对应的日程（可能尚未同步）".to_string()
            };
            let local = db.event_by_uid(account, &uid)?;
            Ok(Some(MailCalendar {
                method,
                uid,
                summary,
                action: if changed > 0 { "applied" } else { "ignored" }.into(),
                detail,
                href: local.as_ref().map(|item| item.href.clone()).unwrap_or_default(),
                collection: local.as_ref().map(|item| item.collection.clone()).unwrap_or_default(),
                start_at: local.as_ref().map(|item| item.start_at).unwrap_or(0),
            }))
        }
        "CANCEL" => {
            let mut changed = 0u32;
            for event in &events {
                changed += db.set_status_by_uid(account, &event.uid, "CANCELLED")?;
            }
            let detail = if changed > 0 {
                format!("「{summary}」已被组织者取消")
            } else {
                "收到会议取消通知，但本地没有对应的日程".to_string()
            };
            let local = db.event_by_uid(account, &uid)?;
            Ok(Some(MailCalendar {
                method,
                uid,
                summary,
                action: if changed > 0 { "applied" } else { "ignored" }.into(),
                detail,
                href: local.as_ref().map(|item| item.href.clone()).unwrap_or_default(),
                collection: local.as_ref().map(|item| item.collection.clone()).unwrap_or_default(),
                start_at: local.as_ref().map(|item| item.start_at).unwrap_or(0),
            }))
        }
        "REQUEST" => {
            let Some(event) = events
                .iter()
                .find(|item| !item.recurrence_id && !item.uid.is_empty())
            else {
                return Ok(None);
            };
            // 自己组织的邀请（抄送给自己）由 CalDAV 同步负责，不建临时副本。
            if event.organizer.eq_ignore_ascii_case(account) {
                return Ok(Some(MailCalendar {
                    method,
                    uid: event.uid.clone(),
                    summary: event.summary.clone(),
                    action: "ignored".into(),
                    detail: "这是你自己发出的会议邀请".into(),
                    href: String::new(),
                    collection: String::new(),
                    start_at: 0,
                }));
            }
            if let Some(existing) = db.event_by_uid(account, &event.uid)? {
                return Ok(Some(MailCalendar {
                    method,
                    uid: event.uid.clone(),
                    summary: event.summary.clone(),
                    action: "existing".into(),
                    detail: format!("「{}」已在本地日程中", event.summary),
                    href: existing.href,
                    collection: existing.collection,
                    start_at: existing.start_at,
                }));
            }
            let row = CalendarEvent {
                href: format!("imip:{}", event.uid),
                collection: "imip:".into(),
                etag: String::new(),
                uid: event.uid.clone(),
                summary: event.summary.clone(),
                location: event.location.clone(),
                description: event.description.clone(),
                start_at: event.start_at,
                end_at: event.end_at,
                all_day: event.all_day,
                organizer: event.organizer.clone(),
                status: if event.status.is_empty() {
                    "CONFIRMED".into()
                } else {
                    event.status.clone()
                },
                rrule: event.rrule.clone(),
                attendees: event.attendees.clone(),
                raw_ics: ics.to_string(),
                invite_html: event.invite_html.clone(),
            };
            db.upsert_event(account, &row)?;
            Ok(Some(MailCalendar {
                method,
                uid: event.uid.clone(),
                summary: event.summary.clone(),
                action: "imported".into(),
                detail: format!("已把会议邀请「{}」加入日程", event.summary),
                href: row.href,
                collection: row.collection,
                start_at: row.start_at,
            }))
        }
        _ => Ok(None),
    }
}

// ---------------------------------------------------------------------------
// 写入辅助
// ---------------------------------------------------------------------------

async fn put_event(
    client: &CaldavClient,
    href: &str,
    ics: &str,
    create: bool,
) -> Result<(), String> {
    // Content-Type 由 `request` 按 `content_type` 参数统一设置；这里不能再放一份，
    // 重复头会被 Coremail 的 WAF 判成非法请求回 403。
    let mut extra: Vec<(&str, String)> = Vec::new();
    if create {
        // 只在新资源时用条件头；更新不能带 If-None-Match（资源已存在会 412）。
        extra.push(("If-None-Match", "*".to_string()));
    }
    let result = client
        .request(
            "PUT",
            href,
            None,
            Some(ics),
            Some("text/calendar; charset=utf-8"),
            &extra,
        )
        .await?;
    if !matches!(result.status, 200 | 201 | 204) {
        return Err(format!("写入日程失败：HTTP {} {}", result.status, result.body));
    }
    Ok(())
}

async fn fetch_single_etag(client: &CaldavClient, href: &str) -> Result<String, String> {
    let response = client.propfind(href, PROPFIND_ETAG, 0).await?;
    if response.status != 207 {
        return Ok(String::new());
    }
    let doc = xml_document(&response.body)?;
    Ok(doc
        .descendants()
        .find(|node| node.is_element() && local_tag(node.tag_name().name()) == "getetag")
        .and_then(|node| node.text())
        .map(str::to_string)
        .unwrap_or_default())
}

fn generate_uid() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}-{}@yx", std::process::id())
}

/// 路径段按 RFC 3986 unreserved 编码（保留 `-._~`），与 Coremail 返回的 href 一致。
fn encode_path_segment(value: &str) -> String {
    const PATH_SEGMENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'.')
        .remove(b'_')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(value, PATH_SEGMENT).to_string()
}

fn parse_sequence(ics: &str) -> i64 {
    unfold(ics)
        .iter()
        .find_map(|line| {
            let (head, value) = split_property(line)?;
            (local_tag(head.split(';').next().unwrap_or("")) == "SEQUENCE")
                .then(|| value.trim().parse::<i64>().ok())
                .flatten()
        })
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// iCalendar 解析
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
struct ParsedEvent {
    uid: String,
    summary: String,
    location: String,
    description: String,
    start_at: i64,
    end_at: Option<i64>,
    all_day: bool,
    organizer: String,
    status: String,
    rrule: String,
    attendees: Vec<CalendarAttendee>,
    invite_html: String,
    recurrence_id: bool,
    /// `RECURRENCE-ID` 指向的原实例开始时间（Unix 毫秒）。
    recurrence_at: Option<i64>,
    has_start: bool,
    method: String,
}

#[derive(Debug)]
struct ParsedReply {
    uid: String,
    email: String,
    partstat: String,
}

/// 展开折行（RFC 5545：行首空格/Tab 表示续行）。
fn unfold(ics: &str) -> Vec<String> {
    let normalized = ics.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = Vec::new();
    for raw in normalized.split('\n') {
        if raw.starts_with(' ') || raw.starts_with('\t') {
            if let Some(last) = lines.last_mut() {
                last.push_str(&raw[1..]);
            }
        } else {
            lines.push(raw.to_string());
        }
    }
    lines
}

/// 按第一个引号外的 `:` 切出 `NAME;PARAM=VALUE` 与值。
fn split_property(line: &str) -> Option<(&str, &str)> {
    let mut quoted = false;
    for (index, ch) in line.char_indices() {
        match ch {
            '"' => quoted = !quoted,
            ':' if !quoted => return Some((&line[..index], &line[index + 1..])),
            _ => {}
        }
    }
    None
}

fn split_params(head: &str) -> (String, HashMap<String, String>) {
    let mut parts = Vec::new();
    let mut quoted = false;
    let mut start = 0;
    for (index, ch) in head.char_indices() {
        match ch {
            '"' => quoted = !quoted,
            ';' if !quoted => {
                parts.push(&head[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    parts.push(&head[start..]);
    let name = parts
        .first()
        .map(|value| local_tag(value.trim()).to_ascii_uppercase())
        .unwrap_or_default();
    let mut params = HashMap::new();
    for part in parts.iter().skip(1) {
        if let Some((key, value)) = part.split_once('=') {
            params.insert(
                key.trim().to_ascii_uppercase(),
                value.trim().trim_matches('"').to_string(),
            );
        }
    }
    (name, params)
}

fn unescape_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') | Some('N') => out.push('\n'),
            Some(',') => out.push(','),
            Some(';') => out.push(';'),
            Some('\\') => out.push('\\'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

fn escape_text(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace(';', "\\;")
        .replace(',', "\\,")
        .replace('\n', "\\n")
}

fn parse_date(value: &str, params: &HashMap<String, String>) -> Result<(i64, bool), String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("时间为空".into());
    }
    let is_date = params
        .get("VALUE")
        .map(|flag| flag.eq_ignore_ascii_case("DATE"))
        .unwrap_or(false)
        || (value.len() == 8 && !value.contains('T'));
    if is_date {
        let date =
            NaiveDate::parse_from_str(value, "%Y%m%d").map_err(|e| format!("日期无效（{value}）：{e}"))?;
        let naive = date
            .and_hms_opt(0, 0, 0)
            .ok_or_else(|| format!("日期无效：{value}"))?;
        let local = Local
            .from_local_datetime(&naive)
            .earliest()
            .ok_or_else(|| format!("本地时区无法解析：{value}"))?;
        return Ok((local.timestamp_millis(), true));
    }

    let utc = value.ends_with('Z') || value.ends_with('z');
    let core = value.trim_end_matches(['Z', 'z']);
    let naive = NaiveDateTime::parse_from_str(core, "%Y%m%dT%H%M%S")
        .map_err(|e| format!("时间无效（{value}）：{e}"))?;
    if utc {
        return Ok((Utc.from_utc_datetime(&naive).timestamp_millis(), false));
    }
    if let Some(tzid) = params.get("TZID") {
        if let Ok(tz) = tzid.parse::<Tz>() {
            if let Some(stamp) = tz.from_local_datetime(&naive).earliest() {
                return Ok((stamp.timestamp_millis(), false));
            }
        }
    }
    let local = Local
        .from_local_datetime(&naive)
        .earliest()
        .ok_or_else(|| format!("本地时区无法解析：{value}"))?;
    Ok((local.timestamp_millis(), false))
}

fn format_ics_time(ms: i64, all_day: bool) -> String {
    if all_day {
        return Local
            .timestamp_millis_opt(ms)
            .single()
            .unwrap_or_else(Local::now)
            .format("%Y%m%d")
            .to_string();
    }
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now)
        .format("%Y%m%dT%H%M%SZ")
        .to_string()
}

fn parse_events(ics: &str) -> Vec<ParsedEvent> {
    let lines = unfold(ics);
    let method = lines
        .iter()
        .find_map(|line| {
            let (head, value) = split_property(line)?;
            let (name, _) = split_params(head);
            (name == "METHOD").then(|| value.trim().to_ascii_uppercase())
        })
        .unwrap_or_default();

    let mut events = Vec::new();
    let mut current: Option<ParsedEvent> = None;
    for line in &lines {
        let Some((head, value)) = split_property(line) else {
            continue;
        };
        let (name, params) = split_params(head);
        match name.as_str() {
            "BEGIN" if value.trim().eq_ignore_ascii_case("VEVENT") => {
                current = Some(ParsedEvent {
                    method: method.clone(),
                    ..ParsedEvent::default()
                });
            }
            "END" if value.trim().eq_ignore_ascii_case("VEVENT") => {
                if let Some(event) = current.take() {
                    if !event.uid.is_empty() && event.has_start {
                        events.push(event);
                    }
                }
            }
            "UID" => {
                if let Some(event) = current.as_mut() {
                    event.uid = value.trim().to_string();
                }
            }
            "SUMMARY" => {
                if let Some(event) = current.as_mut() {
                    event.summary = unescape_text(value.trim());
                }
            }
            "LOCATION" => {
                if let Some(event) = current.as_mut() {
                    event.location = unescape_text(value.trim());
                }
            }
            "DESCRIPTION" => {
                if let Some(event) = current.as_mut() {
                    event.description = unescape_text(value.trim());
                }
            }
            "X-YX-INVITE-HTML" => {
                if let Some(event) = current.as_mut() {
                    event.invite_html = unescape_text(value.trim());
                }
            }
            "DTSTART" => {
                if let Some(event) = current.as_mut() {
                    if let Ok((start_at, all_day)) = parse_date(value, &params) {
                        event.start_at = start_at;
                        event.all_day = all_day;
                        event.has_start = true;
                    }
                }
            }
            "DTEND" => {
                if let Some(event) = current.as_mut() {
                    if let Ok((end_at, _)) = parse_date(value, &params) {
                        event.end_at = Some(end_at);
                    }
                }
            }
            "ORGANIZER" => {
                if let Some(event) = current.as_mut() {
                    event.organizer = mailbox_label(value, &params);
                }
            }
            "STATUS" => {
                if let Some(event) = current.as_mut() {
                    event.status = value.trim().to_ascii_uppercase();
                }
            }
            "RRULE" => {
                if let Some(event) = current.as_mut() {
                    event.rrule = value.trim().to_string();
                }
            }
            "RECURRENCE-ID" => {
                if let Some(event) = current.as_mut() {
                    event.recurrence_id = true;
                    event.recurrence_at = parse_date(value, &params).ok().map(|(ms, _)| ms);
                }
            }
            "ATTENDEE" => {
                if let Some(event) = current.as_mut() {
                    let email = mailbox_email(value);
                    if !email.is_empty() {
                        event.attendees.push(CalendarAttendee {
                            name: params.get("CN").cloned().unwrap_or_default(),
                            email,
                            partstat: params
                                .get("PARTSTAT")
                                .cloned()
                                .unwrap_or_else(|| "NEEDS-ACTION".into()),
                            role: params
                                .get("ROLE")
                                .map(|value| normalize_role(value).to_string())
                                .unwrap_or_else(|| "REQ-PARTICIPANT".into()),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    events
}

/// 每个资源只取主实例（没有 `RECURRENCE-ID` 的那条），系列展开在查询时做。
fn parse_master(ics: &str) -> Option<ParsedEvent> {
    let mut events = parse_events(ics);
    if let Some(index) = events.iter().position(|event| !event.recurrence_id) {
        return Some(events.remove(index));
    }
    events.into_iter().next()
}

// ---------------------------------------------------------------------------
// RRULE 展开
// ---------------------------------------------------------------------------

const MAX_RECURRENCE_ITERATIONS: u32 = 20_000;

#[derive(Debug, Default, Clone)]
struct RecurrenceRule {
    freq: String,
    interval: u32,
    count: Option<u32>,
    until: Option<i64>,
    /// 0 = 周一 … 6 = 周日。
    byday: Vec<u32>,
    bymonthday: Vec<u32>,
}

fn parse_recurrence_rule(value: &str) -> Option<RecurrenceRule> {
    let mut rule = RecurrenceRule {
        interval: 1,
        ..RecurrenceRule::default()
    };
    for part in value.split(';') {
        let Some((key, raw)) = part.split_once('=') else {
            continue;
        };
        let raw = raw.trim();
        match key.trim().to_ascii_uppercase().as_str() {
            "FREQ" => rule.freq = raw.to_ascii_uppercase(),
            "INTERVAL" => rule.interval = raw.parse::<u32>().unwrap_or(1).max(1),
            "COUNT" => rule.count = raw.parse::<u32>().ok(),
            "UNTIL" => rule.until = parse_recurrence_until(raw),
            "BYDAY" => {
                rule.byday = raw
                    .split(',')
                    .filter_map(weekday_index)
                    .collect::<Vec<_>>();
                rule.byday.sort_unstable();
                rule.byday.dedup();
            }
            "BYMONTHDAY" => {
                rule.bymonthday = raw
                    .split(',')
                    .filter_map(|day| day.trim().trim_start_matches(['+', '-']).parse::<u32>().ok())
                    .filter(|day| (1..=31).contains(day))
                    .collect();
                rule.bymonthday.sort_unstable();
                rule.bymonthday.dedup();
            }
            _ => {}
        }
    }
    (!rule.freq.is_empty()).then_some(rule)
}

fn parse_recurrence_until(value: &str) -> Option<i64> {
    let value = value.trim();
    if value.len() == 8 {
        let date = NaiveDate::parse_from_str(value, "%Y%m%d").ok()?;
        let naive = date.and_hms_opt(23, 59, 59)?;
        return Local
            .from_local_datetime(&naive)
            .earliest()
            .map(|stamp| stamp.timestamp_millis());
    }
    let utc = value.ends_with('Z') || value.ends_with('z');
    let core = value.trim_end_matches(['Z', 'z']);
    let naive = NaiveDateTime::parse_from_str(core, "%Y%m%dT%H%M%S").ok()?;
    Some(if utc {
        Utc.from_utc_datetime(&naive).timestamp_millis()
    } else {
        Local
            .from_local_datetime(&naive)
            .earliest()?
            .timestamp_millis()
    })
}

/// `BYDAY` 允许 `MO` 与 `2MO` / `-1FR` 这类带序号的形式；序号展开时忽略。
fn weekday_index(value: &str) -> Option<u32> {
    let name = value.trim().trim_start_matches(['+', '-', '0', '1', '2', '3', '4', '5'])
        .to_ascii_uppercase();
    match name.as_str() {
        "MO" => Some(0),
        "TU" => Some(1),
        "WE" => Some(2),
        "TH" => Some(3),
        "FR" => Some(4),
        "SA" => Some(5),
        "SU" => Some(6),
        _ => None,
    }
}

fn add_months(date: NaiveDate, months: u32) -> Option<NaiveDate> {
    let total = date.year() * 12 + date.month0() as i32 + months as i32;
    let year = total.div_euclid(12);
    let month = total.rem_euclid(12) as u32 + 1;
    NaiveDate::from_ymd_opt(year, month, 1)
}

/// 用 `raw_ics` 里的 `RECURRENCE-ID` 覆盖/取消单次实例。
fn recurrence_overrides(ics: &str) -> HashMap<i64, ParsedEvent> {
    let mut map = HashMap::new();
    if ics.trim().is_empty() {
        return map;
    }
    for event in parse_events(ics) {
        if let Some(at) = event.recurrence_at {
            map.insert(at, event);
        }
    }
    map
}

/// 把一个事件展开到 `[window_start, window_end)`；无规则时原样返回。
fn expand_series(event: &CalendarEvent, window_start: i64, window_end: i64) -> Vec<CalendarEvent> {
    if event.rrule.trim().is_empty() {
        return vec![event.clone()];
    }
    let Some(rule) = parse_recurrence_rule(&event.rrule) else {
        return vec![event.clone()];
    };
    let Some(start_local) = Local.timestamp_millis_opt(event.start_at).single() else {
        return vec![event.clone()];
    };
    let start_date = start_local.date_naive();
    let start_time = start_local.time();
    let duration = event
        .end_at
        .map(|end| end.saturating_sub(event.start_at))
        .unwrap_or(0);
    let overrides = recurrence_overrides(&event.raw_ics);
    let mut out: Vec<CalendarEvent> = Vec::new();
    let mut emitted: u32 = 0;

    let mut consider = |date: NaiveDate| -> bool {
        let Some(local) = Local
            .from_local_datetime(&date.and_time(start_time))
            .earliest()
        else {
            return true;
        };
        let start = local.timestamp_millis();
        if start > window_end {
            return false;
        }
        if let Some(until) = rule.until {
            if start > until {
                return false;
            }
        }
        if let Some(count) = rule.count {
            if emitted >= count {
                return false;
            }
        }
        emitted += 1;

        let mut occurrence = event.clone();
        occurrence.start_at = start;
        occurrence.end_at = event.end_at.map(|_| start + duration);
        if let Some(replacement) = overrides.get(&start) {
            if replacement.status.eq_ignore_ascii_case("CANCELLED") {
                return true;
            }
            occurrence.summary = replacement.summary.clone();
            occurrence.location = replacement.location.clone();
            occurrence.description = replacement.description.clone();
            occurrence.start_at = replacement.start_at;
            occurrence.end_at = replacement.end_at;
            occurrence.status = replacement.status.clone();
            occurrence.attendees = replacement.attendees.clone();
        }
        let event_end = occurrence.end_at.unwrap_or(occurrence.start_at + 1);
        if occurrence.start_at < window_end && event_end >= window_start {
            out.push(occurrence);
        }
        true
    };

    match rule.freq.as_str() {
        "DAILY" => {
            for index in 0..MAX_RECURRENCE_ITERATIONS {
                let date = start_date + chrono::Duration::days((index * rule.interval) as i64);
                if !consider(date) {
                    break;
                }
            }
        }
        "WEEKLY" => {
            let week_start =
                start_date - chrono::Duration::days(start_date.weekday().num_days_from_monday() as i64);
            let days = if rule.byday.is_empty() {
                vec![start_date.weekday().num_days_from_monday()]
            } else {
                rule.byday.clone()
            };
            'weeks: for index in 0..MAX_RECURRENCE_ITERATIONS {
                let base = week_start
                    + chrono::Duration::weeks((index * rule.interval) as i64);
                for day in &days {
                    let date = base + chrono::Duration::days(*day as i64);
                    if date < start_date {
                        continue;
                    }
                    if !consider(date) {
                        break 'weeks;
                    }
                }
            }
        }
        "MONTHLY" => {
            let days = if rule.bymonthday.is_empty() {
                vec![start_date.day()]
            } else {
                rule.bymonthday.clone()
            };
            'months: for index in 0..MAX_RECURRENCE_ITERATIONS {
                let Some(first) = add_months(start_date, index * rule.interval) else {
                    break;
                };
                for day in &days {
                    let Some(date) = NaiveDate::from_ymd_opt(first.year(), first.month(), *day)
                    else {
                        continue;
                    };
                    if date < start_date {
                        continue;
                    }
                    if !consider(date) {
                        break 'months;
                    }
                }
            }
        }
        _ => return vec![event.clone()],
    }
    out
}

fn mailbox_email(value: &str) -> String {
    let value = value.trim();
    if value.len() >= 7 && value[..7].eq_ignore_ascii_case("mailto:") {
        value[7..].trim().to_string()
    } else {
        value.to_string()
    }
}

fn mailbox_label(value: &str, params: &HashMap<String, String>) -> String {
    params
        .get("CN")
        .cloned()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| mailbox_email(value))
}

/// 取组织者邮箱：`CALDAV` 事件通常只留了 `CN`，邮箱要从原始 ICS 里补回来。
fn organizer_address(event: &CalendarEvent) -> String {
    if event.organizer.contains('@') {
        return event.organizer.clone();
    }
    for line in unfold(&event.raw_ics) {
        let Some((head, value)) = split_property(&line) else {
            continue;
        };
        let (name, _) = split_params(head);
        if name != "ORGANIZER" {
            continue;
        }
        let email = mailbox_email(value);
        if email.contains('@') {
            return email;
        }
    }
    event.organizer.clone()
}

fn parse_reply(ics: &str) -> Result<ParsedReply, String> {
    let mut events = parse_events(ics);
    let event = events
        .drain(..)
        .next()
        .ok_or_else(|| "邀请内容里没有 VEVENT".to_string())?;
    if !event.method.is_empty() && event.method != "REPLY" {
        return Err(format!("不是会议回复（METHOD={}）", event.method));
    }
    let attendee = event
        .attendees
        .iter()
        .find(|item| !item.email.is_empty())
        .ok_or_else(|| "会议回复里没有 ATTENDEE".to_string())?;
    Ok(ParsedReply {
        uid: event.uid,
        email: attendee.email.clone(),
        partstat: if attendee.partstat.is_empty() {
            "NEEDS-ACTION".into()
        } else {
            attendee.partstat.clone()
        },
    })
}

fn fold_ics_line(line: &str) -> String {
    if line.len() <= 75 {
        return line.to_string();
    }
    let mut out = String::with_capacity(line.len() + line.len() / 70 * 3);
    let mut line_len = 0usize;
    let mut limit = 75usize;
    for ch in line.chars() {
        let width = ch.len_utf8();
        if line_len > 0 && line_len + width > limit {
            out.push_str("\r\n ");
            line_len = 0;
            limit = 74;
        }
        out.push(ch);
        line_len += width;
    }
    out
}

fn build_ics(event: &CalendarEvent, sequence: i64) -> String {
    let mut lines = vec![
        "BEGIN:VCALENDAR".to_string(),
        "VERSION:2.0".to_string(),
        "PRODID:-//YX//Calendar//CN".to_string(),
        "CALSCALE:GREGORIAN".to_string(),
        "BEGIN:VEVENT".to_string(),
        format!("UID:{}", event.uid),
        format!(
            "DTSTAMP:{}",
            Utc::now().format("%Y%m%dT%H%M%SZ")
        ),
    ];
    if event.all_day {
        lines.push(format!(
            "DTSTART;VALUE=DATE:{}",
            format_ics_time(event.start_at, true)
        ));
        lines.push(format!(
            "DTEND;VALUE=DATE:{}",
            format_ics_time(event.end_at.unwrap_or(event.start_at + 86_400_000), true)
        ));
    } else {
        lines.push(format!("DTSTART:{}", format_ics_time(event.start_at, false)));
        if let Some(end) = event.end_at {
            lines.push(format!("DTEND:{}", format_ics_time(end, false)));
        }
    }
    lines.push(format!("SUMMARY:{}", escape_text(&event.summary)));
    if !event.location.is_empty() {
        lines.push(format!("LOCATION:{}", escape_text(&event.location)));
    }
    let invite_html = sanitize_invite_html(&event.invite_html);
    let description = if event.description.trim().is_empty() && !invite_html.is_empty() {
        html_to_text(&invite_html)
    } else {
        event.description.clone()
    };
    if !description.is_empty() {
        lines.push(format!("DESCRIPTION:{}", escape_text(&description)));
    }
    if !invite_html.is_empty() {
        lines.push(fold_ics_line(&format!(
            "{INVITE_HTML_PROPERTY}:{}",
            escape_text(&invite_html)
        )));
    }
    lines.push(format!("STATUS:{}", if event.status.is_empty() {
        "CONFIRMED"
    } else {
        event.status.as_str()
    }));
    lines.push(format!("SEQUENCE:{sequence}"));
    if !event.rrule.is_empty() {
        lines.push(format!("RRULE:{}", event.rrule));
    }
    if !event.organizer.is_empty() {
        lines.push(format!("ORGANIZER:mailto:{}", organizer_address(event)));
    }
    for attendee in &event.attendees {
        let mut params = vec![
            format!("ROLE={}", normalize_role(&attendee.role)),
            format!(
                "PARTSTAT={}",
                if attendee.partstat.is_empty() {
                    "NEEDS-ACTION"
                } else {
                    attendee.partstat.as_str()
                }
            ),
            "RSVP=TRUE".to_string(),
        ];
        if !attendee.name.is_empty() {
            params.push(format!("CN={}", attendee.name));
        }
        lines.push(format!(
            "ATTENDEE;{}:mailto:{}",
            params.join(";"),
            attendee.email
        ));
    }
    lines.push("END:VEVENT".to_string());
    lines.push("END:VCALENDAR".to_string());
    lines.join("\r\n") + "\r\n"
}

/// 把前端/旧调用传入的参会人结构统一成带角色的 `CalendarAttendee`：
/// 纯字符串默认必需；同一邮箱只保留第一次出现（前端按必需在前排序）。
fn attendees_from_inputs(inputs: &[CalendarAttendeeInput]) -> Vec<CalendarAttendee> {
    let mut out: Vec<CalendarAttendee> = Vec::new();
    for item in inputs {
        let email = item.email().trim();
        if email.is_empty() {
            continue;
        }
        if out
            .iter()
            .any(|existing| existing.email.eq_ignore_ascii_case(email))
        {
            continue;
        }
        out.push(CalendarAttendee {
            name: String::new(),
            email: email.to_string(),
            partstat: "NEEDS-ACTION".into(),
            role: normalize_role(item.role()).to_string(),
        });
    }
    out
}

/// 把草稿改到已有事件上（更新路径独立成纯函数，便于单测「未带参会人不误清空」）。
/// 空参会人名单 = 草稿没带参会人，保留原名单与角色；`inviteHtml` 为 `None` 时保留原文。
fn apply_draft_update(event: &mut CalendarEvent, draft: &CalendarDraft) {
    event.summary = draft.summary.trim().to_string();
    event.location = draft.location.clone();
    event.start_at = draft.start_at;
    event.end_at = draft.end_at;
    event.all_day = draft.all_day;
    let next_attendees = attendees_from_inputs(&draft.attendees);
    if !next_attendees.is_empty() {
        event.attendees = next_attendees;
    }
    if let Some(html) = draft.invite_html.as_deref() {
        event.invite_html = clean_invite_html(html);
    }
    // 邀请正文（若存在）是说明的唯一来源；没有正文的历史事件/旧调用才使用
    // 草稿自带的纯文本说明，保证标准日历客户端看到的 DESCRIPTION 始终是纯文本。
    event.description = if event.invite_html.is_empty() {
        draft.description.clone()
    } else {
        html_to_text(&event.invite_html)
    };
}

fn build_invite_ics(
    event: &CalendarEvent,
    attendees: &[CalendarAttendeeInput],
    organizer: &str,
    method: &str,
    sequence: i64,
) -> String {
    let mut invite = event.clone();
    invite.attendees = attendees_from_inputs(attendees);
    invite.organizer = organizer.to_string();
    let base = build_ics(&invite, sequence);
    base.replace(
        "CALSCALE:GREGORIAN\r\n",
        &format!("CALSCALE:GREGORIAN\r\nMETHOD:{method}\r\n"),
    )
}

/// 撤销要通知谁：所有参会人，去掉自己；保留原参会人角色。
fn cancel_recipients(event: &CalendarEvent) -> Vec<CalendarAttendee> {
    let organizer = organizer_address(event);
    let mut out: Vec<CalendarAttendee> = Vec::new();
    for attendee in &event.attendees {
        let email = attendee.email.trim();
        if email.is_empty()
            || email.eq_ignore_ascii_case(&event.organizer)
            || (!organizer.is_empty() && email.eq_ignore_ascii_case(&organizer))
        {
            continue;
        }
        if !out
            .iter()
            .any(|item| item.email.eq_ignore_ascii_case(email))
        {
            out.push(CalendarAttendee {
                name: attendee.name.clone(),
                email: email.to_string(),
                partstat: "NEEDS-ACTION".into(),
                role: normalize_role(&attendee.role).to_string(),
            });
        }
    }
    out
}

/// 统一的 iMIP 发信（`REQUEST` 邀请 / `CANCEL` 撤销 / 转发）。
///
/// `Content-Type` 里的 `method=` 必须是真实方法名：Outlook 一类客户端会按它决定
/// 把邮件当邀请还是当取消处理，`REQUEST` 硬编码成常量会让取消邮件被当成新邀请。
fn deliver_invite_message(
    account: &MailAccount,
    password: &str,
    recipients: &[String],
    subject: &str,
    body: &str,
    html: Option<&str>,
    ics: &str,
    method: &str,
) -> Result<(), String> {
    let email = build_invite_message(
        &account.email,
        recipients,
        subject,
        body,
        html,
        ics,
        method,
    )?;
    let transport = smtp_transport(account, password)?;
    transport
        .send(&email)
        .map(|_| ())
        .map_err(|e| format!("发送会议邮件失败：{e}"))
}

/// 回复用的 ICS：只带自己的 `ATTENDEE`（`PARTSTAT` 为接受/拒绝）+ `METHOD:REPLY`。
///
/// iMIP 规定回复邮件收件人是组织者，`ATTENDEE` 只列回复人；`SEQUENCE` 沿用原邀请，
/// 参会人不能替组织者改序号。角色沿用原邀请里的角色（缺省按必需）。
fn build_reply_ics(event: &CalendarEvent, self_email: &str, partstat: &str) -> String {
    let mut reply = event.clone();
    let role = event
        .attendees
        .iter()
        .find(|item| item.email.eq_ignore_ascii_case(self_email))
        .map(|item| normalize_role(&item.role))
        .unwrap_or("REQ-PARTICIPANT");
    reply.attendees = vec![CalendarAttendee {
        name: String::new(),
        email: self_email.to_string(),
        partstat: partstat.to_string(),
        role: role.into(),
    }];
    reply.organizer = organizer_address(event);
    let base = build_ics(&reply, parse_sequence(&event.raw_ics));
    base.replace(
        "CALSCALE:GREGORIAN\r\n",
        "CALSCALE:GREGORIAN\r\nMETHOD:REPLY\r\n",
    )
}

/// 撤销用的 ICS：`STATUS:CANCELLED` + 递增 `SEQUENCE` + `METHOD:CANCEL`。
fn build_cancel_ics(
    event: &CalendarEvent,
    sequence: i64,
    attendees: &[CalendarAttendee],
    organizer: &str,
) -> String {
    let mut cancelled = event.clone();
    cancelled.status = "CANCELLED".into();
    cancelled.attendees = attendees
        .iter()
        .map(|attendee| CalendarAttendee {
            name: attendee.name.clone(),
            email: attendee.email.clone(),
            partstat: "NEEDS-ACTION".into(),
            role: normalize_role(&attendee.role).into(),
        })
        .collect();
    cancelled.organizer = organizer.to_string();
    let base = build_ics(&cancelled, sequence);
    base.replace(
        "CALSCALE:GREGORIAN\r\n",
        &format!("CALSCALE:GREGORIAN\r\nMETHOD:CANCEL\r\n"),
    )
}

fn sanitize_invite_html(html: &str) -> String {
    let doc = Document::from(html);
    for tag in [
        "script", "style", "iframe", "frame", "object", "embed", "form", "input", "button",
        "select", "textarea", "link", "meta", "base", "svg", "math", "noscript", "template",
    ] {
        doc.select(tag).remove();
    }
    let nodes: Vec<_> = doc.select("*").nodes().to_vec();
    for node in nodes {
        let attrs: Vec<(String, String)> = node
            .attrs()
            .into_iter()
            .map(|attr| {
                (
                    attr.name.local.to_string().to_ascii_lowercase(),
                    attr.value.to_string(),
                )
            })
            .collect();
        for (name, value) in attrs {
            let keep = match name.as_str() {
                "href" => is_safe_invite_url(&value),
                "title" | "alt" | "width" | "height" | "align" | "colspan" | "rowspan"
                | "start" | "style" => true,
                _ => false,
            };
            if !keep {
                node.remove_attr(&name);
                continue;
            }
            if name == "href" {
                node.set_attr("href", value.trim());
            } else if name == "style" {
                let filtered = filter_invite_style(&value);
                if filtered.is_empty() {
                    node.remove_attr("style");
                } else {
                    node.set_attr("style", &filtered);
                }
            }
        }
    }
    let body = doc.select("body");
    if body.length() > 0 {
        body.inner_html().to_string()
    } else {
        doc.inner_html().to_string()
    }
}

fn is_safe_invite_url(value: &str) -> bool {
    let compact: String = value
        .chars()
        .filter(|ch| !ch.is_control() && !ch.is_whitespace())
        .collect();
    let lower = compact.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

fn filter_invite_style(style: &str) -> String {
    style
        .split(';')
        .map(|item| item.trim())
        .filter(|item| {
            if item.is_empty() {
                return false;
            }
            let lower = item.to_ascii_lowercase();
            !(lower.contains("expression(")
                || lower.contains("javascript:")
                || lower.contains("url(")
                || lower.contains("behavior")
                || lower.contains("-moz-binding")
                || lower.contains("position:")
                || lower.contains("z-index:")
                || lower.contains("@import")
                || lower.contains("top:")
                || lower.contains("left:")
                || lower.contains("right:")
                || lower.contains("bottom:"))
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// 发送前/落库前净化邀请正文 HTML；只剩空标签/脚本时视为未填写。
fn clean_invite_html(html: &str) -> String {
    let clean = sanitize_invite_html(html);
    if html_to_text(&clean).trim().is_empty() {
        String::new()
    } else {
        clean
    }
}

/// 标准 VEVENT 的 `DESCRIPTION` 是纯文本：有邀请正文时从净化后的 HTML 生成，
/// 没有正文时保留旧调用传入的 `description`。
fn plain_description_for(invite_html: &str, fallback: &str) -> String {
    if invite_html.trim().is_empty() {
        fallback.to_string()
    } else {
        html_to_text(invite_html)
    }
}

fn clean_invite_html_opt(html: Option<&str>) -> Option<String> {
    html.map(clean_invite_html)
        .filter(|value| !value.is_empty())
}

fn build_invite_message(
    from: &str,
    attendees: &[String],
    subject: &str,
    body: &str,
    html: Option<&str>,
    ics: &str,
    method: &str,
) -> Result<Message, String> {
    let from: Mailbox = from
        .parse()
        .map_err(|e| format!("发件地址无效：{e}"))?;
    let mut builder = Message::builder().from(from).subject(subject);
    for attendee in attendees {
        builder = builder.to(attendee
            .parse::<Mailbox>()
            .map_err(|e| format!("收件地址无效（{attendee}）：{e}"))?);
    }
    let calendar = SinglePart::builder()
        .header(
            ContentType::parse(&format!("text/calendar; method={method}; charset=utf-8"))
                .map_err(|e| format!("构造日历 MIME 失败：{e}"))?,
        )
        .body(ics.to_string());
    let clean_html = html
        .map(sanitize_invite_html)
        .filter(|value| !html_to_text(value).trim().is_empty());
    if let Some(html_body) = clean_html {
        let plain = html_to_text(&html_body);
        let text = if plain.trim().is_empty() {
            body.to_string()
        } else {
            plain
        };
        let alternative = MultiPart::alternative()
            .singlepart(SinglePart::plain(text))
            .singlepart(SinglePart::html(html_body));
        // 富文本 + 纯文本放进 alternative，日历作为独立 part 由 mixed 包住，
        // 与 Coremail/Outlook 常见的 iMIP 结构兼容。
        builder
            .multipart(MultiPart::mixed().multipart(alternative).singlepart(calendar))
            .map_err(|e| format!("构造邀请邮件失败：{e}"))
    } else {
        let text = SinglePart::plain(body.to_string());
        builder
            .multipart(MultiPart::alternative().singlepart(text).singlepart(calendar))
            .map_err(|e| format!("构造邀请邮件失败：{e}"))
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

/// 真实账号探测（默认忽略）：`CM_USER=... CM_PASSWORD=... cargo test --lib live_caldav -- --ignored --nocapture`
#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
PRODID:-//Coremail//CN\r\n\
BEGIN:VEVENT\r\n\
UID:abc-123@example.com\r\n\
DTSTAMP:20260101T000000Z\r\n\
DTSTART;TZID=Asia/Shanghai:20260102T090000\r\n\
DTEND;TZID=Asia/Shanghai:20260102T100000\r\n\
SUMMARY:项目周会\r\n\
LOCATION:3 楼会议室\r\n\
DESCRIPTION:第一行\\n第二行\\, 带逗号\r\n\
ORGANIZER;CN=组织者:mailto:boss@example.com\r\n\
ATTENDEE;CN=张三;PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:zhangsan@example.com\r\n\
SEQUENCE:2\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

    #[test]
    fn parses_tzid_event_fields() {
        let event = parse_master(SAMPLE).expect("应解析出主实例");
        assert_eq!(event.uid, "abc-123@example.com");
        assert_eq!(event.summary, "项目周会");
        assert_eq!(event.location, "3 楼会议室");
        assert!(event.description.contains('\n'));
        assert!(event.description.contains(','));
        assert!(!event.all_day);
        assert_eq!(event.organizer, "组织者");
        assert_eq!(event.attendees.len(), 1);
        assert_eq!(event.attendees[0].email, "zhangsan@example.com");
        assert_eq!(event.attendees[0].partstat, "ACCEPTED");
        assert_eq!(event.attendees[0].role, "REQ-PARTICIPANT");
        // 2026-01-02 09:00 Asia/Shanghai = 01:00 UTC
        assert_eq!(
            Utc.timestamp_millis_opt(event.start_at).unwrap().to_rfc3339(),
            "2026-01-02T01:00:00+00:00"
        );
        assert_eq!(parse_sequence(SAMPLE), 2);
    }

    #[test]
    fn unfolds_long_lines() {
        let ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u1\r\nSUMMARY:很长的\r\n 主题\r\nDTSTART;VALUE=DATE:20260103\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let event = parse_master(ics).unwrap();
        assert_eq!(event.summary, "很长的主题");
        assert!(event.all_day);
    }

    #[test]
    fn skips_system_calendar_collections() {
        assert!(is_system_calendar("同步问题", "https://example.com/cas/default/"));
        assert!(is_system_calendar("Conflicts", "https://example.com/cas/conflicts/"));
        assert!(is_system_calendar("普通日历", "https://example.com/cas/syncissues/"));
        assert!(!is_system_calendar("工作", "https://example.com/cas/work/"));
    }

    #[test]
    fn split_property_ignores_colon_inside_quotes() {
        let (head, value) = split_property("ATTENDEE;CN=\"a:b\";PARTSTAT=ACCEPTED:mailto:x@example.com")
            .unwrap();
        assert_eq!(value, "mailto:x@example.com");
        let (name, params) = split_params(head);
        assert_eq!(name, "ATTENDEE");
        assert_eq!(params.get("CN").map(String::as_str), Some("a:b"));
        assert_eq!(params.get("PARTSTAT").map(String::as_str), Some("ACCEPTED"));
    }

    #[test]
    fn text_escape_roundtrip() {
        let raw = "a,b;c\\d\n第二行";
        assert_eq!(unescape_text(&escape_text(raw)), raw);
    }

    #[test]
    fn build_ics_contains_expected_fields() {
        let event = CalendarEvent {
            href: "https://example.com/cas/default/a.ics".into(),
            collection: "https://example.com/cas/default/".into(),
            etag: String::new(),
            uid: "a".into(),
            summary: "评审".into(),
            location: "线上".into(),
            description: "带,逗号".into(),
            start_at: 1_767_315_600_000,
            end_at: Some(1_767_319_200_000),
            all_day: false,
            organizer: "me@example.com".into(),
            status: "CONFIRMED".into(),
            rrule: String::new(),
            attendees: vec![],
            raw_ics: String::new(),
            invite_html: String::new(),
        };
        let ics = build_ics(&event, 3);
        assert!(ics.contains("UID:a"));
        assert!(ics.contains("SUMMARY:评审"));
        assert!(ics.contains("DESCRIPTION:带\\,逗号"));
        assert!(ics.contains("SEQUENCE:3"));
        assert!(ics.contains("DTSTART:20260102T010000Z"));
    }

    #[test]
    fn parse_reply_reads_uid_and_partstat() {
        let ics = "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:abc-123@example.com\r\nDTSTART:20260102T010000Z\r\nATTENDEE;PARTSTAT=DECLINED:mailto:zhangsan@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let reply = parse_reply(ics).unwrap();
        assert_eq!(reply.uid, "abc-123@example.com");
        assert_eq!(reply.email, "zhangsan@example.com");
        assert_eq!(reply.partstat, "DECLINED");
    }

    #[test]
    fn parse_reply_rejects_request() {
        let ics = SAMPLE.replace("BEGIN:VEVENT", "METHOD:REQUEST\r\nBEGIN:VEVENT");
        assert!(parse_reply(&ics).is_err());
    }

    fn series(rule: &str, raw_ics: &str) -> CalendarEvent {
        let (start, _) = parse_date(
            "20260105T090000",
            &HashMap::from([("TZID".to_string(), "Asia/Shanghai".to_string())]),
        )
        .unwrap();
        CalendarEvent {
            href: "https://example.com/cas/default/s.ics".into(),
            collection: "https://example.com/cas/default/".into(),
            etag: String::new(),
            uid: "series@example.com".into(),
            summary: "周会".into(),
            location: String::new(),
            description: String::new(),
            start_at: start,
            end_at: Some(start + 3_600_000),
            all_day: false,
            organizer: "me@example.com".into(),
            status: "CONFIRMED".into(),
            rrule: rule.into(),
            attendees: vec![],
            raw_ics: raw_ics.into(),
            invite_html: String::new(),
        }
    }

    fn local_times(events: &[CalendarEvent]) -> Vec<String> {
        events
            .iter()
            .map(|event| {
                Local
                    .timestamp_millis_opt(event.start_at)
                    .unwrap()
                    .format("%m-%d %H:%M")
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn expands_daily_series_with_count() {
        let event = series("FREQ=DAILY;COUNT=3", "");
        let start = event.start_at - 86_400_000;
        let end = event.start_at + 5 * 86_400_000;
        let got = expand_series(&event, start, end);
        assert_eq!(local_times(&got), vec!["01-05 09:00", "01-06 09:00", "01-07 09:00"]);
        assert!(got.iter().all(|item| item.end_at == Some(item.start_at + 3_600_000)));
    }

    #[test]
    fn expands_weekly_byday_and_interval() {
        let event = series("FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;COUNT=3", "");
        let got = expand_series(&event, event.start_at - 86_400_000, event.start_at + 30 * 86_400_000);
        assert_eq!(local_times(&got), vec!["01-05 09:00", "01-07 09:00", "01-12 09:00"]);
    }

    #[test]
    fn expands_monthly_until() {
        let event = series("FREQ=MONTHLY;UNTIL=20260305T235959Z", "");
        let got = expand_series(&event, event.start_at - 86_400_000, event.start_at + 120 * 86_400_000);
        assert_eq!(local_times(&got), vec!["01-05 09:00", "02-05 09:00", "03-05 09:00"]);
    }

    #[test]
    fn recurrence_id_can_cancel_one_occurrence() {
        let raw = "BEGIN:VCALENDAR\r\n\
BEGIN:VEVENT\r\n\
UID:series@example.com\r\n\
DTSTART;TZID=Asia/Shanghai:20260106T090000\r\n\
RECURRENCE-ID;TZID=Asia/Shanghai:20260106T090000\r\n\
STATUS:CANCELLED\r\n\
SUMMARY:周会（已取消）\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";
        let event = series("FREQ=DAILY;COUNT=3", raw);
        let got = expand_series(&event, event.start_at - 86_400_000, event.start_at + 5 * 86_400_000);
        assert_eq!(local_times(&got), vec!["01-05 09:00", "01-07 09:00"]);
    }

    fn meeting() -> CalendarEvent {
        let (start, _) = parse_date(
            "20260102T090000",
            &HashMap::from([("TZID".to_string(), "Asia/Shanghai".to_string())]),
        )
        .unwrap();
        CalendarEvent {
            href: "https://example.com/cas/default/abc-123.ics".into(),
            collection: "https://example.com/cas/default/".into(),
            etag: String::new(),
            uid: "abc-123@example.com".into(),
            summary: "项目周会".into(),
            location: "3 楼会议室".into(),
            description: String::new(),
            start_at: start,
            end_at: Some(start + 3_600_000),
            all_day: false,
            organizer: "boss@example.com".into(),
            status: "CONFIRMED".into(),
            rrule: String::new(),
            attendees: vec![
                CalendarAttendee {
                    name: String::new(),
                    email: "boss@example.com".into(),
                    partstat: "ACCEPTED".into(),
                    role: "CHAIR".into(),
                },
                CalendarAttendee {
                    name: String::new(),
                    email: "zhangsan@example.com".into(),
                    partstat: "ACCEPTED".into(),
                    role: "REQ-PARTICIPANT".into(),
                },
            ],
            raw_ics: "BEGIN:VCALENDAR\r\nSEQUENCE:2\r\nEND:VCALENDAR\r\n".into(),
            invite_html: String::new(),
        }
    }

    fn participant(email: &str, role: &str) -> CalendarAttendee {
        CalendarAttendee {
            name: String::new(),
            email: email.into(),
            partstat: "NEEDS-ACTION".into(),
            role: role.into(),
        }
    }

    #[test]
    fn cancel_ics_marks_status_and_bumps_sequence() {
        let event = meeting();
        let attendees = vec![participant("zhangsan@example.com", "REQ-PARTICIPANT")];
        let ics = build_cancel_ics(&event, 3, &attendees, "boss@example.com");
        assert!(ics.contains("METHOD:CANCEL"));
        assert!(ics.contains("STATUS:CANCELLED"));
        assert!(ics.contains("SEQUENCE:3"));
        assert!(ics.contains("UID:abc-123@example.com"));
        assert!(ics.contains("ORGANIZER:mailto:boss@example.com"));
        // 收件人只带撤销要通知的人，不当成新邀请，且保留角色参数
        assert!(ics.contains(
            "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:zhangsan@example.com"
        ));
        // 解析回来必须仍是「已取消」，否则服务端/别人客户端会当成重新邀请
        let parsed = parse_master(&ics).expect("撤销 ICS 应可解析");
        assert_eq!(parsed.status, "CANCELLED");
        assert_eq!(parsed.attendees[0].role, "REQ-PARTICIPANT");
        assert_eq!(parse_sequence(&ics), 3);
    }

    #[test]
    fn reply_ics_targets_organizer_with_own_partstat() {
        let event = meeting();
        let ics = build_reply_ics(&event, "zhangsan@example.com", "DECLINED");
        assert!(ics.contains("METHOD:REPLY"));
        assert!(ics.contains("ORGANIZER:mailto:boss@example.com"));
        // 回复只带自己的参会人行，且状态就是这次的选择
        assert_eq!(ics.matches("ATTENDEE").count(), 1);
        assert!(ics.contains(
            "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED;RSVP=TRUE:mailto:zhangsan@example.com"
        ));
        let parsed = parse_master(&ics).expect("回复 ICS 应可解析");
        assert_eq!(parsed.attendees.len(), 1);
        assert_eq!(parsed.attendees[0].partstat, "DECLINED");
        assert_eq!(parsed.attendees[0].role, "REQ-PARTICIPANT");
    }

    #[test]
    fn cancel_recipients_drop_self_and_duplicates() {
        let mut event = meeting();
        event.organizer = "boss@example.com".into();
        event.attendees = vec![
            CalendarAttendee {
                name: String::new(),
                email: "boss@example.com".into(),
                partstat: "ACCEPTED".into(),
                role: "CHAIR".into(),
            },
            CalendarAttendee {
                name: String::new(),
                email: "zhangsan@example.com".into(),
                partstat: "ACCEPTED".into(),
                role: "REQ-PARTICIPANT".into(),
            },
            CalendarAttendee {
                name: String::new(),
                email: "ZHANGSAN@example.com".into(),
                partstat: "NEEDS-ACTION".into(),
                role: "REQ-PARTICIPANT".into(),
            },
            CalendarAttendee {
                name: String::new(),
                email: "  ".into(),
                partstat: String::new(),
                role: String::new(),
            },
        ];
        let recipients = cancel_recipients(&event);
        let emails: Vec<&str> = recipients
            .iter()
            .map(|item| item.email.as_str())
            .collect();
        assert_eq!(emails, vec!["zhangsan@example.com"]);
        assert_eq!(recipients[0].role, "REQ-PARTICIPANT");
    }

    #[test]
    fn cancel_message_declares_cancel_method() {
        // Content-Type 的 method 是客户端判定的依据，写死成 REQUEST 会让取消被当邀请
        let event = meeting();
        let attendees = vec![participant("zhangsan@example.com", "REQ-PARTICIPANT")];
        let ics = build_cancel_ics(&event, 1, &attendees, "boss@example.com");
        let email = build_invite_message(
            "boss@example.com",
            &["zhangsan@example.com".to_string()],
            "已取消：项目周会",
            "会议取消",
            None,
            &ics,
            "CANCEL",
        )
        .expect("应能构造取消邮件");
        let raw = String::from_utf8_lossy(&email.formatted()).to_string();
        assert!(raw.contains("text/calendar; method=CANCEL"), "{raw}");
        assert!(raw.contains("METHOD:CANCEL"));
        assert!(!raw.contains("method=REQUEST"));
    }

    #[test]
    fn attendee_role_roundtrip_and_defaults() {
        let raw = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:role-1@example.com\r\nDTSTART:20260102T010000Z\r\nATTENDEE;CN=无角色;PARTSTAT=NEEDS-ACTION:mailto:no-role@example.com\r\nATTENDEE;CN=可选;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:optional@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let parsed = parse_master(raw).unwrap();
        assert_eq!(parsed.attendees[0].role, "REQ-PARTICIPANT");
        assert_eq!(parsed.attendees[1].role, "OPT-PARTICIPANT");

        let mut event = meeting();
        event.attendees = vec![
            CalendarAttendee {
                name: String::new(),
                email: "legacy@example.com".into(),
                partstat: String::new(),
                role: String::new(),
            },
            participant("optional@example.com", "OPT-PARTICIPANT"),
        ];
        let ics = build_ics(&event, 0);
        assert!(ics.contains("ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:legacy@example.com"));
        assert!(ics.contains("ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:optional@example.com"));
        let back = parse_master(&ics).unwrap();
        assert_eq!(back.attendees[0].role, "REQ-PARTICIPANT");
        assert_eq!(back.attendees[1].role, "OPT-PARTICIPANT");
    }

    #[test]
    fn invite_ics_preserves_required_and_optional_roles() {
        let event = meeting();
        let attendees = vec![
            CalendarAttendeeInput::Email("required@example.com".into()),
            CalendarAttendeeInput::Detail {
                email: "optional@example.com".into(),
                role: "OPT-PARTICIPANT".into(),
            },
        ];
        let ics = build_invite_ics(&event, &attendees, "boss@example.com", "REQUEST", 1);
        assert!(ics.contains("METHOD:REQUEST"));
        assert!(ics.contains("ROLE=REQ-PARTICIPANT"));
        assert!(ics.contains("ROLE=OPT-PARTICIPANT"));
        let parsed = parse_master(&ics).unwrap();
        assert_eq!(parsed.attendees.len(), 2);
        assert_eq!(parsed.attendees[0].email, "required@example.com");
        assert_eq!(parsed.attendees[0].role, "REQ-PARTICIPANT");
        assert_eq!(parsed.attendees[1].email, "optional@example.com");
        assert_eq!(parsed.attendees[1].role, "OPT-PARTICIPANT");
    }

    #[test]
    fn cancel_and_reply_ics_keep_optional_role() {
        let mut event = meeting();
        event.attendees = vec![participant("zhangsan@example.com", "OPT-PARTICIPANT")];
        let recipients = cancel_recipients(&event);
        assert_eq!(recipients[0].role, "OPT-PARTICIPANT");
        let cancel = build_cancel_ics(&event, 2, &recipients, "boss@example.com");
        assert!(cancel.contains("ROLE=OPT-PARTICIPANT"));
        assert!(!cancel.contains("ROLE=REQ-PARTICIPANT"));
        let reply = build_reply_ics(&event, "zhangsan@example.com", "ACCEPTED");
        assert!(reply.contains("ROLE=OPT-PARTICIPANT"));
        let parsed = parse_master(&reply).unwrap();
        assert_eq!(parsed.attendees[0].role, "OPT-PARTICIPANT");
    }

    #[test]
    fn invite_html_persists_in_ics_and_parses_back() {
        let mut event = meeting();
        event.description = "纯文本说明".into();
        event.invite_html = "<p>请<strong>准时</strong>参加 &amp; 提前十分钟到场，详情见 <a href=\"https://example.com/meeting\">会议链接</a>，这是一段故意写得很长很长用来验证折行与还原的邀请正文。</p>".into();
        let ics = build_ics(&event, 0);
        assert!(ics.contains("DESCRIPTION:纯文本说明"));
        assert!(ics.contains("X-YX-INVITE-HTML:"));
        // 长行应按 RFC 5545 折行，避免服务端/客户端截断。
        assert!(ics.lines().any(|line| line.starts_with(' ')));
        let parsed = parse_master(&ics).unwrap();
        assert_eq!(parsed.description, "纯文本说明");
        assert_eq!(parsed.invite_html, event.invite_html);
    }

    #[test]
    fn draft_accepts_legacy_string_and_new_role_attendees() {
        let legacy: CalendarDraft = serde_json::from_str(
            r#"{"summary":"旧调用","startAt":1000,"endAt":2000,"attendees":["a@example.com","A@example.com"]}"#,
        )
        .unwrap();
        let list = attendees_from_inputs(&legacy.attendees);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].email, "a@example.com");
        assert_eq!(list[0].role, "REQ-PARTICIPANT");
        assert!(legacy.invite_html.is_none());

        let modern: CalendarDraft = serde_json::from_str(
            r#"{"summary":"新调用","startAt":1000,"endAt":null,"attendees":[{"email":"a@example.com","role":"REQ-PARTICIPANT"},{"email":"b@example.com","role":"OPT-PARTICIPANT"},{"email":"c@example.com"}],"inviteHtml":"<p><b>请参加</b></p>"}"#,
        )
        .unwrap();
        let list = attendees_from_inputs(&modern.attendees);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].role, "REQ-PARTICIPANT");
        assert_eq!(list[1].role, "OPT-PARTICIPANT");
        assert_eq!(list[2].role, "REQ-PARTICIPANT");
        assert_eq!(modern.invite_html.as_deref(), Some("<p><b>请参加</b></p>"));
    }

    #[test]
    fn update_draft_without_attendees_or_invite_html_keeps_existing() {
        let mut event = meeting();
        event.invite_html = "<p>原邀请正文</p>".into();
        let draft = CalendarDraft {
            summary: "改名后".into(),
            location: "新地点".into(),
            description: "新说明".into(),
            start_at: event.start_at + 60_000,
            end_at: event.end_at,
            all_day: false,
            attendees: vec![],
            uid: None,
            invite_html: None,
        };
        apply_draft_update(&mut event, &draft);
        assert_eq!(event.summary, "改名后");
        assert_eq!(event.attendees.len(), 2);
        assert_eq!(event.attendees[0].role, "CHAIR");
        assert_eq!(event.attendees[1].email, "zhangsan@example.com");
        assert_eq!(event.attendees[1].role, "REQ-PARTICIPANT");
        assert_eq!(event.invite_html, "<p>原邀请正文</p>");

        let next = CalendarDraft {
            summary: "改名后".into(),
            location: String::new(),
            description: String::new(),
            start_at: event.start_at,
            end_at: event.end_at,
            all_day: false,
            attendees: vec![
                CalendarAttendeeInput::Email("new@example.com".into()),
                CalendarAttendeeInput::Detail {
                    email: "opt@example.com".into(),
                    role: "OPT-PARTICIPANT".into(),
                },
            ],
            uid: None,
            invite_html: Some("<p>新正文<script>alert(1)</script></p>".into()),
        };
        apply_draft_update(&mut event, &next);
        assert_eq!(event.attendees.len(), 2);
        assert_eq!(event.attendees[0].role, "REQ-PARTICIPANT");
        assert_eq!(event.attendees[1].role, "OPT-PARTICIPANT");
        assert!(event.invite_html.contains("新正文"));
        assert!(!event.invite_html.contains("script"));

        let clear = CalendarDraft {
            invite_html: Some(String::new()),
            ..next
        };
        apply_draft_update(&mut event, &clear);
        assert!(event.invite_html.is_empty());
    }

    #[test]
    fn invite_html_is_primary_and_generates_plain_description() {
        let mut event = meeting();
        event.description = "旧说明".into();
        let draft = CalendarDraft {
            summary: "主题".into(),
            location: String::new(),
            description: "前端也可传纯文本兜底".into(),
            start_at: event.start_at,
            end_at: event.end_at,
            all_day: false,
            attendees: vec![],
            uid: None,
            invite_html: Some(
                "<p>请<strong>准时</strong>参加</p><p>地点：<a href=\"https://example.com\">线上</a></p>".into(),
            ),
        };
        apply_draft_update(&mut event, &draft);
        assert!(event.invite_html.contains("<strong>准时</strong>"));
        assert_eq!(event.description, "请准时参加\n地点：线上");
        assert!(!event.description.contains('<'));
        // 没有邀请正文的旧调用仍保留纯文本说明。
        let legacy = CalendarDraft {
            summary: "旧调用".into(),
            location: String::new(),
            description: "纯文本说明".into(),
            start_at: event.start_at,
            end_at: event.end_at,
            all_day: false,
            attendees: vec![],
            uid: None,
            invite_html: None,
        };
        let mut legacy_event = meeting();
        apply_draft_update(&mut legacy_event, &legacy);
        assert_eq!(legacy_event.description, "纯文本说明");
        assert!(legacy_event.invite_html.is_empty());
    }

    #[test]
    fn build_ics_falls_back_to_plain_description_from_invite_html() {
        let mut event = meeting();
        event.description = String::new();
        event.invite_html = "<p>请<strong>准时</strong>参加</p><p>第二行</p>".into();
        let ics = build_ics(&event, 0);
        assert!(ics.contains("DESCRIPTION:请准时参加\\n第二行"));
        assert!(!ics.contains("DESCRIPTION:<"));
    }

    #[test]
    fn sanitize_invite_html_strips_scripts_events_and_javascript_links() {
        let dirty = r#"<p onclick="evil()" style="color:red;position:fixed">你好 <a href="javascript:alert(1)">点我</a> <a href="https://example.com">好链接</a></p><script>alert(1)</script><iframe src="https://evil"></iframe><img src="x" onerror="alert(2)">"#;
        let clean = sanitize_invite_html(dirty);
        let lower = clean.to_lowercase();
        assert!(clean.contains("你好"));
        assert!(clean.contains("https://example.com"));
        assert!(clean.contains("color:red"));
        assert!(!lower.contains("<script"));
        assert!(!lower.contains("<iframe"));
        assert!(!lower.contains("onclick"));
        assert!(!lower.contains("onerror"));
        assert!(!lower.contains("javascript:"));
        assert!(!lower.contains("position:"));
        assert!(clean_invite_html("<script>alert(1)</script><p><br></p>").is_empty());
    }

    #[test]
    fn rich_invite_message_contains_plain_html_and_calendar_parts() {
        let event = meeting();
        let ics = build_invite_ics(
            &event,
            &[CalendarAttendeeInput::Email("zhangsan@example.com".into())],
            "boss@example.com",
            "REQUEST",
            1,
        );
        let html = "<p onclick=\"evil()\">请准时参加</p><script>alert(1)</script><p><a href=\"javascript:alert(2)\">坏链接</a> <a href=\"https://example.com/meeting\">会议链接</a></p>";
        let email = build_invite_message(
            "boss@example.com",
            &["zhangsan@example.com".to_string()],
            "邀请：项目周会",
            "纯文本兜底说明",
            Some(html),
            &ics,
            "REQUEST",
        )
        .unwrap();
        let raw = String::from_utf8_lossy(&email.formatted()).to_string();
        let lower = raw.to_lowercase();
        assert!(raw.contains("text/plain"), "{raw}");
        assert!(raw.contains("text/html"), "{raw}");
        assert!(raw.contains("text/calendar; method=REQUEST"), "{raw}");
        assert!(raw.contains("multipart/mixed"), "{raw}");
        assert!(raw.contains("multipart/alternative"), "{raw}");
        assert!(!lower.contains("<script"));
        assert!(!lower.contains("onclick"));
        assert!(!lower.contains("javascript:alert"));

        let parsed = mail_parser::MessageParser::default()
            .parse(raw.as_bytes())
            .expect("构造出的邮件应能被 MIME 解析");
        let html_part = parsed.body_html(0).map(|v| v.into_owned()).unwrap_or_default();
        let text_part = parsed.body_text(0).map(|v| v.into_owned()).unwrap_or_default();
        assert!(html_part.contains("请准时参加"), "{html_part}");
        assert!(html_part.contains("https://example.com/meeting"), "{html_part}");
        assert!(!html_part.to_lowercase().contains("script"));
        assert!(!html_part.to_lowercase().contains("onclick"));
        assert!(!html_part.to_lowercase().contains("javascript:"));
        assert!(text_part.contains("请准时参加"), "{text_part}");
        assert!(!text_part.contains("<p>"));
        // 日历部分仍应保留（作为独立 part，method 头正确）。
        assert!(raw.contains("METHOD:REQUEST"));
    }

    #[test]
    fn ingest_reply_updates_partstat_and_cancel_marks_status() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        let mut event = series("", "");
        event.status = "CONFIRMED".into();
        event.attendees = vec![CalendarAttendee {
            name: "张三".into(),
            email: "zhangsan@example.com".into(),
            partstat: "NEEDS-ACTION".into(),
            role: "REQ-PARTICIPANT".into(),
        }];
        db.upsert_event(account, &event).unwrap();

        let reply = "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:series@example.com\r\nDTSTART:20260105T010000Z\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:zhangsan@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let outcome = ingest_imip(&db, account, reply).unwrap().unwrap();
        assert_eq!(outcome.action, "applied");
        let stored = db.event_by_uid(account, "series@example.com").unwrap().unwrap();
        assert_eq!(stored.attendees[0].partstat, "ACCEPTED");
        // 邮件提示要能跳回本地日程。
        assert_eq!(outcome.href, stored.href);
        assert_eq!(outcome.start_at, stored.start_at);

        let cancel = "BEGIN:VCALENDAR\r\nMETHOD:CANCEL\r\nBEGIN:VEVENT\r\nUID:series@example.com\r\nDTSTART:20260105T010000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let outcome = ingest_imip(&db, account, cancel).unwrap().unwrap();
        assert_eq!(outcome.action, "applied");
        let stored = db.event_by_uid(account, "series@example.com").unwrap().unwrap();
        assert_eq!(stored.status, "CANCELLED");
    }

    #[test]
    fn ingest_request_creates_temporary_copy_until_caldav_arrives() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        let request = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:invite-1@example.com\r\nDTSTART;TZID=Asia/Shanghai:20260201T140000\r\nDTEND;TZID=Asia/Shanghai:20260201T150000\r\nSUMMARY:外部评审\r\nORGANIZER:mailto:boss@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let outcome = ingest_imip(&db, account, request).unwrap().unwrap();
        assert_eq!(outcome.action, "imported");
        let stored = db.event_by_uid(account, "invite-1@example.com").unwrap().unwrap();
        assert_eq!(stored.href, "imip:invite-1@example.com");
        assert_eq!(stored.summary, "外部评审");
        // 新导入的临时副本也要能直接跳转。
        assert_eq!(outcome.href, "imip:invite-1@example.com");
        assert_eq!(outcome.collection, "imip:");
        assert_eq!(outcome.start_at, stored.start_at);

        // CalDAV 同步拿到真实 href 后，临时副本应被清掉。
        let mut remote = stored.clone();
        remote.href = "https://example.com/cas/default/invite-1.ics".into();
        db.upsert_event(account, &remote).unwrap();
        db.remove_duplicates(account, &remote.uid, &remote.collection, &remote.href)
            .unwrap();
        let all = db
            .events_between(account, remote.start_at - 1, remote.start_at + 1, None)
            .unwrap();
        assert_eq!(all.len(), 1);
        assert!(all[0].href.starts_with("https://"));
    }

    #[test]
    fn encode_path_segment_matches_server_form() {
        assert_eq!(
            encode_path_segment("18f1b1c8b810e8b0-91447@yx"),
            "18f1b1c8b810e8b0-91447%40yx"
        );
    }

    #[test]
    fn all_day_end_uses_local_midnight() {
        let (start, all_day) = parse_date(
            "20260103",
            &HashMap::from([("VALUE".to_string(), "DATE".to_string())]),
        )
        .unwrap();
        assert!(all_day);
        assert_eq!(
            Local.timestamp_millis_opt(start).unwrap().format("%H:%M").to_string(),
            "00:00"
        );
    }

    #[tokio::test]
    #[ignore = "需要真实 CalDAV 账号与网络（CM_USER / CM_PASSWORD）"]
    async fn live_caldav_discover_and_sync() {
        let Ok(email) = std::env::var("CM_USER") else {
            eprintln!("没有 CM_USER，跳过");
            return;
        };
        let Ok(password) = std::env::var("CM_PASSWORD") else {
            eprintln!("没有 CM_PASSWORD，跳过");
            return;
        };
        let host = std::env::var("CM_HOST").unwrap_or_else(|_| "mail.yuexiu-finance.com".into());
        let account = MailAccount {
            email: email.clone(),
            username: email.clone(),
            host: host.clone(),
            imap_port: 993,
            smtp_port: 465,
        };
        let client = CaldavClient::new(&email, &password).unwrap();
        let discovery = discover(&client, &host).await.expect("发现日历失败");
        eprintln!(
            "principal={} home={} collections={}",
            discovery.principal,
            discovery.home,
            discovery.collections.len()
        );
        assert!(!discovery.collections.is_empty());
        let collection = discovery.collections[0].clone();
        let etags = fetch_etags(&client, &collection.href)
            .await
            .expect("读取事件列表失败");
        eprintln!(
            "collection={} events={} ctag={}",
            collection.href,
            etags.len(),
            collection.ctag
        );
        assert!(!etags.is_empty(), "该日历应至少有一个事件");
        let sample = &etags[..etags.len().min(3)];
        let got = multiget(&client, &collection.href, sample)
            .await
            .expect("批量读取事件失败");
        eprintln!("multiget returned {} resources", got.len());
        for (entry, ics) in &got {
            let parsed = parse_master(ics).expect("解析事件失败");
            eprintln!(
                "  {} -> {} @ {}",
                entry.href,
                parsed.summary,
                Utc.timestamp_millis_opt(parsed.start_at)
                    .unwrap()
                    .to_rfc3339()
            );
        }
        assert!(!got.is_empty());
    }

    /// 真实的创建 → 读取 → 删除闭环（默认忽略，会在生产日历留一条几秒的测试事件）。
    #[tokio::test]
    #[ignore = "需要真实 CalDAV 账号与网络（CM_USER / CM_PASSWORD），会临时写入生产日历"]
    async fn live_caldav_write_roundtrip() {
        let Ok(email) = std::env::var("CM_USER") else {
            eprintln!("没有 CM_USER，跳过");
            return;
        };
        let Ok(password) = std::env::var("CM_PASSWORD") else {
            eprintln!("没有 CM_PASSWORD，跳过");
            return;
        };
        let host = std::env::var("CM_HOST").unwrap_or_else(|_| "mail.yuexiu-finance.com".into());
        let client = CaldavClient::new(&email, &password).unwrap();
        let discovery = discover(&client, &host).await.expect("发现日历失败");
        let collection = discovery.collections[0].clone();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let uid = format!("yx-live-{nanos:x}@probe");
        let href = format!("{}{uid}.ics", collection.href);
        let start = Utc::now().timestamp_millis() + 3_600_000;
        let event = CalendarEvent {
            href: href.clone(),
            collection: collection.href.clone(),
            etag: String::new(),
            uid: uid.clone(),
            summary: "YX CalDAV 写入测试（自动删除）".into(),
            location: "自动验收".into(),
            description: String::new(),
            start_at: start,
            end_at: Some(start + 1_800_000),
            all_day: false,
            organizer: email.clone(),
            status: "CONFIRMED".into(),
            rrule: String::new(),
            attendees: vec![],
            raw_ics: String::new(),
            invite_html: String::new(),
        };
        let ics = build_ics(&event, 0);
        let created = put_event(&client, &href, &ics, true).await.is_ok();
        let read = client
            .request("GET", &href, None, None, None, &[])
            .await
            .map(|response| response.status == 200)
            .unwrap_or(false);
        // Coremail 的 Depth:1 列表有缓存，刚 PUT 的资源可能查不到；改用单资源
        // PROPFIND 证明服务端已登记（列表延迟见 `remove_missing` 的宽限期）。
        let indexed = fetch_single_etag(&client, &href)
            .await
            .map(|etag| !etag.is_empty())
            .unwrap_or(false);
        let deleted = client
            .request("DELETE", &href, None, None, None, &[])
            .await
            .map(|response| matches!(response.status, 200 | 202 | 204 | 404))
            .unwrap_or(false);
        let gone = client
            .request("GET", &href, None, None, None, &[])
            .await
            .map(|response| response.status == 404)
            .unwrap_or(false);
        eprintln!(
            "created={created} read={read} indexed={indexed} deleted={deleted} gone={gone} href={href}"
        );
        assert!(created && read && indexed && deleted && gone);
    }

    /// 撤销的 CalDAV 半程：写入 `STATUS:CANCELLED` + 递增 `SEQUENCE` 后，服务端读回
    /// 必须是取消状态（iMIP 通知那半程不发真邮件，靠 `cancel_message_declares_cancel_method`
    /// 之类的单测保证）。
    #[tokio::test]
    #[ignore = "需要真实 CalDAV 账号与网络（CM_USER / CM_PASSWORD），会临时写入生产日历"]
    async fn live_caldav_cancel_marks_status() {
        let Ok(email) = std::env::var("CM_USER") else {
            eprintln!("没有 CM_USER，跳过");
            return;
        };
        let Ok(password) = std::env::var("CM_PASSWORD") else {
            eprintln!("没有 CM_PASSWORD，跳过");
            return;
        };
        let host = std::env::var("CM_HOST").unwrap_or_else(|_| "mail.yuexiu-finance.com".into());
        let client = CaldavClient::new(&email, &password).unwrap();
        let discovery = discover(&client, &host).await.expect("发现日历失败");
        let collection = discovery.collections[0].clone();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let uid = format!("yx-cancel-{nanos:x}@probe");
        let href = format!("{}{uid}.ics", collection.href);
        let start = Utc::now().timestamp_millis() + 3_600_000;
        let mut event = CalendarEvent {
            href: href.clone(),
            collection: collection.href.clone(),
            etag: String::new(),
            uid: uid.clone(),
            summary: "YX 撤销验收（自动删除）".into(),
            location: String::new(),
            description: String::new(),
            start_at: start,
            end_at: Some(start + 1_800_000),
            all_day: false,
            organizer: email.clone(),
            status: "CONFIRMED".into(),
            rrule: String::new(),
            attendees: vec![CalendarAttendee {
                name: String::new(),
                email: "someone@example.com".into(),
                partstat: "NEEDS-ACTION".into(),
                role: "REQ-PARTICIPANT".into(),
            }],
            raw_ics: String::new(),
            invite_html: String::new(),
        };
        let created = put_event(&client, &href, &build_ics(&event, 0), true)
            .await
            .is_ok();
        let cancel_ics = build_cancel_ics(
            &event,
            1,
            &[participant("someone@example.com", "REQ-PARTICIPANT")],
            &email,
        );
        event.status = "CANCELLED".into();
        let cancelled = put_event(&client, &href, &cancel_ics, false).await.is_ok();
        let body = client
            .request("GET", &href, None, None, None, &[])
            .await
            .map(|response| response.body)
            .unwrap_or_default();
        let marks_status = body.contains("STATUS:CANCELLED");
        let bumped = body.contains("SEQUENCE:1");
        let deleted = client
            .request("DELETE", &href, None, None, None, &[])
            .await
            .map(|response| matches!(response.status, 200 | 202 | 204 | 404))
            .unwrap_or(false);
        eprintln!(
            "created={created} cancelled={cancelled} status={marks_status} sequence={bumped} deleted={deleted} href={href}"
        );
        assert!(created && cancelled && marks_status && bumped && deleted);
    }
}
