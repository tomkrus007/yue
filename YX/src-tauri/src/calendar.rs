//! 日程（CalDAV）与会议邀请（iMIP）。
//!
//! 同步策略：集合级 `ctag` 判断是否需要拉取；需要时 `PROPFIND Depth:1` 取每事件
//! `etag`，只对变化的 href 发 `calendar-multiget`，再按 href 集合对齐本地删除。
//! Coremail 已实测支持 `calendar-multiget`（Stage 2 探测，见
//! `doc/Coremail接入路线决策.md` §6.5）。
//!
//! 认证与邮件共用同一把钥匙串密码（`mail::resolve_password`），不新增密码存储。
//! 首期不做 RRULE 展开：保留原始规则，按主实例展示，UI 明确提示。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use chrono::{Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use lettre::message::header::ContentType;
use lettre::message::{Mailbox, MultiPart, SinglePart};
use lettre::{Message, Transport};
use serde::Serialize;
use tauri::State;
use url::Url;

use crate::calendar_store::{
    CalendarAttendee, CalendarCollectionRow, CalendarDb, CalendarDraft, CalendarEvent,
    CalendarSyncResult,
};
use crate::mail::{resolve_password, MailAccount};
use crate::mail_transport::smtp_transport;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const MULTIGET_BATCH: usize = 40;
const PROPFIND_ETAG: &str = "<d:getetag/>";
const PROPFIND_COLLECTION: &str = "<d:resourcetype/><d:displayname/><cs:getctag/>";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarVerify {
    pub principal: String,
    pub home: String,
    pub collections: Vec<CalendarCollectionRow>,
    pub default_collection: String,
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
        for _ in 0..8 {
            let verb = reqwest::Method::from_bytes(method.as_bytes())
                .map_err(|e| format!("非法 CalDAV 方法 {method}：{e}"))?;
            let mut req = self
                .http
                .request(verb, &current)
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
                req = req
                    .header(
                        "Content-Type",
                        content_type.unwrap_or("application/xml; charset=utf-8"),
                    )
                    .body(payload.to_string());
            }
            let response = req.send().await.map_err(|e| {
                format!("访问 CalDAV 失败：{e}")
            })?;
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
        collections.push(CalendarCollectionRow {
            href: url,
            display: first_text(response, "displayname").unwrap_or_else(|| "未命名日历".into()),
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
            };
            db.upsert_event(&account.email, &event)?;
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
    account: MailAccount,
    password: Option<String>,
) -> Result<CalendarVerify, String> {
    let password = resolve_password(&account.email, password)?;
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
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    collection: Option<String>,
    force: Option<bool>,
) -> Result<CalendarSyncResult, String> {
    let db = db.inner().clone();
    let password = resolve_password(&account.email, password)?;
    sync_collection(&db, &account, &password, collection, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn calendar_events(
    db: State<'_, CalendarDb>,
    account: String,
    start: i64,
    end: i64,
) -> Result<Vec<CalendarEvent>, String> {
    db.events_between(&account, start, end)
}

#[tauri::command]
pub async fn calendar_create(
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    collection: String,
    draft: CalendarDraft,
) -> Result<CalendarEvent, String> {
    if draft.summary.trim().is_empty() {
        return Err("主题不能为空".into());
    }
    let password = resolve_password(&account.email, password)?;
    let client = CaldavClient::new(&account.username, &password)?;
    let collection = if collection.ends_with('/') {
        collection
    } else {
        format!("{collection}/")
    };
    let uid = draft.uid.clone().unwrap_or_else(generate_uid);
    let href = format!("{collection}{uid}.ics");
    let mut event = CalendarEvent {
        href: href.clone(),
        collection: collection.clone(),
        etag: String::new(),
        uid: uid.clone(),
        summary: draft.summary.trim().to_string(),
        location: draft.location.clone(),
        description: draft.description.clone(),
        start_at: draft.start_at,
        end_at: draft.end_at,
        all_day: draft.all_day,
        organizer: account.email.clone(),
        status: "CONFIRMED".into(),
        rrule: String::new(),
        attendees: draft
            .attendees
            .iter()
            .filter(|value| !value.trim().is_empty())
            .map(|value| CalendarAttendee {
                name: String::new(),
                email: value.trim().to_string(),
                partstat: "NEEDS-ACTION".into(),
                role: "REQ-PARTICIPANT".into(),
            })
            .collect(),
        raw_ics: String::new(),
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
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    draft: CalendarDraft,
) -> Result<CalendarEvent, String> {
    if draft.summary.trim().is_empty() {
        return Err("主题不能为空".into());
    }
    let password = resolve_password(&account.email, password)?;
    let existing = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    let client = CaldavClient::new(&account.username, &password)?;
    let sequence = parse_sequence(&existing.raw_ics) + 1;
    let mut event = existing.clone();
    event.summary = draft.summary.trim().to_string();
    event.location = draft.location;
    event.description = draft.description;
    event.start_at = draft.start_at;
    event.end_at = draft.end_at;
    event.all_day = draft.all_day;
    if !draft.attendees.is_empty() {
        event.attendees = draft
            .attendees
            .iter()
            .filter(|value| !value.trim().is_empty())
            .map(|value| CalendarAttendee {
                name: String::new(),
                email: value.trim().to_string(),
                partstat: "NEEDS-ACTION".into(),
                role: "REQ-PARTICIPANT".into(),
            })
            .collect();
    }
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
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
) -> Result<(), String> {
    let password = resolve_password(&account.email, password)?;
    let existing = db.event_by_href(&account.email, &href)?;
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
    db: State<'_, CalendarDb>,
    account: MailAccount,
    password: Option<String>,
    href: String,
    to: Vec<String>,
    message: Option<String>,
) -> Result<(), String> {
    if to.is_empty() {
        return Err("邀请收件人不能为空".into());
    }
    let password = resolve_password(&account.email, password)?;
    let event = db
        .event_by_href(&account.email, &href)?
        .ok_or_else(|| "本地找不到该日程，请先同步".to_string())?;
    let invitees: Vec<String> = to
        .iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect();
    let ics = build_invite_ics(&event, &invitees, &account.email, "REQUEST");
    let subject = format!("邀请：{}", event.summary);
    let body = message
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("{} 邀请您参加会议。", account.email));
    let email = build_invite_message(&account.email, &invitees, &subject, &body, &ics)?;
    let transport = smtp_transport(&account, &password)?;
    transport
        .send(&email)
        .map(|_| ())
        .map_err(|e| format!("发送邀请失败：{e}"))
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

// ---------------------------------------------------------------------------
// 写入辅助
// ---------------------------------------------------------------------------

async fn put_event(
    client: &CaldavClient,
    href: &str,
    ics: &str,
    create: bool,
) -> Result<(), String> {
    let mut extra: Vec<(&str, String)> =
        vec![("Content-Type", "text/calendar; charset=utf-8".to_string())];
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
    recurrence_id: bool,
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
                            role: params.get("ROLE").cloned().unwrap_or_default(),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    events
}

/// 每个资源只取主实例（没有 `RECURRENCE-ID` 的那条），系列展开留到后续阶段。
fn parse_master(ics: &str) -> Option<ParsedEvent> {
    let mut events = parse_events(ics);
    if let Some(index) = events.iter().position(|event| !event.recurrence_id) {
        return Some(events.remove(index));
    }
    events.into_iter().next()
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
    if !event.description.is_empty() {
        lines.push(format!(
            "DESCRIPTION:{}",
            escape_text(&event.description)
        ));
    }
    lines.push(format!("STATUS:{}", if event.status.is_empty() {
        "CONFIRMED"
    } else {
        event.status.as_str()
    }));
    lines.push(format!("SEQUENCE:{sequence}"));
    if !event.organizer.is_empty() {
        lines.push(format!("ORGANIZER:mailto:{}", event.organizer));
    }
    for attendee in &event.attendees {
        let mut params = vec![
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

fn build_invite_ics(event: &CalendarEvent, attendees: &[String], organizer: &str, method: &str) -> String {
    let mut invite = event.clone();
    invite.attendees = attendees
        .iter()
        .map(|email| CalendarAttendee {
            name: String::new(),
            email: email.clone(),
            partstat: "NEEDS-ACTION".into(),
            role: "REQ-PARTICIPANT".into(),
        })
        .collect();
    invite.organizer = organizer.to_string();
    let base = build_ics(&invite, 0);
    base.replace(
        "CALSCALE:GREGORIAN\r\n",
        &format!("CALSCALE:GREGORIAN\r\nMETHOD:{method}\r\n"),
    )
}

fn build_invite_message(
    from: &str,
    attendees: &[String],
    subject: &str,
    body: &str,
    ics: &str,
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
    let text = SinglePart::plain(body.to_string());
    let calendar = SinglePart::builder()
        .header(
            ContentType::parse("text/calendar; method=REQUEST; charset=utf-8")
                .map_err(|e| format!("构造日历 MIME 失败：{e}"))?,
        )
        .body(ics.to_string());
    builder
        .multipart(MultiPart::alternative().singlepart(text).singlepart(calendar))
        .map_err(|e| format!("构造邀请邮件失败：{e}"))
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
}
