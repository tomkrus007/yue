//! 邮件收发（IMAP / SMTP）。
//!
//! 为什么放在 Rust：IMAP 993 与 SMTP 465 是裸 TCP/TLS，WebView 的 `fetch` 只能发
//! HTTP，做不了；MIME 解析也统一在 Rust 侧做，前端只拿结构化结果。
//!
//! 约定：
//! - 只读操作统一用 `BODY.PEEK[...]`，避免看一封邮件就把它标记成已读；
//! - 邮箱密码由 Rust 写入本地 SQLite，不进入日志；
//! - IMAP 连接由 `mail_transport::ImapPool` 按账号复用，命令都在
//!   `spawn_blocking` 里跑，不阻塞 Tauri 主线程。

use std::collections::{HashMap, HashSet};

use base64::{Engine, engine::general_purpose::STANDARD};
use dom_query::Document;
use mail_parser::PartId;
use percent_encoding::percent_decode_str;

use imap_proto::types::{BodyStructure, MessageSection, SectionPath};
use lettre::message::{
    header::{ContentDisposition, ContentId, ContentType},
    Attachment, Mailbox, MultiPart, SinglePart,
};
use lettre::{Message, Transport};
use mail_parser::DateTime;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::async_runtime::spawn_blocking;
use tauri::{Manager, State};
use utf7_imap::{decode_utf7_imap, encode_utf7_imap};

use crate::calendar::MailCalendar;
use crate::calendar_store::CalendarDb;
use crate::db::Db;
use crate::mail_rules::{self, MailHeaders, RuleAction};
use crate::mail_store::{ArchiveEntry, MailDb};
use crate::mail_transport::{smtp_transport, ImapPool, ImapSession};

/// 正文内嵌图片展开后的总字节上限，避免 WebView 负担过重。
const MAX_EMBEDDED_IMAGE_BYTES: usize = 16 * 1024 * 1024;
/// 取附件时允许整封原始邮件的大小（附件包含在原始邮件里）。
const MAX_ATTACHMENT_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
/// 图片预览走 base64 塞进 IPC，过大的图会让 WebView 卡住，超过就只允许另存后查看。
const MAX_PREVIEW_IMAGE_BYTES: usize = 24 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAccount {
    pub email: String,
    pub username: String,
    pub host: String,
    pub imap_port: u16,
    pub smtp_port: u16,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailFolder {
    /// IMAP 原始名（modified UTF-7），select/fetch 必须用它。
    pub name: String,
    /// 给人看的中文名。
    pub display: String,
    pub attributes: Vec<String>,
    /// 服务端声明的系统文件夹（收件箱/已发送/草稿箱/已删除/垃圾邮件/归档），
    /// 不允许改名或删除；前端也据此隐藏管理入口。
    pub system: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyResult {
    pub folders: Vec<MailFolder>,
    /// 服务端层级分隔符（大多数是 `/`，供新建/重命名子文件夹拼路径）。
    pub delimiter: String,
    pub smtp_ok: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSummary {
    pub uid: u32,
    pub subject: String,
    pub from: String,
    pub from_name: String,
    pub date: Option<String>,
    pub flags: Vec<String>,
    pub seen: bool,
    /// 会话根（归一化后的 Message-ID）；用于列表聚合。
    pub thread_id: Option<String>,
    /// 会话根是否来自 `References`/`In-Reply-To`。
    /// `false` 表示只有自身 `Message-ID`（转发常属于这种：换了新 id、不带引用链）。
    pub threaded: bool,
    /// Exchange `Thread-Index` 的会话 id（前 22 个字符）。
    /// 转发通常不带 `References`，但会继承该值，可据此把转发并回原会话。
    pub thread_index: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub total: u32,
    pub items: Vec<MessageSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub added: u32,
    pub uid_validity: u32,
    pub total: u32,
    /// 本批次被到达规则处理掉的邮件数（移走 / 删除 / 只标已读）。
    pub filed: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAttachment {
    /// 正文附件列表中的序号；保存时按它从缓存的正文里取名称/类型再定位分片。
    pub index: usize,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub inline: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailBody {
    pub uid: u32,
    pub subject: String,
    pub from: String,
    pub from_name: String,
    pub to: String,
    pub cc: String,
    pub date: Option<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<MailAttachment>,
    /// RFC 5322 `Message-ID`；回复时写进 `In-Reply-To`。
    pub message_id: Option<String>,
    /// `References` 链；回复时把原 `Message-ID` 追加到末尾。
    pub references: Vec<String>,
    /// 邮件里附带的 iCalendar（iMIP）处理结果。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar: Option<MailCalendar>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequest {
    pub account: MailAccount,
    pub password: Option<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    /// 密送地址：只进 SMTP 信封，正式发出的邮件头会去掉 Bcc。
    #[serde(default)]
    pub bcc: Vec<String>,
    pub subject: String,
    /// HTML 源码；`html` 为 false 时按纯文本发送。
    pub body: String,
    /// 正文是否 HTML。HTML 邮件会同时带一份 `text/plain` 备选正文。
    #[serde(default)]
    pub html: bool,
    pub in_reply_to: Option<String>,
    /// `References` 链（不含本条 `In-Reply-To` 的父消息 id）。
    #[serde(default)]
    pub references: Vec<String>,
    /// 本地文件路径；Rust 直接读文件拼 MIME，前端不读字节。
    #[serde(default)]
    pub attachments: Vec<String>,
}

// ---------------------------------------------------------------- 密码

fn stored_password(db: &Db, email: &str) -> Result<Option<String>, String> {
    db.lock()?
        .query_row(
            "SELECT password FROM mail_credentials WHERE email = ?1",
            params![email.to_lowercase()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取邮箱凭据失败：{e}"))
}

/// 入参密码优先；否则读本地凭据。
pub(crate) fn resolve_password(
    db: &Db,
    email: &str,
    password: Option<String>,
) -> Result<String, String> {
    if let Some(value) = password.filter(|p| !p.is_empty()) {
        return Ok(value);
    }
    stored_password(db, email)?.ok_or_else(|| "没有已保存的邮箱密码，请重新登录云上越秀".into())
}

#[tauri::command]
pub async fn mail_save_password(
    credentials: State<'_, Db>,
    email: String,
    password: String,
) -> Result<(), String> {
    if password.is_empty() {
        return Err("密码不能为空".into());
    }
    credentials.lock()?
        .execute(
            "INSERT INTO mail_credentials (email, password) VALUES (?1, ?2)
             ON CONFLICT(email) DO UPDATE SET password = excluded.password",
            params![email.to_lowercase(), password],
        )
        .map(|_| ())
        .map_err(|e| format!("保存邮箱凭据失败：{e}"))
}

#[tauri::command]
pub async fn mail_password_saved(credentials: State<'_, Db>, email: String) -> Result<bool, String> {
    Ok(stored_password(&credentials, &email)?.is_some())
}

#[tauri::command]
pub async fn mail_clear_password(credentials: State<'_, Db>, email: String) -> Result<(), String> {
    credentials.lock()?
        .execute(
            "DELETE FROM mail_credentials WHERE email = ?1",
            params![email.to_lowercase()],
        )
        .map(|_| ())
        .map_err(|e| format!("清除邮箱凭据失败：{e}"))
}

// ---------------------------------------------------------------- IMAP

fn format_date(date: &DateTime) -> String {
    let sign = if date.tz_before_gmt { '-' } else { '+' };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}{:02}:{:02}",
        date.year, date.month, date.day, date.hour, date.minute, date.second, sign, date.tz_hour, date.tz_minute
    )
}

fn address_text(list: Option<mail_parser::AddressList<'_>>) -> String {
    list.and_then(|list| list.first())
        .map(|mailbox| {
            let email = mailbox.address().unwrap_or("");
            match mailbox.name() {
                Some(name) if !name.is_empty() => format!("{name} <{email}>"),
                _ => email.to_string(),
            }
        })
        .unwrap_or_default()
}

fn first_name(list: Option<mail_parser::AddressList<'_>>) -> String {
    list.and_then(|list| list.first())
        .and_then(|mailbox| mailbox.name())
        .unwrap_or("")
        .to_string()
}

fn ok_or_empty(value: Option<&str>) -> String {
    value.unwrap_or("").to_string()
}

fn attributes(name: &imap::types::Name) -> Vec<String> {
    name.attributes()
        .iter()
        .map(|attribute| format!("{attribute:?}"))
        .collect()
}

/// 文件夹显示名：优先看服务端声明的特殊用途，再按常见英文名兜底。
///
/// Coremail 的 `LIST` 返回的是 `INBOX` / `Sent Items` / `Drafts` / `Trash`，
/// 直接显示会和界面里的中文混在一起，所以这里统一成中文；自定义文件夹保持原名。
fn folder_display(name: &str, attributes: &[String]) -> String {
    let has = |wanted: &str| {
        attributes
            .iter()
            .any(|value| value.to_ascii_lowercase().contains(&wanted.to_ascii_lowercase()))
    };
    if has("\\Inbox") || name.eq_ignore_ascii_case("INBOX") {
        return "收件箱".into();
    }
    if has("\\Sent") {
        return "已发送".into();
    }
    if has("\\Drafts") {
        return "草稿箱".into();
    }
    if has("\\Trash") {
        return "已删除".into();
    }
    if has("\\Junk") || has("\\Spam") {
        return "垃圾邮件".into();
    }
    if has("\\Archive") {
        return "归档".into();
    }
    if has("\\Flagged") {
        return "星标".into();
    }
    if has("\\All") {
        return "所有邮件".into();
    }
    if has("\\Important") {
        return "重要".into();
    }

    let decoded = decode_utf7_imap(name.to_string());
    let leaf = decoded.rsplit('/').next().unwrap_or(&decoded).trim();
    match leaf.to_ascii_lowercase().as_str() {
        "inbox" | "收件箱" => "收件箱".into(),
        "sent" | "sent items" | "sent messages" | "已发送" | "已发送邮件" => "已发送".into(),
        "drafts" | "draft" | "草稿箱" | "草稿" => "草稿箱".into(),
        "trash" | "deleted items" | "deleted messages" | "已删除" | "已删除邮件" | "垃圾箱" => {
            "已删除".into()
        }
        "junk" | "junk e-mail" | "junk email" | "spam" | "垃圾邮件" => "垃圾邮件".into(),
        "archive" | "archives" | "归档" => "归档".into(),
        "templates" | "template" | "模板" => "模板".into(),
        "notes" | "备忘录" => "备忘录".into(),
        "outbox" | "发件箱" => "发件箱".into(),
        "all mail" | "所有邮件" => "所有邮件".into(),
        _ => decoded,
    }
}

/// Coremail/Exchange 会把「同步问题 / 本地故障 / 冲突 / 服务器故障」「发件箱」
/// 「Virus Items」「personal」等系统或客户端内部文件夹也暴露在 `LIST` 里。
/// 这些不是用户邮箱里的真实信件，显示出来只会干扰；返回列表前统一过滤，
/// 服务端数据不动（仍可用 `mail_move` 等命令按原始名访问）。
/// 「同步问题」按整棵子树过滤。
pub(crate) fn is_hidden_mailbox(name: &str) -> bool {
    let decoded = decode_utf7_imap(name.to_string()).replace('\\', "/");
    let lower = decoded.trim().to_lowercase();
    if lower == "sync issues" || lower.starts_with("sync issues/") {
        return true;
    }
    if lower == "同步问题" || lower.starts_with("同步问题/") {
        return true;
    }
    let leaf = lower.rsplit('/').next().unwrap_or(&lower).trim();
    matches!(
        leaf,
        "outbox" | "发件箱" | "personal" | "virus items" | "virus" | "病毒邮件" | "病毒"
    )
}

/// 列出可见文件夹（已过滤系统文件夹），同时带回层级分隔符。
fn list_folders(session: &mut ImapSession) -> Result<(Vec<MailFolder>, String), String> {
    let names = session
        .list(None, Some("*"))
        .map_err(|e| format!("读取文件夹失败：{e}"))?;
    let delimiter = names
        .iter()
        .find_map(|name| name.delimiter())
        .map(str::to_string)
        .unwrap_or_else(|| "/".to_string());
    let folders = names
        .iter()
        .filter(|name| !is_hidden_mailbox(name.name()))
        .map(|name| {
            let flags = attributes(name);
            MailFolder {
                display: folder_display(name.name(), &flags),
                name: name.name().to_string(),
                attributes: flags,
                system: is_system_folder(name),
            }
        })
        .collect();
    Ok((folders, delimiter))
}

fn flag_names(flags: &[imap::types::Flag]) -> Vec<String> {
    flags
        .iter()
        .map(|flag| match flag {
            imap::types::Flag::Seen => "seen",
            imap::types::Flag::Answered => "answered",
            imap::types::Flag::Flagged => "flagged",
            imap::types::Flag::Deleted => "deleted",
            imap::types::Flag::Draft => "draft",
            imap::types::Flag::Recent => "recent",
            other => return format!("{other:?}").to_lowercase(),
        }
        .to_string())
        .collect()
}

fn summary_from(uid: u32, flags: Vec<String>, raw: &[u8], seen: bool) -> MessageSummary {
    let parsed = mail_parser::MessageParser::default().parse(raw);
    MessageSummary {
        uid,
        subject: parsed
            .as_ref()
            .and_then(|m| m.subject())
            .map(str::to_string)
            .unwrap_or_else(|| "(无主题)".to_string()),
        from: parsed
            .as_ref()
            .map(|m| address_text(m.from()))
            .unwrap_or_default(),
        from_name: parsed
            .as_ref()
            .map(|m| first_name(m.from()))
            .unwrap_or_default(),
        date: parsed.as_ref().and_then(|m| m.date()).map(|d| format_date(&d)),
        flags,
        seen,
        thread_id: parsed.as_ref().and_then(thread_root),
        threaded: parsed.as_ref().is_some_and(has_thread_headers),
        thread_index: parsed.as_ref().and_then(thread_index_of),
    }
}

/// Exchange/Outlook 的 `Thread-Index`：前 22 个 base64 字符在同一会话内一致，
/// 转发也继承该值。Coremail 侧没有这个头时返回 `None`。
fn thread_index_of(parsed: &mail_parser::Message) -> Option<String> {
    let header = parsed.headers().get("Thread-Index")?;
    let text = header
        .value()
        .as_text()
        .map(str::to_string)
        .unwrap_or_else(|| String::from_utf8_lossy(header.raw_value()).to_string());
    let value = text.trim();
    // 用字符而不是字节切，避免头部被篡改成非 ASCII 时 panic。
    let prefix: String = value.chars().take(22).collect();
    if prefix.chars().count() < 22 {
        return None;
    }
    Some(prefix.to_ascii_lowercase())
}

/// 是否带了能直接串会话的头（转发不一定带）。
fn has_thread_headers(parsed: &mail_parser::Message) -> bool {
    parsed
        .references()
        .is_some_and(|list| !list.is_empty())
        || parsed
            .in_reply_to()
            .is_some_and(|list| !list.is_empty())
}

/// 把一次 FETCH 结果转成列表项；UID FETCH 的返回顺序是升序，这里反转成新邮件在前。
fn collect_summaries(fetched: &[imap::types::Fetch], out: &mut Vec<MessageSummary>) {
    for message in fetched.iter().rev() {
        let uid = message.uid.unwrap_or(0);
        let flags = flag_names(message.flags());
        let seen = flags.iter().any(|f| f == "seen");
        out.push(summary_from(uid, flags, message.header().unwrap_or(&[]), seen));
    }
}

/// 取两个「待补起点」里更早的那个：规则失败的和超出本批上限的都算没处理。
fn earliest_pending(a: Option<u32>, b: Option<u32>) -> Option<u32> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// 同步游标不能越过还没处理的新邮件（规则失败或超出本批上限），
/// 否则游标一跳过去，那些邮件就永久漏跑规则。
fn next_cursor(max_uid: u32, pending: Option<u32>) -> u32 {
    match pending {
        Some(uid) => max_uid.min(uid.saturating_sub(1)),
        None => max_uid,
    }
}

/// 会话根：优先 `References` 第一个，其次 `In-Reply-To`，最后自身 `Message-ID`。
fn thread_root(parsed: &mail_parser::Message) -> Option<String> {
    parsed
        .references()
        .and_then(|list| list.first())
        .or_else(|| parsed.in_reply_to().and_then(|list| list.first()))
        .or_else(|| parsed.message_id())
        .map(normalize_message_id)
}

/// Message-ID 归一化：去尖括号、去空白、转小写，用来做分组键。
fn normalize_message_id(value: &str) -> String {
    value
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_ascii_lowercase()
}

fn wrapped_html(html: &str) -> String {
    // 默认阻断远程图片与脚本；样式内联保留。sandbox 在 iframe 上再兜一层。
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">\
<meta http-equiv=\"Content-Security-Policy\" \
content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline';\">\
<base target=\"_blank\"></head>\
<body style=\"margin:0;padding:12px;font:14px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;color:#171717;\">{html}</body></html>"
    )
}

// ---------------------------------------------------------------- 命令

#[tauri::command]
pub async fn mail_verify(
    credentials: State<'_, Db>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
) -> Result<VerifyResult, String> {
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        let (folders, delimiter) = list_folders(&mut session)?;

        let smtp_ok = match smtp_transport(&account, &password) {
            Ok(transport) => transport.test_connection().unwrap_or(false),
            Err(_) => false,
        };
        Ok(VerifyResult {
            folders,
            delimiter,
            smtp_ok,
        })
    })
    .await
    .map_err(|e| format!("校验邮箱失败：{e}"))?
}

/// 只列文件夹（设置页新建/删除/重命名后刷新用），不重复测 SMTP。
#[tauri::command]
pub async fn mail_folders(
    credentials: State<'_, Db>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
) -> Result<VerifyResult, String> {
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        let (folders, delimiter) = list_folders(&mut session)?;
        Ok(VerifyResult {
            folders,
            delimiter,
            smtp_ok: true,
        })
    })
    .await
    .map_err(|e| format!("读取文件夹失败：{e}"))?
}

/// 把界面里的名称（用 `/` 分隔层级）编码成 IMAP 路径。
fn encode_folder_path(name: &str) -> String {
    name.split('/')
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .map(|segment| encode_utf7_imap(segment.to_string()))
        .collect::<Vec<_>>()
        .join("/")
}

/// 新建文件夹；返回刷新后的可见文件夹列表。
#[tauri::command]
pub async fn mail_folder_create(
    credentials: State<'_, Db>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    name: String,
    parent: Option<String>,
) -> Result<VerifyResult, String> {
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let path = encode_folder_path(&name);
        if path.is_empty() {
            return Err("文件夹名称不能为空".to_string());
        }
        let mut session = pool.session(&account, &password)?;
        let full = match parent.filter(|value| !value.trim().is_empty()) {
            Some(parent) => format!("{}/{}", parent.trim().trim_end_matches('/'), path),
            None => path,
        };
        session
            .create(&full)
            .map_err(|e| format!("新建文件夹失败：{e}"))?;
        let (folders, delimiter) = list_folders(&mut session)?;
        Ok(VerifyResult {
            folders,
            delimiter,
            smtp_ok: true,
        })
    })
    .await
    .map_err(|e| format!("新建文件夹失败：{e}"))?
}

/// 删除自定义文件夹。系统文件夹（收件箱/已发送/草稿/已删除/垃圾/归档）一律拒绝。
#[tauri::command]
pub async fn mail_folder_delete(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    name: String,
) -> Result<VerifyResult, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        let names = session
            .list(None, Some("*"))
            .map_err(|e| format!("读取文件夹失败：{e}"))?;
        let target = names
            .iter()
            .find(|item| item.name() == name)
            .ok_or_else(|| "文件夹不存在或已被删除".to_string())?;
        if is_system_folder(target) {
            return Err("系统文件夹不能删除".to_string());
        }
        session
            .delete(&name)
            .map_err(|e| format!("删除文件夹失败：{e}"))?;
        // 服务端文件夹没了，本地缓存与同步游标也必须清掉，否则未读角标会永远多一块。
        let _ = db.clear_mailbox(&account.email, &name);
        let (folders, delimiter) = list_folders(&mut session)?;
        Ok(VerifyResult {
            folders,
            delimiter,
            smtp_ok: true,
        })
    })
    .await
    .map_err(|e| format!("删除文件夹失败：{e}"))?
}

/// 重命名文件夹；`name` 是当前 IMAP 原始名，`new_name` 是界面上填的新名称。
#[tauri::command]
pub async fn mail_folder_rename(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    name: String,
    new_name: String,
) -> Result<VerifyResult, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        let names = session
            .list(None, Some("*"))
            .map_err(|e| format!("读取文件夹失败：{e}"))?;
        let target = names
            .iter()
            .find(|item| item.name() == name)
            .ok_or_else(|| "文件夹不存在或已被删除".to_string())?;
        if is_system_folder(target) {
            return Err("系统文件夹不能重命名".to_string());
        }
        let path = encode_folder_path(&new_name);
        if path.is_empty() {
            return Err("文件夹名称不能为空".to_string());
        }
        if path == name {
            return Err("新名称与原名相同".to_string());
        }
        session
            .rename(&name, &path)
            .map_err(|e| format!("重命名文件夹失败：{e}"))?;
        // 缓存按文件夹名索引：旧名与新名都要清，改名后重新同步。
        let _ = db.clear_mailbox(&account.email, &name);
        let _ = db.clear_mailbox(&account.email, &path);
        let (folders, delimiter) = list_folders(&mut session)?;
        Ok(VerifyResult {
            folders,
            delimiter,
            smtp_ok: true,
        })
    })
    .await
    .map_err(|e| format!("重命名文件夹失败：{e}"))?
}

/// 系统文件夹：收件箱、已发送、草稿、已删除、垃圾、归档等特殊用途。
fn is_system_folder(name: &imap::types::Name) -> bool {
    let display = folder_display(name.name(), &attributes(name));
    let special = name.attributes().iter().any(|attribute| {
        matches!(attribute, imap::types::NameAttribute::Custom(value)
            if value.eq_ignore_ascii_case("\\Inbox")
                || value.eq_ignore_ascii_case("\\Sent")
                || value.eq_ignore_ascii_case("\\Drafts")
                || value.eq_ignore_ascii_case("\\Trash")
                || value.eq_ignore_ascii_case("\\Junk")
                || value.eq_ignore_ascii_case("\\Spam")
                || value.eq_ignore_ascii_case("\\Archive")
                || value.eq_ignore_ascii_case("\\All"))
    });
    special
        || name.name().eq_ignore_ascii_case("INBOX")
        || matches!(
            display.as_str(),
            "收件箱" | "已发送" | "草稿箱" | "已删除" | "垃圾邮件" | "归档"
        )
}

/// 从 IMAP 拉一页列表头（最新在前）。`offset` 按服务端序列号倒推。
fn fetch_page(
    session: &mut ImapSession,
    mailbox: &str,
    offset: u32,
    limit: u32,
) -> Result<(u32, MessagePage), String> {
    let selected = session
        .select(mailbox)
        .map_err(|e| format!("打开文件夹失败：{e}"))?;
    let uidvalidity = selected.uid_validity.unwrap_or(0);
    let total = selected.exists;
    if total == 0 || offset >= total {
        return Ok((
            uidvalidity,
            MessagePage {
                total,
                items: Vec::new(),
            },
        ));
    }
    let end = total - offset; // 序列号从 1 开始，offset=0 时取最新
    let start = end.saturating_sub(limit - 1).max(1);
    let fetched = session
        .fetch(format!("{start}:{end}"), "(UID FLAGS BODY.PEEK[HEADER])")
        .map_err(|e| format!("读取邮件列表失败：{e}"))?;

    let mut items = Vec::with_capacity(fetched.len());
    for message in fetched.iter().rev() {
        let uid = message.uid.unwrap_or(0);
        let flags = flag_names(message.flags());
        let seen = flags.iter().any(|f| f == "seen");
        items.push(summary_from(uid, flags, message.header().unwrap_or(&[]), seen));
    }
    Ok((uidvalidity, MessagePage { total, items }))
}

#[tauri::command]
pub async fn mail_list(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    offset: u32,
    limit: u32,
) -> Result<MessagePage, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    let limit = limit.clamp(1, 200);
    spawn_blocking(move || {
        // 取 FLAGS 与写缓存必须和「标记已读/未读」互斥：翻页窗口会随新邮件整体后移，
        // 这一页可能正好包含用户刚点开的那封，旧快照会把已读状态写回去。
        let _sync = db.lock_sync()?;
        let mut session = pool.session(&account, &password)?;
        let (uidvalidity, page) = fetch_page(&mut session, &mailbox, offset, limit)?;

        // UIDVALIDITY 变了说明服务端重建过邮箱，旧缓存全部作废。
        if let Some((cached, _)) = db.sync_state(&account.email, &mailbox)? {
            if cached != uidvalidity {
                db.clear_mailbox(&account.email, &mailbox)?;
            }
        }
        db.upsert_summaries(&account.email, &mailbox, uidvalidity, &page.items)?;
        // 同步游标只由 `mail_sync` 推进。按序列号翻页时窗口会随新邮件到达整体后移，
        // 这一页里可能混入还没跑过规则的新邮件；在这里推进游标会让它们永远跳过规则
        // （规则「偶尔不生效」的根因）。缓存照写，规则留给下一次增量同步补。
        Ok(page)
    })
    .await
    .map_err(|e| format!("读取邮件列表失败：{e}"))?
}

/// 增量同步：只拉 `last_uid` 之后的新邮件并写缓存，不返回正文。
#[tauri::command]
pub async fn mail_sync(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    limit: u32,
    trash_retention_days: Option<u32>,
) -> Result<SyncResult, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    let limit = limit.clamp(1, 500);
    spawn_blocking(move || {
        let _sync = db.lock_sync()?;
        let mut session = pool.session(&account, &password)?;
        match purge_expired_trash(
            &mut session,
            &db,
            &account.email,
            trash_retention_days.unwrap_or(7).max(1),
        ) {
            Ok(true) => {
                session.discard();
                session = pool.session(&account, &password)?;
            }
            Ok(false) => {}
            Err(error) => eprintln!("自动清理已删除邮件失败：{error}"),
        }
        let selected = session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let uidvalidity = selected.uid_validity.unwrap_or(0);
        let exists = selected.exists;
        if exists == 0 {
            db.clear_mailbox(&account.email, &mailbox)?;
            return Ok(SyncResult {
                added: 0,
                uid_validity: uidvalidity,
                total: 0,
                filed: 0,
            });
        }

        let last_uid = match db.sync_state(&account.email, &mailbox)? {
            Some((cached, uid)) if cached == uidvalidity => uid,
            _ => {
                db.clear_mailbox(&account.email, &mailbox)?;
                0
            }
        };

        let mut items = Vec::new();
        // 规则只对收件箱的新信生效；头信息只在需要跑规则时才额外解析一次。
        let apply_rules = mailbox.eq_ignore_ascii_case("INBOX");
        let mut headers_by_uid: std::collections::HashMap<u32, MailHeaders> =
            std::collections::HashMap::new();
        let mut max_fetched = last_uid;
        // 这批新邮件里没能处理的起点：游标不越过它，下一轮重新拉取并重试。
        let mut pending_from: Option<u32> = None;
        let mut retry_from: Option<u32> = None;
        // 本批是否被 limit 截断（有积压）。
        let mut truncated = false;
        if last_uid == 0 {
            let end = exists;
            let start = end.saturating_sub(limit - 1).max(1);
            let fetched = session
                .fetch(format!("{start}:{end}"), "(UID FLAGS BODY.PEEK[HEADER])")
                .map_err(|e| format!("读取新邮件失败：{e}"))?;
            for message in fetched.iter().rev() {
                let uid = message.uid.unwrap_or(0);
                let flags = flag_names(message.flags());
                let seen = flags.iter().any(|f| f == "seen");
                let header = message.header().unwrap_or(&[]);
                items.push(summary_from(uid, flags, header, seen));
                if apply_rules {
                    headers_by_uid.insert(uid, rule_headers(header));
                }
                max_fetched = max_fetched.max(uid);
            }
        } else {
            let found = session
                .uid_search(format!("UID {}:*", last_uid.saturating_add(1)))
                .map_err(|e| format!("查询新邮件失败：{e}"))?;
            let mut fresh: Vec<u32> = found.into_iter().filter(|uid| *uid > last_uid).collect();
            fresh.sort_unstable();
            if fresh.len() > limit as usize {
                // 突发大量新邮件时按到达顺序一批批补：先处理最旧的 limit 封，记下没处理
                // 那封的起点让游标停住，下一轮接着来。若反过来只取最新的一批，被挤掉的
                // 中间那部分会永远轮不到（每轮都先把最新的一批处理掉）。
                pending_from = Some(fresh[limit as usize]);
                fresh.truncate(limit as usize);
                truncated = true;
            }
            if !fresh.is_empty() {
                let spec = fresh
                    .iter()
                    .map(u32::to_string)
                    .collect::<Vec<_>>()
                    .join(",");
                let fetched = session
                    .uid_fetch(spec, "(UID FLAGS BODY.PEEK[HEADER])")
                    .map_err(|e| format!("读取新邮件失败：{e}"))?;
                for message in fetched.iter().rev() {
                    let uid = message.uid.unwrap_or(0);
                    let flags = flag_names(message.flags());
                    let seen = flags.iter().any(|f| f == "seen");
                    let header = message.header().unwrap_or(&[]);
                    items.push(summary_from(uid, flags, header, seen));
                    if apply_rules {
                        headers_by_uid.insert(uid, rule_headers(header));
                    }
                    max_fetched = max_fetched.max(uid);
                }
            }
        }

        // 到达规则：首条命中就执行，搬走/删除的邮件不进源文件夹缓存。
        // 单封规则失败不拖垮整次同步，游标停在失败的那封之前，下一轮重试。
        // 到达规则只对收件箱生效：别的文件夹不解析头信息，这里也直接跳过，
        // 避免以后改动把规则误用到已发送/已删除等文件夹上。
        let rules = if items.is_empty() || !apply_rules {
            Vec::new()
        } else {
            db.rules(&account.email)?
        };
        let mut filed = 0u32;
        if !rules.is_empty() {
            let mut targets = RuleTargets::default();
            let mut kept = Vec::with_capacity(items.len());
            for mut item in items {
                let headers = headers_by_uid.remove(&item.uid).unwrap_or_default();
                match apply_rule(&mut session, &rules, &headers, item.uid, &mut targets, None) {
                    Ok(RuleOutcome::Kept) => kept.push(item),
                    Ok(RuleOutcome::MarkedRead) => {
                        // 本来就已读时规则什么也没改，不该算进「已处理」的提示。
                        let changed = !item.seen;
                        item.seen = true;
                        kept.push(item);
                        if changed {
                            filed += 1;
                        }
                    }
                    Ok(RuleOutcome::Removed) => {
                        // 这封可能已经被 `mail_list`（按序列号翻页）先写进缓存了：
                        // 规则搬走/删掉之后必须同步清掉本地行，否则列表里会留下
                        // 一封点开就报「邮件正文不存在或已被删除」的幽灵邮件。
                        let _ = db.remove_messages(&account.email, &mailbox, &[item.uid]);
                        filed += 1;
                    }
                    Err(_) => {
                        retry_from = Some(retry_from.map_or(item.uid, |uid: u32| uid.min(item.uid)));
                        kept.push(item);
                    }
                }
            }
            items = kept;
        }
        let added = items.len() as u32;

        // 回填旧缓存缺失的会话根（thread_id/threaded 是后加的字段）。
        // 循环取空会话根的行，直到没有新行或达到上限，避免一次同步卡太久。
        let mut attempted: std::collections::HashSet<u32> =
            items.iter().map(|item| item.uid).collect();
        for _ in 0..10 {
            let stale: Vec<u32> = db
                .stale_thread_uids(&account.email, &mailbox, 300)?
                .into_iter()
                .filter(|uid| !attempted.contains(uid))
                .collect();
            if stale.is_empty() {
                break;
            }
            attempted.extend(stale.iter().copied());
            let spec = stale
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",");
            let mut batch = Vec::new();
            match session.uid_fetch(&spec, "(UID FLAGS BODY.PEEK[HEADER])") {
                Ok(fetched) => collect_summaries(&fetched, &mut batch),
                Err(_) => {
                    // 整批失败常见于某封已被服务端删除；退化为逐封重试，
                    // 仍取不到的直接用 uid 占位，避免这一批每轮都失败。
                    for uid in &stale {
                        match session.uid_fetch(uid.to_string(), "(UID FLAGS BODY.PEEK[HEADER])") {
                            Ok(fetched) => collect_summaries(&fetched, &mut batch),
                            Err(_) => db.mark_thread_placeholder(&account.email, &mailbox, *uid)?,
                        }
                    }
                }
            }
            if batch.is_empty() {
                break;
            }
            // 立即落库，下一轮 stale 查询才能看到已补的行。
            db.upsert_summaries(&account.email, &mailbox, uidvalidity, &batch)?;
            items.extend(batch);
        }

        db.upsert_summaries(&account.email, &mailbox, uidvalidity, &items)?;
        // 会话回填只修复本地缓存，只有新邮件扫描能推进同步游标。
        // 有没处理完的新邮件（规则失败或超出本批上限）时把游标退到它前面，
        // 下一轮同步会重新拉到它并补跑规则；已搬走的邮件不在收件箱里，重拉不会重复处理。
        // 有积压时不为失败重试退游标：优先保证新邮件能继续进来，否则一条永远失败的
        // 规则会把同步卡在同一批上、后面的邮件再也拉不到。
        let retry = if truncated { None } else { retry_from };
        let max_uid = next_cursor(max_fetched, earliest_pending(pending_from, retry));
        db.set_sync_state(&account.email, &mailbox, uidvalidity, max_uid)?;
        Ok(SyncResult {
            added,
            uid_validity: uidvalidity,
            // 历史页按服务端序列号加载，本地缓存条数不能用来判断是否还有下一页。
            total: exists,
            filed,
        })
    })
    .await
    .map_err(|e| format!("同步邮件失败：{e}"))?
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleReplayResult {
    pub filed: u32,
    pub failed: u32,
}

/// 手动补跑指定规则，或自动补跑最近七天的未读邮件。
#[tauri::command]
pub async fn mail_rule_replay(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    rule_id: Option<String>,
) -> Result<RuleReplayResult, String> {
    const INBOX: &str = "INBOX";
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, None)?;
    spawn_blocking(move || {
        let _sync = db.lock_sync()?;
        let rules = db.rules(&account.email)?;
        let search = if let Some(id) = rule_id.as_deref() {
            if !rules.iter().any(|rule| rule.id == id && rule.enabled) {
                return Err("这条规则已停用或删除".into());
            }
            "ALL".to_string()
        } else {
            if !rules.iter().any(|rule| rule.enabled) {
                return Ok(RuleReplayResult::default());
            }
            let since = chrono::Local::now().date_naive() - chrono::Days::new(6);
            format!("UNSEEN SINCE {}", since.format("%d-%b-%Y"))
        };
        let mut session = pool.session(&account, &password)?;
        let selected = session
            .select(INBOX)
            .map_err(|e| format!("打开收件箱失败：{e}"))?;
        let uidvalidity = selected.uid_validity.unwrap_or(0);
        let cache_valid = db
            .sync_state(&account.email, INBOX)?
            .is_some_and(|(cached, _)| cached == uidvalidity);
        let mut uids: Vec<u32> = session
            .uid_search(search)
            .map_err(|e| format!("查询收件箱失败：{e}"))?
            .into_iter()
            .collect();
        uids.sort_unstable();
        let mut result = RuleReplayResult::default();
        let mut targets = RuleTargets::default();
        for batch in uids.chunks(100) {
            let spec = batch.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
            let fetched = session
                .uid_fetch(spec, "(UID FLAGS BODY.PEEK[HEADER])")
                .map_err(|e| format!("读取邮件失败：{e}"))?;
            for message in fetched.iter() {
                let (Some(uid), Some(raw)) = (message.uid, message.header()) else {
                    result.failed += 1;
                    continue;
                };
                let seen = message.flags().contains(&imap::types::Flag::Seen);
                if rule_id.is_none() && seen {
                    continue;
                }
                let headers = rule_headers(raw);
                match apply_rule(
                    &mut session,
                    &rules,
                    &headers,
                    uid,
                    &mut targets,
                    rule_id.as_deref(),
                ) {
                    Ok(RuleOutcome::Removed) => {
                        if cache_valid {
                            db.remove_messages(&account.email, INBOX, &[uid])?;
                        }
                        result.filed += 1;
                    }
                    Ok(RuleOutcome::MarkedRead) => {
                        if cache_valid {
                            db.mark_seen(&account.email, INBOX, uid, true)?;
                        }
                        if !seen {
                            result.filed += 1;
                        }
                    }
                    Ok(RuleOutcome::Kept) => {}
                    Err(_) => result.failed += 1,
                }
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| format!("补跑邮件规则失败：{e}"))?
}

/// 打开邮件时把服务端旗标置为已读（本地缓存同步更新）。
#[tauri::command]
pub async fn mail_mark_seen(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
) -> Result<(), String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        // 与 `mail_sync` / `mail_list` 的「取 FLAGS → 写缓存」互斥：否则同步在点开邮件
        // 之前取到的旧旗标会在这条已读写入之后落库，把未读又写回来。增量同步只拉新
        // UID，旧邮件的旗标不会回读，写错的未读会一直挂着，角标就永远清不掉。
        let _sync = db.lock_sync()?;
        apply_seen(&pool, &account, &password, &mailbox, uid, true)?;
        db.mark_seen(&account.email, &mailbox, uid, true)
    })
    .await
    .map_err(|e| format!("标记已读失败：{e}"))?
}

/// 标记已读 / 未读。
#[tauri::command]
pub async fn mail_set_seen(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
    seen: bool,
) -> Result<(), String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        // 同 `mail_mark_seen`：标记未读也要和同步写缓存串行，否则旧快照会把刚标的未读改回已读。
        let _sync = db.lock_sync()?;
        apply_seen(&pool, &account, &password, &mailbox, uid, seen)?;
        db.mark_seen(&account.email, &mailbox, uid, seen)
    })
    .await
    .map_err(|e| format!("更新已读状态失败：{e}"))?
}

fn apply_seen(
    pool: &ImapPool,
    account: &MailAccount,
    password: &str,
    mailbox: &str,
    uid: u32,
    seen: bool,
) -> Result<(), String> {
    let mut session = pool.session(account, password)?;
    session
        .select(mailbox)
        .map_err(|e| format!("打开文件夹失败：{e}"))?;
    let flags = if seen { "+FLAGS (\\Seen)" } else { "-FLAGS (\\Seen)" };
    session
        .uid_store(uid.to_string(), flags)
        .map_err(|e| format!("{}失败：{e}", if seen { "标记已读" } else { "标记未读" }))?;
    Ok(())
}

/// 整个文件夹一键已读。
///
/// 只对 `UNSEEN` 的 UID 分批 `STORE +FLAGS \\Seen`，不会把本来已读的邮件重写一遍；
/// 服务端改完再回写缓存，返回缓存里被翻成已读的行数。
#[tauri::command]
pub async fn mail_mark_all_seen(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
) -> Result<u32, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        // 同 `mail_mark_seen`：整箱已读也要和同步写缓存串行，避免旧快照把未读写回来。
        let _sync = db.lock_sync()?;
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let unseen = session
            .uid_search("UNSEEN")
            .map_err(|e| format!("查询未读邮件失败：{e}"))?;
        // `STORE` 一次塞几千个 UID 会被服务端拒绝；按批走。
        let mut uids: Vec<u32> = unseen.into_iter().collect();
        uids.sort_unstable();
        for chunk in uids.chunks(200) {
            session
                .uid_store(uid_set(chunk), "+FLAGS (\\Seen)")
                .map_err(|e| format!("批量标记已读失败：{e}"))?;
        }
        db.mark_all_seen(&account.email, &mailbox)
    })
    .await
    .map_err(|e| format!("标记全部已读失败：{e}"))?
}

/// 找「垃圾邮件」文件夹：优先特殊用途 `\Junk` / `\Spam`，再按常见名称匹配。
fn junk_mailbox(session: &mut ImapSession) -> Option<String> {
    let names = session.list(None, Some("*")).ok()?;
    for name in &names {
        let is_junk = name.attributes().iter().any(|attribute| {
            matches!(attribute, imap::types::NameAttribute::Custom(value)
                if value.eq_ignore_ascii_case("\\Junk") || value.eq_ignore_ascii_case("\\Spam"))
        });
        if is_junk {
            return Some(name.name().to_string());
        }
    }
    names
        .iter()
        .find(|name| {
            let display = decode_utf7_imap(name.name().to_string()).to_lowercase();
            matches!(
                display.as_str(),
                "junk" | "junk e-mail" | "junk email" | "spam" | "垃圾邮件"
            )
        })
        .map(|name| name.name().to_string())
}

/// 从服务端永久删除一封（规则里的「直接删除」、归档后的清场）。
fn delete_remote(session: &mut ImapSession, uid: u32) -> Result<(), String> {
    session
        .uid_store(uid.to_string(), "+FLAGS (\\Deleted)")
        .map_err(|e| format!("标记删除失败：{e}"))?;
    session
        .uid_expunge(uid.to_string())
        .or_else(|_| session.expunge())
        .map(|_| ())
        .map_err(|e| format!("清理邮件失败：{e}"))
}

/* ---------------- 到达规则 ---------------- */

/// 一次同步内解析并缓存系统文件夹名（Trash/Junk 各 LIST 一次就够）。
#[derive(Default)]
struct RuleTargets {
    trash: Option<Option<String>>,
    junk: Option<Option<String>>,
}

impl RuleTargets {
    fn trash(&mut self, session: &mut ImapSession) -> Option<String> {
        self.trash
            .get_or_insert_with(|| trash_mailbox(session))
            .clone()
    }

    fn junk(&mut self, session: &mut ImapSession) -> Option<String> {
        self.junk
            .get_or_insert_with(|| junk_mailbox(session))
            .clone()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum RuleOutcome {
    /// 没命中，留在收件箱。
    Kept,
    /// 已标记已读，邮件留在收件箱（缓存里的 seen 要跟着改）。
    MarkedRead,
    /// 已移走 / 删除，不该再进源文件夹缓存。
    Removed,
}

fn rule_headers(raw: &[u8]) -> MailHeaders {
    let Some(parsed) = mail_parser::MessageParser::default().parse(raw) else {
        return MailHeaders::default();
    };
    MailHeaders {
        from: address_text(parsed.from()),
        from_address: parsed
            .from()
            .and_then(|list| list.first())
            .and_then(|sender| sender.address())
            .unwrap_or_default()
            .to_string(),
        to: address_text(parsed.to()),
        cc: address_text(parsed.cc()),
        subject: ok_or_empty(parsed.subject()),
    }
}

/// 对一封新邮件执行首条命中的规则。失败时返回错误，调用方把邮件留在收件箱。
fn apply_rule(
    session: &mut ImapSession,
    rules: &[crate::mail_rules::MailRule],
    headers: &MailHeaders,
    uid: u32,
    targets: &mut RuleTargets,
    only_rule_id: Option<&str>,
) -> Result<RuleOutcome, String> {
    let Some(hit) = mail_rules::first_hit(rules, headers) else {
        return Ok(RuleOutcome::Kept);
    };
    if only_rule_id.is_some_and(|id| id != hit.rule.id) {
        return Ok(RuleOutcome::Kept);
    }
    // 先打 \Seen 再搬：MOVE / COPY 都会带上旗标，目标文件夹里直接就是已读。
    if hit.rule.mark_read && hit.action != RuleAction::MarkRead {
        session
            .uid_store(uid.to_string(), "+FLAGS (\\Seen)")
            .map_err(|e| format!("标记已读失败：{e}"))?;
    }
    match hit.action {
        RuleAction::Move(target) => {
            // 规则只跑收件箱，搬到收件箱等于原地打转会让 UID 白变一次。
            if target.eq_ignore_ascii_case("INBOX") {
                return Ok(RuleOutcome::Kept);
            }
            move_remote(session, uid, &target)?;
            Ok(RuleOutcome::Removed)
        }
        RuleAction::Trash => match targets.trash(session) {
            Some(trash) => {
                move_remote(session, uid, &trash)?;
                Ok(RuleOutcome::Removed)
            }
            None => Err("找不到已删除文件夹".into()),
        },
        RuleAction::Junk => {
            if let Some(junk) = targets.junk(session) {
                move_remote(session, uid, &junk)?;
                Ok(RuleOutcome::Removed)
            } else if let Some(trash) = targets.trash(session) {
                // 没有垃圾箱退到已删除，但不直接销毁（垃圾邮件可能是误判）。
                move_remote(session, uid, &trash)?;
                Ok(RuleOutcome::Removed)
            } else {
                Ok(RuleOutcome::Kept)
            }
        }
        RuleAction::Delete => {
            delete_remote(session, uid)?;
            Ok(RuleOutcome::Removed)
        }
        RuleAction::MarkRead => {
            session
                .uid_store(uid.to_string(), "+FLAGS (\\Seen)")
                .map_err(|e| format!("标记已读失败：{e}"))?;
            Ok(RuleOutcome::MarkedRead)
        }
    }
}

/// 把邮件移动到另一个文件夹。
///
/// 优先用 RFC 6851 `UID MOVE`（单条原子操作）；只有服务端明确回 `BAD`
/// （不认识 MOVE）时才退化成 COPY + `\Deleted` + `UID EXPUNGE`。
/// `NO` 或网络错误不重试，避免结果未知时复制出第二封。
#[tauri::command]
pub async fn mail_move(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
    target: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        if mailbox == target {
            return Ok(());
        }
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        move_remote(&mut session, uid, &target)?;
        db.remove_messages(&account.email, &mailbox, &[uid])
    })
    .await
    .map_err(|e| format!("移动邮件失败：{e}"))?
}

fn move_remote(session: &mut ImapSession, uid: u32, target: &str) -> Result<(), String> {
    let supports_move = session
        .capabilities()
        .map(|caps| caps.has_str("MOVE"))
        .unwrap_or(false);
    if supports_move {
        match session.uid_mv(uid.to_string(), target) {
            Ok(()) => return Ok(()),
            Err(imap::Error::Bad(_)) => {
                // 广告了 MOVE 却不认：继续走 COPY 降级。
            }
            Err(e) => return Err(format!("移动邮件失败：{e}")),
        }
    }
    copy_then_delete(session, uid, target)
}

/// 不支持 MOVE 时的降级：COPY 到目标，再只清理这一封。
///
/// 注意：COPY 成功后若清理失败，源邮件会保留、目标多一份，调用方会报错；
/// 不做自动重试，避免结果未知时再复制一次。
fn copy_then_delete(session: &mut ImapSession, uid: u32, target: &str) -> Result<(), String> {
    session
        .uid_copy(uid.to_string(), target)
        .map_err(|e| format!("复制到目标文件夹失败：{e}"))?;
    session
        .uid_store(uid.to_string(), "+FLAGS (\\Deleted)")
        .map_err(|e| format!("标记删除失败：{e}"))?;
    session
        .uid_expunge(uid.to_string())
        .or_else(|_| session.expunge())
        .map(|_| ())
        .map_err(|e| format!("清理源邮件失败：{e}"))
}

/// 批量版 `move_remote`：整个 UID 集合一次 COPY/MOVE，避免逐封往返。
fn move_remote_set(session: &mut ImapSession, set: &str, target: &str) -> Result<(), String> {
    let supports_move = session
        .capabilities()
        .map(|caps| caps.has_str("MOVE"))
        .unwrap_or(false);
    if supports_move {
        match session.uid_mv(set, target) {
            Ok(()) => return Ok(()),
            Err(imap::Error::Bad(_)) => {
                // 广告了 MOVE 却不认：继续走 COPY 降级。
            }
            Err(e) => return Err(format!("移动邮件失败：{e}")),
        }
    }
    copy_then_delete_set(session, set, target)
}

/// 批量降级：COPY 整个集合到目标，再一次性打 `\Deleted` 并 `UID EXPUNGE`。
fn copy_then_delete_set(session: &mut ImapSession, set: &str, target: &str) -> Result<(), String> {
    session
        .uid_copy(set, target)
        .map_err(|e| format!("复制到目标文件夹失败：{e}"))?;
    session
        .uid_store(set, "+FLAGS (\\Deleted)")
        .map_err(|e| format!("标记删除失败：{e}"))?;
    session
        .uid_expunge(set)
        .or_else(|_| session.expunge())
        .map(|_| ())
        .map_err(|e| format!("清理源邮件失败：{e}"))
}

/// 删除邮件：有「已删除」文件夹就移进去，否则原地打 `\Deleted` 并清理。
#[tauri::command]
pub async fn mail_delete(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
) -> Result<(), String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        match trash_mailbox(&mut session).filter(|trash| *trash != mailbox) {
            Some(trash) => move_remote(&mut session, uid, &trash)?,
            None => {
                session
                    .uid_store(uid.to_string(), "+FLAGS (\\Deleted)")
                    .map_err(|e| format!("标记删除失败：{e}"))?;
                // UID EXPUNGE 只清理这一封；不支持时退回全文件夹 EXPUNGE。
                session
                    .uid_expunge(uid.to_string())
                    .or_else(|_| session.expunge())
                    .map(|_| ())
                    .map_err(|e| format!("清理已删除邮件失败：{e}"))?;
            }
        }
        db.remove_messages(&account.email, &mailbox, &[uid])
    })
    .await
    .map_err(|e| format!("删除邮件失败：{e}"))?
}

/// 批量删除：一次连接、一批 UID 集合处理完，避免每封都 COPY/STORE/EXPUNGE。
///
/// 失败时不动本地缓存，由前端重新同步回真实状态；不重放动作，避免「结果未知」时重复复制。
#[tauri::command]
pub async fn mail_delete_many(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uids: Vec<u32>,
) -> Result<u32, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut unique: Vec<u32> = uids;
        unique.sort_unstable();
        unique.dedup();
        if unique.is_empty() {
            return Ok(0);
        }
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let set = uid_set(&unique);
        match trash_mailbox(&mut session).filter(|trash| *trash != mailbox) {
            Some(trash) => move_remote_set(&mut session, &set, &trash)?,
            None => remove_uid_set(&mut session, &set)?,
        }
        // Coremail 在原连接上可能仍返回刚 EXPUNGE 的邮件，补页需要新的服务端视图。
        session.discard();
        db.remove_messages(&account.email, &mailbox, &unique)?;
        Ok(unique.len() as u32)
    })
    .await
    .map_err(|e| format!("批量删除失败：{e}"))?
}

/// 清空「已删除」文件夹：只清这个文件夹里的邮件，不动别的文件夹。
#[tauri::command]
pub async fn mail_clear_trash(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
) -> Result<u32, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        let trash = trash_mailbox(&mut session).ok_or_else(|| "找不到「已删除」文件夹".to_string())?;
        session
            .select(&trash)
            .map_err(|e| format!("打开「已删除」失败：{e}"))?;
        let uids: Vec<u32> = session
            .uid_search("ALL")
            .map_err(|e| format!("读取「已删除」失败：{e}"))?
            .into_iter()
            .collect();
        if uids.is_empty() {
            db.clear_mailbox(&account.email, &trash)?;
            return Ok(0);
        }
        let set = uid_set(&uids);
        session
            .uid_store(&set, "+FLAGS (\\Deleted)")
            .map_err(|e| format!("标记删除失败：{e}"))?;
        session
            .uid_expunge(&set)
            .or_else(|_| session.expunge())
            .map_err(|e| format!("清空「已删除」失败：{e}"))?;
        db.remove_messages(&account.email, &trash, &uids)?;
        Ok(uids.len() as u32)
    })
    .await
    .map_err(|e| format!("清空「已删除」失败：{e}"))?
}

/// IMAP 复制会保留原始收件时间，按首次在垃圾箱见到该 UID 的时间计龄。
fn purge_expired_trash(
    session: &mut ImapSession,
    db: &MailDb,
    account_id: &str,
    days: u32,
) -> Result<bool, String> {
    let Some(trash) = trash_mailbox(session) else {
        return Ok(false);
    };
    let selected = session.select(&trash).map_err(|e| e.to_string())?;
    let Some(uid_validity) = selected.uid_validity else {
        return Ok(false);
    };
    let uids = session.uid_search("ALL").map_err(|e| e.to_string())?;
    let now = chrono::Utc::now().timestamp();
    let expired = db.expired_trash_uids(
        account_id,
        &trash,
        uid_validity,
        &uids,
        now,
        now - i64::from(days) * 86_400,
    )?;
    if expired.is_empty() {
        return Ok(false);
    }
    if !session
        .capabilities()
        .map_err(|e| e.to_string())?
        .has_str("UIDPLUS")
    {
        return Err("服务器不支持按 UID 清理过期邮件".into());
    }
    for batch in expired.chunks(200) {
        let set = uid_set(batch);
        session
            .uid_store(&set, "+FLAGS (\\Deleted)")
            .map_err(|e| e.to_string())?;
        session.uid_expunge(&set).map_err(|e| e.to_string())?;
        db.remove_messages(account_id, &trash, batch)?;
    }
    Ok(true)
}

/// 原地删除一批：打 `\Deleted` 后只清理这批 UID，不整文件夹 `EXPUNGE`。
fn remove_uid_set(session: &mut ImapSession, set: &str) -> Result<(), String> {
    session
        .uid_store(set, "+FLAGS (\\Deleted)")
        .map_err(|e| format!("标记删除失败：{e}"))?;
    session
        .uid_expunge(set)
        .or_else(|_| session.expunge())
        .map(|_| ())
        .map_err(|e| format!("清理已删除邮件失败：{e}"))
}

/// `UID STORE` / `UID EXPUNGE` 用的逗号分隔集合。
fn uid_set(uids: &[u32]) -> String {
    uids.iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

/// 找「已删除」文件夹：优先特殊用途 `\Trash`，再按常见名称匹配。
fn trash_mailbox(session: &mut ImapSession) -> Option<String> {
    let names = session.list(None, Some("*")).ok()?;
    for name in &names {
        let is_trash = name.attributes().iter().any(|attribute| {
            matches!(attribute, imap::types::NameAttribute::Custom(value)
                if value.eq_ignore_ascii_case("\\Trash"))
        });
        if is_trash {
            return Some(name.name().to_string());
        }
    }
    names
        .iter()
        .find(|name| {
            let display = decode_utf7_imap(name.name().to_string()).to_lowercase();
            matches!(
                display.as_str(),
                "trash" | "deleted messages" | "deleted items" | "已删除" | "已删除邮件" | "垃圾箱"
            )
        })
        .map(|name| name.name().to_string())
}

#[tauri::command]
pub async fn mail_body(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    calendar_db: State<'_, CalendarDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
) -> Result<MailBody, String> {
    let db = db.inner().clone();
    let calendar_db = calendar_db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        // 正文已经缓存过就直接返回：查看邮件（尤其是带大附件的）不该每次都重下整封。
        if let Some(mut cached) = db.body(&account.email, &mailbox, uid).ok().flatten() {
            // 旧缓存里的会议邀请提示没有 href（升级前写入的），按 UID 从日程库补上，
            // 否则邮件详情里的「查看日程」不会出现。
            if let Some(note) = cached.calendar.as_mut() {
                if note.href.is_empty() && !note.uid.is_empty() {
                    if let Some(event) = calendar_db.event_by_uid(&account.email, &note.uid)? {
                        note.href = event.href;
                        note.collection = event.collection;
                        note.start_at = event.start_at;
                        let _ = db.save_body(&account.email, &mailbox, &cached);
                    }
                }
            }
            return Ok(cached);
        }
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        // 大附件邮件只取正文分片与内嵌图片，附件本体等用户点保存时再单独下载。
        if let Some(partial) = fetch_body_without_attachments(&mut session, uid) {
            let mut body = partial.body;
            body.calendar = ingest_calendar(&calendar_db, &account.email, partial.calendar);
            db.save_body(&account.email, &mailbox, &body)?;
            return Ok(body);
        }
        let messages = session
            .uid_fetch(uid.to_string(), "(BODY.PEEK[])")
            .map_err(|e| format!("读取邮件失败：{e}"))?;
        let raw = match messages.iter().find_map(|message| message.body()) {
            Some(raw) => raw,
            None => {
                // 服务端已经取不到这封（别的客户端删了、或规则搬走后留下的缓存行）：
                // 先确认它真的不在，避免偶发的空响应把还能打开的邮件从列表里删掉。
                let gone = session
                    .uid_search(format!("UID {uid}"))
                    .map(|set| !set.contains(&uid))
                    .unwrap_or(false);
                if gone {
                    let _ = db.remove_messages(&account.email, &mailbox, &[uid]);
                    return Err(
                        "这封邮件已不在服务器上（可能已被移动或删除），已从本地列表移除".into(),
                    );
                }
                return Err("邮件正文不存在或已被删除".into());
            }
        };
        let parsed = parse_mail_body(raw)?;
        let mut body = body_from_parsed(uid, &parsed);
        body.calendar = ingest_calendar(&calendar_db, &account.email, calendar_invite(&parsed));
        db.save_body(&account.email, &mailbox, &body)?;
        Ok(body)
    })
    .await
    .map_err(|e| format!("读取邮件失败：{e}"))?
}

/// 大附件邮件的正文分片读取：只取头部、正文与内嵌图片，不下载附件本体。
///
/// 返回 `None` 表示这封邮件不适合分片读取（没有大附件、服务器不回
/// `BODYSTRUCTURE`、或取不到正文），由调用方回落到整封下载。
struct PartialBody {
    body: MailBody,
    /// 邮件里附带的 iCalendar 原文，交给调用方做 iMIP 处理。
    calendar: Option<String>,
}

fn fetch_body_without_attachments(
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    uid: u32,
) -> Option<PartialBody> {
    const LARGE_ATTACHMENT_BYTES: u32 = 1024 * 1024;

    let metadata = session
        .uid_fetch(uid.to_string(), "(BODYSTRUCTURE BODY.PEEK[HEADER])")
        .ok()?;
    let structure = metadata
        .iter()
        .find_map(|message| message.bodystructure())?;
    if !matches!(structure, BodyStructure::Multipart { .. }) {
        return None;
    }
    let parts = body_parts(structure);
    let is_body_text = |part: &BodyPart| {
        part.name.is_none()
            && !part.attachment
            && (part.mime.eq_ignore_ascii_case("text/plain")
                || part.mime.eq_ignore_ascii_case("text/html"))
    };
    // 没有大附件时整封下载更快，也能一次拿到全部内容。
    if !parts
        .iter()
        .filter(|part| !is_body_text(part))
        .any(|part| part.octets >= LARGE_ATTACHMENT_BYTES)
    {
        return None;
    }

    let header = metadata.iter().find_map(|message| message.header())?;
    let parsed = parse_mail_body(header).ok()?;
    let mut body = body_from_parsed(uid, &parsed);
    body.text = None;
    body.html = None;
    body.attachments.clear();
    body.calendar = None;

    for mime in ["text/plain", "text/html"] {
        let Some(part) = parts
            .iter()
            .find(|part| is_body_text(part) && part.mime.eq_ignore_ascii_case(mime))
        else {
            continue;
        };
        let raw = fetch_mime_part(session, uid, part)?;
        let parsed = parse_mail_body(&raw).ok()?;
        if mime == "text/plain" {
            body.text = parsed.body_text(0).map(|text| text.into_owned());
        } else {
            body.html = parsed.body_html(0).map(|html| wrapped_html(&html));
        }
    }
    if body.text.is_none() && body.html.is_none() {
        return None;
    }

    // 内嵌图片照常展开；引用到的图片分片不再出现在附件栏里。
    let rendered = match body.html.take() {
        Some(html) => {
            let (html, rendered) = embed_inline_images(session, uid, &html, &parts);
            body.html = Some(html);
            rendered
        }
        None => HashSet::new(),
    };

    let calendar = parts
        .iter()
        .find(|part| part.mime.eq_ignore_ascii_case("text/calendar"))
        .and_then(|part| fetch_part_decoded(session, uid, part))
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        .or_else(|| {
            body.text
                .as_deref()
                .filter(|text| text.trim_start().starts_with("BEGIN:VCALENDAR"))
                .map(str::to_string)
        });

    let mut attachments = Vec::new();
    for (part_index, part) in parts.iter().enumerate() {
        if is_body_text(part) || rendered.contains(&part_index) {
            continue;
        }
        attachments.push(MailAttachment {
            index: attachments.len(),
            name: part.name.clone().unwrap_or_else(|| "附件".to_string()),
            mime: part.mime.clone(),
            size: decoded_octets(part),
            inline: !part.attachment,
        });
    }
    body.attachments = attachments;

    Some(PartialBody { body, calendar })
}

/// 取分片的 MIME 头 + 内容；带上 MIME 头 `mail_parser` 才能正确解 charset/编码。
fn fetch_mime_part(
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    uid: u32,
    part: &BodyPart,
) -> Option<Vec<u8>> {
    let path = section_path(&part.section)?;
    let result = session
        .uid_fetch(
            uid.to_string(),
            format!("(BODY.PEEK[{0}.MIME] BODY.PEEK[{0}])", part.section),
        )
        .ok()?;
    let mime_path = SectionPath::Part(path.clone(), Some(MessageSection::Mime));
    let body_path = SectionPath::Part(path, None);
    let mime_header = result
        .iter()
        .find_map(|message| message.section(&mime_path))?;
    let content = result
        .iter()
        .find_map(|message| message.section(&body_path))?;
    Some([mime_header, content].concat())
}

/// 只取一个分片并按 `Content-Transfer-Encoding` 解码。
fn fetch_part_decoded(
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    uid: u32,
    part: &BodyPart,
) -> Option<Vec<u8>> {
    let path = section_path(&part.section)?;
    let fetched = session
        .uid_fetch(uid.to_string(), format!("(BODY.PEEK[{}])", part.section))
        .ok()?;
    let raw = fetched
        .iter()
        .find_map(|message| message.section(&SectionPath::Part(path.clone(), None)))?;
    Some(part_encoding(&part.encoding).decode(raw).into_owned())
}

fn section_path(section: &str) -> Option<Vec<u32>> {
    section
        .split('.')
        .map(|segment| segment.parse::<u32>().ok())
        .collect()
}

/// 把正文 HTML 里引用的内嵌图片分片取回来，转成 `data:` URL。
///
/// 返回实际内嵌的分片下标（`body_parts` 里的位置），这些分片不再算附件。
fn embed_inline_images(
    session: &mut imap::Session<impl std::io::Read + std::io::Write>,
    uid: u32,
    html: &str,
    parts: &[BodyPart],
) -> (String, HashSet<usize>) {
    let mut ids: HashMap<String, (usize, &'static str)> = HashMap::new();
    let mut locations: HashMap<String, (usize, &'static str)> = HashMap::new();
    for (index, part) in parts.iter().enumerate() {
        let Some(mime) = inline_image_mime(&part.mime) else {
            continue;
        };
        if let Some(id) = part.content_id.as_deref() {
            ids.entry(normalize_message_id(id)).or_insert((index, mime));
        }
        if let Some(location) = part.location.as_deref() {
            locations
                .entry(location.trim().to_string())
                .or_insert((index, mime));
        }
    }

    let mut rendered = HashSet::new();
    if ids.is_empty() && locations.is_empty() {
        return (html.to_string(), rendered);
    }
    let document = Document::from(html);
    // 同一张图片可被多次引用，限制展开后的大小，避免重复引用撑爆 WebView。
    let mut remaining = MAX_EMBEDDED_IMAGE_BYTES;
    let mut fetched: HashMap<usize, Vec<u8>> = HashMap::new();
    for image in document.select("img[src]").nodes() {
        let Some(src) = image.attr("src") else { continue };
        let src = src.trim();
        let resource = match src.split_once(':') {
            Some((scheme, id)) if scheme.eq_ignore_ascii_case("cid") => {
                let id = percent_decode_str(id).decode_utf8_lossy();
                ids.get(&normalize_message_id(&id))
            }
            _ => locations.get(src),
        };
        let Some(&(index, mime)) = resource else { continue };
        // 先用 BODYSTRUCTURE 的长度挡掉超大图片，避免白下载一份用不上的数据。
        if parts[index].octets as usize + mime.len() + 13 > remaining {
            continue;
        }
        if !fetched.contains_key(&index) {
            let Some(bytes) = fetch_part_decoded(session, uid, &parts[index]) else {
                continue;
            };
            fetched.insert(index, bytes);
        }
        let bytes = &fetched[&index];
        let size = bytes.len().div_ceil(3) * 4 + mime.len() + 13;
        if size > remaining {
            continue;
        }
        remaining -= size;
        let data = STANDARD.encode(bytes);
        image.set_attr("src", &format!("data:{mime};base64,{data}"));
        image.remove_attr("srcset");
        rendered.insert(index);
    }
    let html = if rendered.is_empty() {
        html.to_string()
    } else {
        document.html().to_string()
    };
    (html, rendered)
}

/// 内嵌图片只认常见位图格式，其余继续按附件处理。
fn inline_image_mime(mime: &str) -> Option<&'static str> {
    match mime.to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/gif" => Some("image/gif"),
        "image/webp" => Some("image/webp"),
        "image/bmp" => Some("image/bmp"),
        "image/avif" => Some("image/avif"),
        _ => None,
    }
}

/// 传输编码后的长度 → 解码后的大致长度（base64 约是 3/4）。
fn decoded_octets(part: &BodyPart) -> u64 {
    let octets = u64::from(part.octets);
    if part.encoding.eq_ignore_ascii_case("base64") {
        octets.saturating_mul(3) / 4
    } else {
        octets
    }
}

fn parse_mail_body(raw: &[u8]) -> Result<mail_parser::Message<'_>, String> {
    mail_parser::MessageParser::default()
        .parse(raw)
        .ok_or_else(|| "邮件解析失败".to_string())
}

/// 把解析好的 MIME 消息转成前端要的正文结构（不含日历副作用，归档也能直接复用）。
fn body_from_parsed(uid: u32, parsed: &mail_parser::Message) -> MailBody {
    let to = parsed
        .to()
        .map(|list| {
            list.mailboxes()
                .filter_map(|mailbox| mailbox.address().map(str::to_string))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let cc = parsed
        .cc()
        .map(|list| {
            list.mailboxes()
                .filter_map(|mailbox| mailbox.address().map(str::to_string))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let (html, rendered) = match parsed.body_html(0) {
        Some(html) => {
            let (html, rendered) = embed_mail_images(&wrapped_html(&html), parsed);
            (Some(html), rendered)
        }
        None => (None, HashSet::new()),
    };
    MailBody {
        uid,
        subject: ok_or_empty(parsed.subject()),
        from: address_text(parsed.from()),
        from_name: first_name(parsed.from()),
        to,
        cc,
        date: parsed.date().map(|d| format_date(&d)),
        text: parsed.body_text(0).map(|s| s.to_string()),
        html,
        attachments: attachments_of(parsed, &rendered),
        message_id: parsed.message_id().map(str::to_string),
        references: parsed
            .references()
            .map(|list| list.iter().map(str::to_string).collect())
            .unwrap_or_default(),
        calendar: None,
    }
}

/// 仅内嵌正文实际引用的 MIME 图片，未引用的图片继续作为附件。
fn embed_mail_images(html: &str, parsed: &mail_parser::Message) -> (String, HashSet<PartId>) {
    let mut ids = HashMap::new();
    let mut locations = HashMap::new();
    for part in parsed.parts() {
        let Some(content_type) = part.content_type() else { continue };
        if !content_type.ctype().eq_ignore_ascii_case("image") {
            continue;
        }
        let subtype = content_type.subtype().unwrap_or_default().to_ascii_lowercase();
        let mime = match subtype.as_str() {
            "jpeg" | "jpg" => "image/jpeg",
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "avif" => "image/avif",
            _ => continue,
        };
        if let Some(id) = part.content_id() {
            ids.entry(normalize_message_id(id)).or_insert((part.id(), mime));
        }
        if let Some(location) = part.content_location() {
            locations.entry(location.trim()).or_insert((part.id(), mime));
        }
    }

    let mut rendered = HashSet::new();
    if ids.is_empty() && locations.is_empty() {
        return (html.to_string(), rendered);
    }
    let document = Document::from(html);
    // 同一张图片可被多次引用，限制展开后的大小，避免重复引用撑爆 WebView。
    let mut remaining = MAX_EMBEDDED_IMAGE_BYTES;
    for image in document.select("img[src]").nodes() {
        let Some(src) = image.attr("src") else { continue };
        let src = src.trim();
        let resource = match src.split_once(':') {
            Some((scheme, id)) if scheme.eq_ignore_ascii_case("cid") => {
                let id = percent_decode_str(id).decode_utf8_lossy();
                ids.get(&normalize_message_id(&id))
            }
            _ => locations.get(src),
        };
        let Some(&(id, mime)) = resource else { continue };
        let Some(part) = parsed.part(id) else { continue };
        let size = part.decoded_len().div_ceil(3) * 4 + mime.len() + 13;
        if size > remaining {
            continue;
        }
        let bytes = part.decoded();
        if bytes.is_empty() {
            continue;
        }
        remaining -= size;
        let data = STANDARD.encode(bytes);
        image.set_attr("src", &format!("data:{mime};base64,{data}"));
        image.remove_attr("srcset");
        rendered.insert(id);
    }
    let html = if rendered.is_empty() {
        html.to_string()
    } else {
        document.html().to_string()
    };
    (html, rendered)
}

/// 从缓存正文里取附件元数据（名称/类型），用来和 `BODYSTRUCTURE` 对分片。
fn cached_attachment(
    db: &MailDb,
    email: &str,
    mailbox: &str,
    uid: u32,
    index: usize,
) -> Option<MailAttachment> {
    db.body(email, mailbox, uid)
        .ok()
        .flatten()
        .and_then(|body| body.attachments.into_iter().find(|item| item.index == index))
}

/// 取在线邮件里的一个附件，保存 / 预览 / 打开共用。
///
/// 优先按 `BODYSTRUCTURE` 定位分片，只下载这一个附件（`BODY.PEEK[<分片>]`），
/// 这样整封很大时也能取附件；定位或下载失败再回落到整封下载。
fn load_online_attachment(
    session: &mut ImapSession,
    db: &MailDb,
    email: &str,
    mailbox: &str,
    uid: u32,
    index: usize,
) -> Result<Vec<u8>, String> {
    if let Some(attachment) = cached_attachment(db, email, mailbox, uid, index) {
        if let Some(bytes) = fetch_attachment_part(session, uid, &attachment) {
            return Ok(bytes);
        }
    }

    let messages = session
        .uid_fetch(uid.to_string(), "(BODY.PEEK[])")
        .map_err(|e| format!("读取邮件失败：{e}"))?;
    let raw = match messages.iter().find_map(|message| message.body()) {
        Some(raw) => raw,
        None => {
            let _ = db.remove_messages(email, mailbox, &[uid]);
            return Err("这封邮件已不在服务器上（可能已被移动或删除），已从本地列表移除".into());
        }
    };
    if raw.len() > MAX_ATTACHMENT_MESSAGE_BYTES {
        return Err(format!(
            "邮件过大（{:.1} MB），暂不支持读取其中的附件",
            raw.len() as f64 / 1024.0 / 1024.0
        ));
    }
    let parsed =
        mail_parser::MessageParser::default().parse(raw).ok_or_else(|| "邮件解析失败".to_string())?;
    let part = parsed
        .attachments()
        .nth(index)
        .ok_or_else(|| "附件不存在或已被删除".to_string())?;
    Ok(part.decoded().into_owned())
}

/// 预览用的 base64：超大图片直接拒绝，避免几十 MB 的 data URL 卡死 WebView。
fn preview_payload(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_PREVIEW_IMAGE_BYTES {
        return Err(format!(
            "附件过大（{:.1} MB），请保存后用系统程序查看",
            bytes.len() as f64 / 1024.0 / 1024.0
        ));
    }
    Ok(STANDARD.encode(bytes))
}

/// 转发邮件时带的附件声明：索引与 `MailBody.attachments[].index` 一致。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardAttachmentSpec {
    pub index: usize,
    pub name: String,
}

/// 转发附件落盘目录：`{app_data_dir}/mail-forward/{key}`。
///
/// 放在数据目录而不是缓存目录：草稿会记住这些本地路径，系统清理缓存后仍要能发出。
fn forward_attachment_dir(
    app: &tauri::AppHandle,
    key: &str,
) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位数据目录：{e}"))?
        .join("mail-forward")
        .join(key);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建转发附件目录失败：{e}"))?;
    Ok(dir)
}

/// 稳定的短哈希：把账号/文件夹编码进目录名，避免不同邮件互相覆盖。
fn stable_key(value: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// 为转发附件分配本地落盘路径；同一封原邮件重复转发复用同一目录和文件名。
fn forward_attachment_paths(
    app: &tauri::AppHandle,
    key: &str,
    files: &[ForwardAttachmentSpec],
) -> Result<Vec<std::path::PathBuf>, String> {
    let dir = forward_attachment_dir(app, key)?;
    let mut used = HashSet::new();
    let mut paths = Vec::with_capacity(files.len());
    for file in files {
        let base = attachment_file_name(&file.name);
        let (stem, ext) = match base.rsplit_once('.') {
            Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, Some(ext)),
            _ => (base, None),
        };
        let mut attempt = 1;
        let name = loop {
            let candidate = if attempt == 1 {
                base.to_string()
            } else {
                match ext {
                    Some(ext) => format!("{stem} ({attempt}).{ext}"),
                    None => format!("{base} ({attempt})"),
                }
            };
            if used.insert(candidate.to_lowercase()) {
                break candidate;
            }
            attempt += 1;
        };
        paths.push(dir.join(name));
    }
    Ok(paths)
}

/// 转发前把在线邮件的附件物化到本地，返回可直接放进写信窗口的附件路径。
#[tauri::command]
pub async fn mail_attachment_export(
    app: tauri::AppHandle,
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
    files: Vec<ForwardAttachmentSpec>,
) -> Result<Vec<String>, String> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let key = format!(
        "{}-{}-{uid}",
        stable_key(&account.email.to_lowercase()),
        stable_key(&mailbox)
    );
    let paths = forward_attachment_paths(&app, &key, &files)?;
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        for (file, path) in files.iter().zip(&paths) {
            let bytes = load_online_attachment(
                &mut session,
                &db,
                &account.email,
                &mailbox,
                uid,
                file.index,
            )?;
            write_attachment(&path.to_string_lossy(), &bytes)?;
        }
        Ok(paths
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect::<Vec<String>>())
    })
    .await
    .map_err(|e| format!("读取转发附件失败：{e}"))?
}

/// 保存附件到指定路径。索引与 `MailBody.attachments[].index` 一致。
#[tauri::command]
pub async fn mail_attachment_save(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
    index: usize,
    path: String,
) -> Result<u64, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let bytes = load_online_attachment(&mut session, &db, &account.email, &mailbox, uid, index)?;
        write_attachment(&path, &bytes)
    })
    .await
    .map_err(|e| format!("保存附件失败：{e}"))?
}

/// 图片附件预览：返回 base64 内容，前端拼成 `data:` URL 交给预览窗口。
///
/// 预览窗口是独立 WebView，主窗口的 blob URL 跨窗口无效，只能走 data URL
/// （与头像预览同一套做法）。
#[tauri::command]
pub async fn mail_attachment_preview(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
    index: usize,
) -> Result<String, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let bytes = load_online_attachment(&mut session, &db, &account.email, &mailbox, uid, index)?;
        preview_payload(&bytes)
    })
    .await
    .map_err(|e| format!("读取附件失败：{e}"))?
}

/// 用系统默认程序打开附件：先落到缓存目录，返回落盘路径。
///
/// 同一附件重复打开只覆盖同一个文件，不会在缓存目录里堆一堆副本。
#[tauri::command]
pub async fn mail_attachment_open(
    app: tauri::AppHandle,
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uid: u32,
    index: usize,
    name: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    let target = attachment_cache_path(&app, &format!("{uid}-{index}"), &name)?;
    spawn_blocking(move || {
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let bytes = load_online_attachment(&mut session, &db, &account.email, &mailbox, uid, index)?;
        write_attachment(&target.to_string_lossy(), &bytes)?;
        open_in_system(&app, &target)?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("打开附件失败：{e}"))?
}

/* ---------------- 本地归档 ---------------- */

/// 归档到本地：整封原文先落 `mail.db`，再从服务端永久删除。
///
/// 顺序不能倒：先删服务端再写本地，一旦写失败邮件就彻底没了。
/// 删除失败时归档行保留（`(account_id, mailbox, uid)` 唯一），重试只是补删，
/// 不会多出第二份。
#[tauri::command]
pub async fn mail_archive(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    mailbox: String,
    uids: Vec<u32>,
) -> Result<u32, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        if uids.is_empty() {
            return Ok(0);
        }
        let mut session = pool.session(&account, &password)?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开文件夹失败：{e}"))?;
        let mut done = 0u32;
        for uid in uids {
            let fetched = session
                .uid_fetch(uid.to_string(), "(UID FLAGS BODY.PEEK[])")
                .map_err(|e| format!("读取第 {uid} 封邮件失败：{e}"))?;
            let Some(message) = fetched.iter().next() else {
                // 服务端已经没有了：没东西可归档，跳过而不是报错。
                let _ = db.remove_messages(&account.email, &mailbox, &[uid]);
                continue;
            };
            let Some(raw) = message.body() else {
                // 同上，缓存里可能还留着这一封，顺手清掉。
                let _ = db.remove_messages(&account.email, &mailbox, &[uid]);
                continue;
            };
            if raw.len() > MAX_ATTACHMENT_MESSAGE_BYTES {
                return Err(format!(
                    "第 {uid} 封邮件过大（{:.1} MB），已归档 {done} 封后停止",
                    raw.len() as f64 / 1024.0 / 1024.0
                ));
            }
            let flags = flag_names(message.flags());
            let seen = flags.iter().any(|flag| flag == "seen");
            let summary = summary_from(uid, flags.clone(), raw, seen);
            db.archive_add(
                &account.email,
                &ArchiveEntry {
                    mailbox: mailbox.clone(),
                    uid,
                    subject: summary.subject,
                    from: summary.from,
                    from_name: summary.from_name,
                    date: summary.date,
                    flags,
                    seen,
                    thread_id: summary.thread_id,
                    threaded: summary.threaded,
                    thread_index: summary.thread_index,
                    raw: raw.to_vec(),
                },
            )
            .map_err(|e| format!("已归档 {done} 封后失败：{e}"))?;
            delete_remote(&mut session, uid)?;
            db.remove_messages(&account.email, &mailbox, &[uid])?;
            done += 1;
        }
        Ok(done)
    })
    .await
    .map_err(|e| format!("归档邮件失败：{e}"))?
}

/// 读本地归档邮件的正文；完全不连服务端。
#[tauri::command]
pub async fn mail_archive_body(
    db: State<'_, MailDb>,
    account_id: String,
    id: u32,
) -> Result<MailBody, String> {
    let db = db.inner().clone();
    spawn_blocking(move || {
        let raw = db
            .archive_raw(&account_id, id)?
            .ok_or_else(|| "归档邮件不存在或已被删除".to_string())?;
        let parsed = mail_parser::MessageParser::default()
            .parse(raw.as_slice())
            .ok_or_else(|| "归档邮件解析失败".to_string())?;
        Ok(body_from_parsed(id, &parsed))
    })
    .await
    .map_err(|e| format!("读取归档邮件失败：{e}"))?
}

/// 归档邮件里的附件字节；保存 / 预览 / 打开共用（原文在 `mail.db`，不走 IMAP）。
fn archive_attachment_bytes(
    db: &MailDb,
    account_id: &str,
    id: u32,
    index: usize,
) -> Result<Vec<u8>, String> {
    let raw = db
        .archive_raw(account_id, id)?
        .ok_or_else(|| "归档邮件不存在或已被删除".to_string())?;
    let parsed = mail_parser::MessageParser::default()
        .parse(raw.as_slice())
        .ok_or_else(|| "归档邮件解析失败".to_string())?;
    let part = parsed
        .attachments()
        .nth(index)
        .ok_or_else(|| "附件不存在或已被删除".to_string())?;
    Ok(part.decoded().into_owned())
}

/// 保存归档邮件里的附件；索引与 `MailBody.attachments[].index` 一致。
#[tauri::command]
pub async fn mail_archive_attachment(
    db: State<'_, MailDb>,
    account_id: String,
    id: u32,
    index: usize,
    path: String,
) -> Result<u64, String> {
    let db = db.inner().clone();
    spawn_blocking(move || {
        let bytes = archive_attachment_bytes(&db, &account_id, id, index)?;
        write_attachment(&path, &bytes)
    })
    .await
    .map_err(|e| format!("保存归档附件失败：{e}"))?
}

/// 转发前把本地归档邮件里的附件物化到本地，返回可直接放进写信窗口的附件路径。
#[tauri::command]
pub async fn mail_archive_attachment_export(
    app: tauri::AppHandle,
    db: State<'_, MailDb>,
    account_id: String,
    id: u32,
    files: Vec<ForwardAttachmentSpec>,
) -> Result<Vec<String>, String> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let key = format!("archive-{}-{id}", stable_key(&account_id.to_lowercase()));
    let paths = forward_attachment_paths(&app, &key, &files)?;
    let db = db.inner().clone();
    spawn_blocking(move || {
        let raw = db
            .archive_raw(&account_id, id)?
            .ok_or_else(|| "归档邮件不存在或已被删除".to_string())?;
        let parsed = mail_parser::MessageParser::default()
            .parse(raw.as_slice())
            .ok_or_else(|| "归档邮件解析失败".to_string())?;
        for (file, path) in files.iter().zip(&paths) {
            let part = parsed
                .attachments()
                .nth(file.index)
                .ok_or_else(|| format!("附件不存在或已被删除：{}", file.name))?;
            write_attachment(&path.to_string_lossy(), part.decoded().as_ref())?;
        }
        Ok(paths
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect::<Vec<String>>())
    })
    .await
    .map_err(|e| format!("读取归档转发附件失败：{e}"))?
}

/// 归档附件的图片预览：返回 base64 内容，前端拼成 `data:` URL。
#[tauri::command]
pub async fn mail_archive_attachment_preview(
    db: State<'_, MailDb>,
    account_id: String,
    id: u32,
    index: usize,
) -> Result<String, String> {
    let db = db.inner().clone();
    spawn_blocking(move || {
        let bytes = archive_attachment_bytes(&db, &account_id, id, index)?;
        preview_payload(&bytes)
    })
    .await
    .map_err(|e| format!("读取归档附件失败：{e}"))?
}

/// 用系统默认程序打开归档邮件里的附件：先落到缓存目录，返回落盘路径。
#[tauri::command]
pub async fn mail_archive_attachment_open(
    app: tauri::AppHandle,
    db: State<'_, MailDb>,
    account_id: String,
    id: u32,
    index: usize,
    name: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    let target = attachment_cache_path(&app, &format!("archive-{id}-{index}"), &name)?;
    spawn_blocking(move || {
        let bytes = archive_attachment_bytes(&db, &account_id, id, index)?;
        write_attachment(&target.to_string_lossy(), &bytes)?;
        open_in_system(&app, &target)?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("打开归档附件失败：{e}"))?
}

fn write_attachment(path: &str, bytes: &[u8]) -> Result<u64, String> {
    let target = std::path::PathBuf::from(path);
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    std::fs::write(&target, bytes).map_err(|e| format!("写入附件失败：{e}"))?;
    Ok(bytes.len() as u64)
}

/// 预览 / 打开的临时落盘位置：`{app_cache_dir}/mail-preview/{key}-{文件名}`。
fn attachment_cache_path(
    app: &tauri::AppHandle,
    key: &str,
    name: &str,
) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("无法定位缓存目录：{e}"))?
        .join("mail-preview");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建缓存目录失败：{e}"))?;
    Ok(dir.join(format!("{key}-{}", attachment_file_name(name))))
}

/// 附件名只保留文件名部分：名字里带路径分隔符时不能写到缓存目录之外。
fn attachment_file_name(name: &str) -> &str {
    std::path::Path::new(name)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("附件")
}

/// 交给系统默认程序（macOS 上是 `open`，Windows 是默认关联程序）。
fn open_in_system(app: &tauri::AppHandle, path: &std::path::Path) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|_| "无法用系统程序打开该附件".to_string())
}

/// `BODYSTRUCTURE` 里的一个可下载叶子分片。
struct BodyPart {
    /// IMAP 分片编号，如 `2`、`1.3`。
    section: String,
    /// 声明了文件名才算附件候选（内嵌图片通常只有 Content-ID）。
    name: Option<String>,
    attachment: bool,
    mime: String,
    /// 传输编码后的字节数（base64 约是解码后的 4/3）。
    octets: u32,
    encoding: String,
    /// `Content-ID`，内嵌图片按 `cid:` 引用时靠它对上。
    content_id: Option<String>,
    /// `Content-Location`，少数内嵌图片直接按该路径引用。
    location: Option<String>,
}

/// 只下载目标附件那一个分片。
///
/// 任何一步不符合预期（服务器不回 `BODYSTRUCTURE`、分片对不上、取不到字节）
/// 都返回 `None`，由调用方回落到整封下载——宁可多下一次，也不要存错文件。
fn fetch_attachment_part(
    session: &mut ImapSession,
    uid: u32,
    target: &MailAttachment,
) -> Option<Vec<u8>> {
    let messages = session
        .uid_fetch(uid.to_string(), "(BODYSTRUCTURE)")
        .ok()?;
    let structure = messages.iter().find_map(|message| message.bodystructure())?;
    let parts = body_parts(structure);
    let part = match_part(&parts, target)?;
    fetch_part_decoded(session, uid, part)
}

/// 从名称对分片；同名多个时用「编码后长度」挑最接近的，仍不确定就放弃。
fn match_part<'a>(parts: &'a [BodyPart], target: &MailAttachment) -> Option<&'a BodyPart> {
    let wanted = target.name.trim();
    let mut hits: Vec<&BodyPart> = parts
        .iter()
        .filter(|part| {
            part.name
                .as_deref()
                .is_some_and(|name| name.trim().eq_ignore_ascii_case(wanted))
        })
        .collect();
    if hits.len() == 1 {
        return hits.pop();
    }
    if hits.is_empty() {
        // 没有文件名时按类型退一步找；只有唯一一个才敢用。
        let by_mime: Vec<&BodyPart> = parts
            .iter()
            .filter(|part| part.mime.eq_ignore_ascii_case(&target.mime))
            .collect();
        return (by_mime.len() == 1).then(|| by_mime[0]);
    }
    hits.sort_by_key(|part| {
        part.octets
            .abs_diff(encoded_len_guess(target.size, &part.encoding))
    });
    hits.first().copied()
}

/// 解码后的长度 → 传输编码后的大致长度，只用来在多个同名分片间排序。
fn encoded_len_guess(decoded: u64, encoding: &str) -> u32 {
    let guess = if encoding.eq_ignore_ascii_case("base64") {
        decoded.saturating_mul(4) / 3
    } else {
        decoded
    };
    guess.min(u32::MAX as u64) as u32
}

fn part_encoding(name: &str) -> mail_parser::Encoding {
    if name.eq_ignore_ascii_case("base64") {
        mail_parser::Encoding::Base64
    } else if name.eq_ignore_ascii_case("quoted-printable") {
        mail_parser::Encoding::QuotedPrintable
    } else {
        mail_parser::Encoding::None
    }
}

/// 把 `BODYSTRUCTURE` 摊平成按 MIME 文档顺序排列的叶子分片。
fn body_parts(root: &BodyStructure<'_>) -> Vec<BodyPart> {
    fn walk(structure: &BodyStructure<'_>, prefix: &[u32], out: &mut Vec<BodyPart>) {
        match structure {
            BodyStructure::Multipart { bodies, .. } => {
                for (index, child) in bodies.iter().enumerate() {
                    let mut path = prefix.to_vec();
                    path.push(index as u32 + 1);
                    walk(child, &path, out);
                }
            }
            BodyStructure::Basic { common, other, .. }
            | BodyStructure::Text { common, other, .. } => out.push(leaf(prefix, common, other)),
            // message/rfc822 整体当成一个可保存的分片（常见于转发成 .eml）。
            BodyStructure::Message { common, other, .. } => {
                out.push(leaf(prefix, common, other))
            }
        }
    }

    let mut parts = Vec::new();
    match root {
        BodyStructure::Multipart { .. } => walk(root, &[], &mut parts),
        // 单部件邮件的分片号就是 1。
        single => walk(single, &[1], &mut parts),
    }
    parts
}

fn leaf(
    prefix: &[u32],
    common: &imap_proto::types::BodyContentCommon<'_>,
    other: &imap_proto::types::BodyContentSinglePart<'_>,
) -> BodyPart {
    BodyPart {
        section: prefix
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join("."),
        name: part_name(common),
        attachment: common
            .disposition
            .as_ref()
            .is_some_and(|value| value.ty.eq_ignore_ascii_case("attachment")),
        mime: format!("{}/{}", common.ty.ty, common.ty.subtype),
        octets: other.octets,
        encoding: match &other.transfer_encoding {
            imap_proto::types::ContentEncoding::Base64 => "base64".to_string(),
            imap_proto::types::ContentEncoding::QuotedPrintable => "quoted-printable".to_string(),
            imap_proto::types::ContentEncoding::SevenBit
            | imap_proto::types::ContentEncoding::EightBit
            | imap_proto::types::ContentEncoding::Binary => "7bit".to_string(),
            imap_proto::types::ContentEncoding::Other(other) => other.to_string(),
        },
        content_id: other.id.map(str::to_string),
        location: common.location.map(str::to_string),
    }
}

fn part_name(common: &imap_proto::types::BodyContentCommon<'_>) -> Option<String> {
    let raw = common
        .disposition
        .as_ref()
        .and_then(|disposition| param(&disposition.params, &["filename", "filename*"]))
        .or_else(|| param(&common.ty.params, &["name", "name*"]))?
        .trim();
    (!raw.is_empty()).then(|| decode_param(raw))
}

fn param<'a>(params: &'a imap_proto::types::BodyParams<'a>, keys: &[&str]) -> Option<&'a str> {
    params.as_ref()?.iter().find_map(|(key, value)| {
        keys.iter()
            .any(|want| key.eq_ignore_ascii_case(want))
            .then_some(*value)
    })
}

/// 参数里的文件名可能是 RFC 2047 编码字或 RFC 2231 扩展；
/// 借 `mail-parser` 同一个解码器，保证和正文里显示的附件名一致。
fn decode_param(raw: &str) -> String {
    let escaped = raw.replace('\\', "\\\\").replace('"', "\\\"");
    let header = format!("Content-Type: application/octet-stream; name=\"{escaped}\"\r\n\r\n");
    mail_parser::MessageParser::default()
        .parse(header.as_bytes())
        .and_then(|parsed| parsed.attachment_name().map(str::to_string))
        .unwrap_or_else(|| raw.to_string())
}

fn attachments_of(
    parsed: &mail_parser::Message,
    rendered: &HashSet<PartId>,
) -> Vec<MailAttachment> {
    parsed
        .attachments()
        .enumerate()
        // 保留原始 MIME 附件索引，避免过滤内嵌图片后下载错位。
        .filter(|(_, part)| !rendered.contains(&part.id()))
        .map(|(index, part)| {
            let mime = part
                .content_type()
                .map(|ct| match ct.subtype() {
                    Some(subtype) => format!("{}/{}", ct.ctype(), subtype),
                    None => ct.ctype().to_string(),
                })
                .unwrap_or_else(|| "application/octet-stream".to_string());
            MailAttachment {
                index,
                name: part
                    .attachment_name()
                    .filter(|name| !name.is_empty())
                    .unwrap_or("附件")
                    .to_string(),
                mime,
                size: part.decoded_len() as u64,
                inline: part.is_inline(),
            }
        })
        .collect()
}

/// 解析邮件里的 iCalendar 并写入日程库；失败时返回可展示的错误说明。
fn ingest_calendar(
    calendar_db: &CalendarDb,
    email: &str,
    ics: Option<String>,
) -> Option<MailCalendar> {
    ics.and_then(|ics| {
        match crate::calendar::ingest_imip(calendar_db, email, &ics) {
            Ok(result) => result,
            Err(error) => Some(MailCalendar {
                method: String::new(),
                uid: String::new(),
                summary: String::new(),
                action: "error".into(),
                detail: format!("日程处理失败：{error}"),
                href: String::new(),
                collection: String::new(),
                start_at: 0,
            }),
        }
    })
}

/// 取邮件里的 `text/calendar`，兼容「作为附件」和「整封就是日历」两种形态。
fn calendar_invite(parsed: &mail_parser::Message) -> Option<String> {
    let from_attachment = parsed.attachments().find_map(|part| {
        let content_type = part.content_type()?;
        let is_calendar = content_type.ctype().eq_ignore_ascii_case("text")
            && content_type
                .subtype()
                .map(|subtype| subtype.eq_ignore_ascii_case("calendar"))
                .unwrap_or(false);
        is_calendar.then(|| String::from_utf8_lossy(part.decoded().as_ref()).to_string())
    });
    from_attachment.or_else(|| {
        parsed
            .text_bodies()
            .find(|body| body.trim_start().starts_with("BEGIN:VCALENDAR"))
            .map(|body| body.to_string())
    })
}

/// 拖放进来的路径里只保留文件；文件夹不能作为附件（选文件对话框不会返回目录）。
#[tauri::command]
pub fn mail_attachment_filter_files(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| std::path::Path::new(path).is_file())
        .collect()
}

/// 发送一封邮件：按 `request.html` 构造纯文本或 HTML（带 text/plain 备选）正文，
/// 附件从本地路径读取并整体附上。
#[tauri::command]
pub async fn mail_send(credentials: State<'_, Db>, request: SendRequest) -> Result<(), String> {
    if request.to.is_empty() {
        return Err("收件人不能为空".into());
    }
    let password = resolve_password(&credentials, &request.account.email, request.password.clone())?;
    spawn_blocking(move || {
        let email = build_message(&request)?;
        let transport = smtp_transport(&request.account, &password)?;
        transport.send(&email).map(|_| ()).map_err(send_error)
    })
    .await
    .map_err(|e| format!("发送邮件失败：{e}"))?
}

/// 发信失败提示：明确区分「服务器拒收」「结果未知」「其它失败」。
///
/// 结果未知（4xx/超时/连接中断）时必须提示先查「已发送」：邮件可能已经投递，
/// 用户再点一次就会重复发信。
fn send_error(error: lettre::transport::smtp::Error) -> String {
    if error.is_permanent() {
        format!("服务器拒绝发送：{error}")
    } else if error.is_transient() || error.is_timeout() || error.is_transport_shutdown() {
        format!("发送结果未知：{error}；可能已发出，请先到「已发送」确认再决定是否重发")
    } else {
        format!("发送失败：{error}")
    }
}

/// 重试发件箱里的一封：成功就移出发件箱，失败保留并记下原因。
#[tauri::command]
pub async fn mail_outbox_send(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    account: MailAccount,
    password: Option<String>,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let item = db
            .outbox_item(&account.email, &id)?
            .ok_or_else(|| "发件箱里没有这封邮件".to_string())?;
        let request = SendRequest {
            account: account.clone(),
            password: None,
            to: split_addresses(&item.to),
            cc: split_addresses(&item.cc),
            bcc: split_addresses(&item.bcc),
            subject: item.subject.clone(),
            body: item.body.clone(),
            html: item.html,
            in_reply_to: item.in_reply_to.clone(),
            references: item.references.clone(),
            attachments: item.attachments.clone(),
        };
        if request.to.is_empty() {
            let error = "收件人不能为空".to_string();
            db.mark_outbox_failed(&account.email, &id, &error).ok();
            return Err(error);
        }
        let result = build_message(&request).and_then(|email| {
            let transport = smtp_transport(&account, &password)?;
            transport.send(&email).map(|_| ()).map_err(send_error)
        });
        match result {
            Ok(()) => {
                db.remove_from_outbox(&account.email, &id)?;
                Ok(())
            }
            Err(error) => {
                db.mark_outbox_failed(&account.email, &id, &error).ok();
                Err(error)
            }
        }
    })
    .await
    .map_err(|e| format!("发送失败：{e}"))?
}

/// 推草稿到服务端的结果。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSync {
    /// 草稿实际写进了哪个文件夹（不同服务器上草稿箱的名字不一样）。
    pub mailbox: String,
    /// `APPEND` 之后的 UID；服务器不支持 `SEARCH HEADER` 时为 0。
    pub uid: u32,
}

/// 草稿的 `Message-ID` 由本地草稿 id 推导。
///
/// 这样重复推送时能靠 `SEARCH HEADER Message-ID` 找回上一次的副本删掉，
/// 即使本地映射（`server_uid`）丢了，草稿箱里也不会堆出好几份。
fn draft_message_id(account_email: &str, id: &str) -> String {
    let local = account_email.split('@').next().unwrap_or("draft");
    format!("<{local}.{id}@draft.yx>")
}

fn split_addresses(value: &str) -> Vec<String> {
    value
        .split([',', ';', '，', '；'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

/// 找草稿箱：优先 `\Drafts` 特殊用途，再按常见名字兜底。
fn drafts_mailbox(session: &mut ImapSession) -> Option<String> {
    let names = session.list(None, Some("*")).ok()?;
    let by_attribute = names
        .iter()
        .find(|name| attributes(name).iter().any(|attr| attr.contains("Drafts")))
        .map(|name| name.name().to_string());
    by_attribute.or_else(|| {
        names
            .iter()
            .find(|name| {
                let lower = name.name().to_lowercase();
                ["drafts", "草稿箱", "草稿"]
                    .iter()
                    .any(|want| lower.contains(want))
            })
            .map(|name| name.name().to_string())
    })
}

fn search_by_message_id(session: &mut ImapSession, message_id: &str) -> Vec<u32> {
    session
        .uid_search(format!("HEADER Message-ID \"{message_id}\""))
        .map(|found| found.into_iter().collect())
        .unwrap_or_default()
}

/// `UID STORE +FLAGS (\Deleted)` 后只清理这一封。
///
/// 不用整文件夹 `EXPUNGE`：别的客户端可能已经给其它邮件打了 `\Deleted`，
/// 全量清理会把它们一起删掉。`UID EXPUNGE` 不支持时留着标记即可。
fn remove_uid(session: &mut ImapSession, uid: u32) -> Result<(), String> {
    session
        .uid_store(uid.to_string(), "+FLAGS (\\Deleted)")
        .map_err(|e| format!("标记草稿删除失败：{e}"))?;
    session.uid_expunge(uid.to_string()).ok();
    Ok(())
}

/// 把本地草稿推到服务端草稿箱（只有显式「保存到服务器」才会调用）。
///
/// 同一份草稿重复推送会用固定 `Message-ID` 覆盖旧副本，不会越推越多。
#[tauri::command]
pub async fn mail_draft_push(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    id: String,
) -> Result<DraftSync, String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let draft = db
            .draft(&account.email, &id)?
            .ok_or_else(|| "草稿不存在".to_string())?;
        let request = SendRequest {
            account: account.clone(),
            password: None,
            to: split_addresses(&draft.to),
            cc: split_addresses(&draft.cc),
            bcc: split_addresses(&draft.bcc),
            subject: draft.subject.clone(),
            body: draft.body.clone(),
            html: draft.html,
            in_reply_to: draft.in_reply_to.clone(),
            references: draft.references.clone(),
            attachments: draft.attachments.clone(),
        };
        let message_id = draft_message_id(&account.email, &draft.id);
        let raw = build_message_with_id(&request, Some(message_id.clone()))?.formatted();

        let mut session = pool.session(&account, &password)?;
        let mailbox = drafts_mailbox(&mut session).ok_or_else(|| "找不到草稿箱文件夹".to_string())?;
        session
            .select(&mailbox)
            .map_err(|e| format!("打开草稿箱失败：{e}"))?;

        // 先清掉上一次推的同一份草稿（映射里的 UID + 兜底按 Message-ID 找）。
        if let Some(uid) = draft.server_uid {
            remove_uid(&mut session, uid).ok();
        }
        for uid in search_by_message_id(&mut session, &message_id) {
            remove_uid(&mut session, uid).ok();
        }

        session
            .append_with_flags(
                &mailbox,
                raw.as_slice(),
                &[imap::types::Flag::Draft, imap::types::Flag::Seen],
            )
            .map_err(|e| format!("写入草稿箱失败：{e}"))?;

        let uid = search_by_message_id(&mut session, &message_id)
            .into_iter()
            .next()
            .unwrap_or(0);
        if uid > 0 {
            db.set_draft_server(&account.email, &draft.id, &mailbox, uid)?;
        } else {
            // 服务器不认 `SEARCH HEADER` 也能用，只是下次推送要靠 Message-ID 去重。
            db.clear_draft_server(&account.email, &draft.id)?;
        }
        Ok(DraftSync { mailbox, uid })
    })
    .await
    .map_err(|e| format!("同步草稿失败：{e}"))?
}

/// 删掉草稿的服务端副本（本地删除、发送成功后调用）。
/// 没推过就直接返回，不为此特意连一次 IMAP。
#[tauri::command]
pub async fn mail_draft_discard(
    credentials: State<'_, Db>,
    db: State<'_, MailDb>,
    pool: State<'_, ImapPool>,
    account: MailAccount,
    password: Option<String>,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    let pool = pool.inner().clone();
    let pushed = db
        .draft(&account.email, &id)?
        .is_some_and(|draft| draft.server_uid.is_some());
    if !pushed {
        return Ok(());
    }
    let password = resolve_password(&credentials, &account.email, password)?;
    spawn_blocking(move || {
        let message_id = draft_message_id(&account.email, &id);
        let mut session = pool.session(&account, &password)?;
        if let Some(mailbox) = drafts_mailbox(&mut session) {
            if session.select(&mailbox).is_ok() {
                for uid in search_by_message_id(&mut session, &message_id) {
                    remove_uid(&mut session, uid).ok();
                }
            }
        }
        db.clear_draft_server(&account.email, &id)
    })
    .await
    .map_err(|e| format!("清理服务端草稿失败：{e}"))?
}

/// 组装完整邮件（头 + 正文 + 附件），与 SMTP 连接解耦，便于单测会话头。
fn build_message(request: &SendRequest) -> Result<Message, String> {
    build_message_inner(request, None, false)
}

/// `message_id` 只有推草稿时用：固定 id 才能在重复推送时找回旧副本替换。
/// 草稿要保留 Bcc 头，方便再次打开草稿箱时继续编辑密送地址。
fn build_message_with_id(
    request: &SendRequest,
    message_id: Option<String>,
) -> Result<Message, String> {
    build_message_inner(request, message_id, true)
}

fn build_message_inner(
    request: &SendRequest,
    message_id: Option<String>,
    keep_bcc: bool,
) -> Result<Message, String> {
    let from: Mailbox = request
        .account
        .email
        .parse()
        .map_err(|e| format!("发件地址无效：{e}"))?;
    let mut builder = Message::builder().from(from).subject(&request.subject);
    if keep_bcc {
        builder = builder.keep_bcc();
    }
    if let Some(message_id) = message_id {
        builder = builder.message_id(Some(message_id));
    }
    for address in &request.to {
        builder = builder.to(address
            .parse::<Mailbox>()
            .map_err(|e| format!("收件地址无效（{address}）：{e}"))?);
    }
    for address in &request.cc {
        builder = builder.cc(address
            .parse::<Mailbox>()
            .map_err(|e| format!("抄送地址无效（{address}）：{e}"))?);
    }
    for address in &request.bcc {
        builder = builder.bcc(address
            .parse::<Mailbox>()
            .map_err(|e| format!("密送地址无效（{address}）：{e}"))?);
    }
    if let Some(message_id) = request.in_reply_to.clone() {
        if !message_id.trim().is_empty() {
            builder = builder.in_reply_to(message_id);
        }
    }
    if !request.references.is_empty() {
        // References 是空格分隔的 `<id>` 列表，一次写进同一个头。
        builder = builder.references(request.references.join(" "));
    }
    // HTML 正文里的 `data:` 图片（签名 logo、粘贴的截图）转成 inline 部件，
    // 否则多数客户端会直接屏蔽。
    let (body, inline) = if request.html {
        extract_inline_images(&request.body)?
    } else {
        (request.body.clone(), Vec::new())
    };
    if request.attachments.is_empty() {
        if request.html {
            // HTML 邮件带一份 text/plain 备选：不支持 HTML 的客户端也能读。
            return builder
                .multipart(html_body(&body, &inline))
                .map_err(|e| format!("构造邮件失败：{e}"));
        }
        // 必须显式给 text/plain; charset=utf-8：`builder.body(String)` 只写
        // Content-Transfer-Encoding，不写 Content-Type，接收端会按 us-ascii 解码而乱码。
        return builder
            .singlepart(SinglePart::plain(request.body.clone()))
            .map_err(|e| format!("构造邮件失败：{e}"));
    }
    let mut multipart = MultiPart::mixed().multipart(if request.html {
        html_body(&body, &inline)
    } else {
        MultiPart::mixed().singlepart(SinglePart::plain(request.body.clone()))
    });
    for path in &request.attachments {
        let name = std::path::Path::new(path)
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| format!("附件文件名无效：{path}"))?;
        let bytes = std::fs::read(path).map_err(|e| format!("读取附件失败（{name}）：{e}"))?;
        let mime = guess_mime(&name)
            .parse::<ContentType>()
            .unwrap_or(ContentType::parse("application/octet-stream").expect("常量 MIME"));
        multipart = multipart.singlepart(Attachment::new(name).body(bytes, mime));
    }
    builder
        .multipart(multipart)
        .map_err(|e| format!("构造邮件失败：{e}"))
}

/// 正文内嵌图片：发送时从 `data:` URL 里解出来，改成 `cid:` 引用。
struct InlineImage {
    cid: String,
    mime: &'static str,
    bytes: Vec<u8>,
}

/// 正文内嵌图片总字节上限：签名/截图不该把邮件撑爆。
const MAX_OUTGOING_INLINE_BYTES: usize = 20 * 1024 * 1024;

/// `multipart/alternative`：纯文本备选在前，HTML 在后（客户端取最后一份认识的）。
///
/// 有内嵌图片时外面再包一层 `multipart/related`，图片按 `Content-ID` 与正文
/// 里的 `cid:` 对应。
fn html_body(body: &str, inline: &[InlineImage]) -> MultiPart {
    let alternative = MultiPart::alternative()
        .singlepart(SinglePart::plain(html_to_text(body)))
        .singlepart(SinglePart::html(body.to_string()));
    if inline.is_empty() {
        return alternative;
    }
    let mut related = MultiPart::related().multipart(alternative);
    for image in inline {
        let content_type = ContentType::parse(image.mime)
            .unwrap_or_else(|_| ContentType::parse("application/octet-stream").expect("常量 MIME"));
        related = related.singlepart(
            SinglePart::builder()
                .header(content_type)
                .header(ContentId::from(format!("<{}>", image.cid)))
                .header(ContentDisposition::inline())
                .body(image.bytes.clone()),
        );
    }
    related
}

/// 把 HTML 里的 `data:image/...;base64,...` 抽出来，`src` 换成 `cid:`。
///
/// 只认属性值以 `data:image/` 开头、且是 base64 的位图；SVG 等可执行内容一律
/// 原样保留（前端也不会生成）。
fn extract_inline_images(html: &str) -> Result<(String, Vec<InlineImage>), String> {
    const MARKER: &str = "data:image/";
    let mut out = String::with_capacity(html.len());
    let mut images: Vec<InlineImage> = Vec::new();
    let mut cursor = 0usize;
    let mut total = 0usize;
    while let Some(rel) = html[cursor..].find(MARKER) {
        let start = cursor + rel;
        // 必须是属性值开头（前面紧跟引号）；`url(data:...)` 之类不动。
        let quote = match html[..start].chars().next_back() {
            Some(quote @ ('"' | '\'')) => quote,
            _ => {
                out.push_str(&html[cursor..start + MARKER.len()]);
                cursor = start + MARKER.len();
                continue;
            }
        };
        let Some(end_rel) = html[start..].find(quote) else {
            break;
        };
        let end = start + end_rel;
        let Some((mime, bytes)) = decode_data_image(&html[start..end]) else {
            out.push_str(&html[cursor..end]);
            cursor = end;
            continue;
        };
        total += bytes.len();
        if total > MAX_OUTGOING_INLINE_BYTES {
            return Err("正文内嵌图片过大（超过 20 MB），请压缩后再发送".into());
        }
        let index = images.len() + 1;
        let cid = format!("yx-inline-{index}-{}@localhost", inline_cid_stamp());
        out.push_str(&html[cursor..start]);
        out.push_str("cid:");
        out.push_str(&cid);
        images.push(InlineImage { cid, mime, bytes });
        cursor = end;
    }
    out.push_str(&html[cursor..]);
    Ok((out, images))
}

/// `data:image/png;base64,...` → MIME + 字节；不认识的格式返回 `None`。
fn decode_data_image(url: &str) -> Option<(&'static str, Vec<u8>)> {
    let (meta, payload) = url.strip_prefix("data:")?.split_once(',')?;
    let declared = meta.strip_suffix(";base64")?.to_ascii_lowercase();
    let mime = match declared.as_str() {
        "image/png" => "image/png",
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/gif" => "image/gif",
        "image/webp" => "image/webp",
        "image/bmp" => "image/bmp",
        _ => return None,
    };
    // 有些编辑器会把 base64 折行，去掉空白再解。
    let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = STANDARD.decode(cleaned).ok()?;
    Some((mime, bytes))
}

/// `Content-ID` 只要求同一封邮件内唯一，用时间戳避免草稿重复推送时冲突。
fn inline_cid_stamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

/// HTML → 纯文本，只求可读：去掉脚本/样式，块级标签换行，反转义常见实体。
pub(crate) fn html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut chars = html.chars().peekable();
    // 正在跳过的标签内容（script/style/head/title）。
    let mut skipping: Option<String> = None;
    while let Some(ch) = chars.next() {
        if ch == '<' {
            let mut tag = String::new();
            for next in chars.by_ref() {
                if next == '>' {
                    break;
                }
                tag.push(next);
            }
            let lower = tag.trim().to_ascii_lowercase();
            let closing = lower.starts_with('/');
            let name = lower
                .trim_start_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_end_matches('/')
                .to_string();
            if let Some(open) = &skipping {
                if closing && name == *open {
                    skipping = None;
                }
                continue;
            }
            if matches!(name.as_str(), "script" | "style" | "head" | "title") && !closing {
                skipping = Some(name);
                continue;
            }
            if matches!(
                name.as_str(),
                "br" | "p"
                    | "div"
                    | "li"
                    | "tr"
                    | "blockquote"
                    | "pre"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
            ) && !out.ends_with('\n')
            {
                out.push('\n');
            } else if matches!(name.as_str(), "td" | "th") && !out.ends_with([' ', '\n']) {
                out.push(' ');
            }
            continue;
        }
        if skipping.is_none() {
            out.push(ch);
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

/// 只按扩展名猜常见类型；猜不到用 `application/octet-stream`，交给客户端按文件名处理。
fn guess_mime(name: &str) -> &'static str {
    let ext = std::path::Path::new(name)
        .extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "txt" | "log" | "csv" => "text/plain; charset=utf-8",
        "htm" | "html" => "text/html; charset=utf-8",
        "pdf" => "application/pdf",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "zip" => "application/zip",
        "rar" => "application/vnd.rar",
        "7z" => "application/x-7z-compressed",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "ics" => "text/calendar; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail_transport::connect_imap;

    #[test]
    fn attachment_file_name_cannot_escape_cache_dir() {
        assert_eq!(attachment_file_name("../../etc/passwd"), "passwd");
        assert_eq!(attachment_file_name("/tmp/report.pdf"), "report.pdf");
        assert_eq!(attachment_file_name("报告 2026.xlsx"), "报告 2026.xlsx");
        assert_eq!(attachment_file_name(""), "附件");
        assert_eq!(attachment_file_name(".."), "附件");
    }

    #[test]
    fn previews_mail_before_fetching_large_attachment() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::{TcpListener, TcpStream};
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut stream = BufReader::new(stream);
            let header =
                "Subject: Large attachment\r\nContent-Type: multipart/mixed; boundary=test\r\n\r\n";
            let mime = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n";
            let structure = concat!(
                r#"(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" 8 1)"#,
                r#"("APPLICATION" "OCTET-STREAM" NIL NIL NIL "BASE64" 2097152 NIL ("ATTACHMENT" ("FILENAME" "large.bin")))"#,
                r#" "MIXED")"#,
            );
            let metadata = format!(
                "* 1 FETCH (UID 1 BODYSTRUCTURE {structure} BODY[HEADER] {{{}}}\r\n{header})\r\n",
                header.len()
            );
            let body = format!(
                "* 1 FETCH (UID 1 BODY[1.MIME] {{{}}}\r\n{mime} BODY[1] {{8}}\r\naGVsbG8=)\r\n",
                mime.len()
            );

            for (expected, response) in [
                ("LOGIN ", ""),
                (
                    "UID FETCH 1 (BODYSTRUCTURE BODY.PEEK[HEADER])",
                    metadata.as_str(),
                ),
                (
                    "UID FETCH 1 (BODY.PEEK[1.MIME] BODY.PEEK[1])",
                    body.as_str(),
                ),
            ] {
                let mut request = String::new();
                stream.read_line(&mut request).unwrap();
                let (tag, command) = request.trim_end().split_once(' ').unwrap();
                assert!(command.starts_with(expected), "{command}");
                write!(stream.get_mut(), "{response}{tag} OK completed\r\n").unwrap();
            }
        });

        let stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut session = imap::Client::new(stream)
            .login("test", "test")
            .ok()
            .unwrap();
        let preview = fetch_body_without_attachments(&mut session, 1).unwrap();
        server.join().unwrap();
        assert_eq!(preview.body.subject, "Large attachment");
        assert_eq!(preview.body.text.as_deref(), Some("hello"));
        assert_eq!(preview.body.attachments.len(), 1);
        assert_eq!(preview.body.attachments[0].name, "large.bin");
        assert!(preview.calendar.is_none());
    }

    #[test]
    fn partial_body_embeds_inline_images_and_skips_them_as_attachments() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::{TcpListener, TcpStream};
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut stream = BufReader::new(stream);
            let header =
                "Subject: Inline image\r\nContent-Type: multipart/mixed; boundary=test\r\n\r\n";
            let structure = concat!(
                r#"(("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" 29 1)"#,
                r#"("IMAGE" "PNG" ("NAME" "logo.png") "<logo>" NIL "BASE64" 96 NIL ("INLINE" ("FILENAME" "logo.png")))"#,
                r#"("APPLICATION" "OCTET-STREAM" NIL NIL NIL "BASE64" 2097152 NIL ("ATTACHMENT" ("FILENAME" "large.bin")))"#,
                r#" "MIXED")"#,
            );
            let metadata = format!(
                "* 1 FETCH (UID 1 BODYSTRUCTURE {structure} BODY[HEADER] {{{}}}\r\n{header})\r\n",
                header.len()
            );
            let html_mime =
                "Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n";
            let html = r#"<p>hi</p><img src="cid:logo">"#;
            let text = format!(
                "* 1 FETCH (UID 1 BODY[1.MIME] {{{}}}\r\n{html_mime} BODY[1] {{{}}}\r\n{html})\r\n",
                html_mime.len(),
                html.len()
            );
            let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
            let image = format!(
                "* 1 FETCH (UID 1 BODY[2] {{{}}}\r\n{png})\r\n",
                png.len()
            );

            for (expected, response) in [
                ("LOGIN ", String::new()),
                (
                    "UID FETCH 1 (BODYSTRUCTURE BODY.PEEK[HEADER])",
                    metadata,
                ),
                ("UID FETCH 1 (BODY.PEEK[1.MIME] BODY.PEEK[1])", text),
                ("UID FETCH 1 (BODY.PEEK[2])", image),
            ] {
                let mut request = String::new();
                stream.read_line(&mut request).unwrap();
                let (tag, command) = request.trim_end().split_once(' ').unwrap();
                assert!(command.starts_with(expected), "{command}");
                write!(stream.get_mut(), "{response}{tag} OK completed\r\n").unwrap();
            }
        });

        let stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut session = imap::Client::new(stream)
            .login("test", "test")
            .ok()
            .unwrap();
        let partial = fetch_body_without_attachments(&mut session, 1).unwrap();
        server.join().unwrap();
        let html = partial.body.html.expect("应取到 HTML 正文");
        assert!(html.contains("data:image/png;base64,"), "{html}");
        assert_eq!(partial.body.attachments.len(), 1);
        assert_eq!(partial.body.attachments[0].name, "large.bin");
    }

    #[test]
    fn opens_mail_with_large_attachment() {
        let mut raw = concat!(
            "Subject: Large attachment\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=test\r\n\r\n",
            "--test\r\n",
            "Content-Type: text/plain\r\n\r\n",
            "Example body\r\n",
            "--test\r\n",
            "Content-Type: application/octet-stream\r\n",
            "Content-Disposition: attachment; filename=large.bin\r\n",
            "Content-Transfer-Encoding: base64\r\n\r\n",
        )
        .as_bytes()
        .to_vec();
        let line = [b'A'; 76];
        for _ in 0..227_000 {
            raw.extend_from_slice(&line);
            raw.extend_from_slice(b"\r\n");
        }
        raw.extend_from_slice(b"--test--\r\n");

        let parsed = parse_mail_body(&raw).unwrap();
        let body = body_from_parsed(1, &parsed);
        assert_eq!(body.text.as_deref().map(str::trim), Some("Example body"));
        assert_eq!(body.attachments.len(), 1);
        assert_eq!(body.attachments[0].name, "large.bin");
        assert_eq!(body.attachments[0].size, 227_000 * 57);
        assert_eq!(body.attachments[0].index, 0);
    }

    #[test]
    fn date_is_iso8601() {
        let date = DateTime {
            year: 2026,
            month: 11,
            day: 30,
            hour: 16,
            minute: 5,
            second: 9,
            tz_before_gmt: false,
            tz_hour: 8,
            tz_minute: 0,
        };
        assert_eq!(format_date(&date), "2026-11-30T16:05:09+08:00");
    }

    #[test]
    fn exact_sender_rule_matches_mailbox_with_or_without_display_name() {
        let rule = mail_rules::MailRule {
            id: "its".into(),
            name: "运维告警".into(),
            enabled: true,
            match_mode: "all".into(),
            conditions: vec![mail_rules::MailRuleCondition {
                field: "from".into(),
                op: "equals".into(),
                value: "alerts@example.com".into(),
            }],
            action: "trash".into(),
            target: String::new(),
            mark_read: false,
        };
        for from in ["alerts@example.com", "IT Service <ALERTS@example.com>"] {
            let raw = format!("From: {from}\r\nSubject: Alert\r\n\r\n");
            let hit = mail_rules::first_hit(std::slice::from_ref(&rule), &rule_headers(raw.as_bytes()))
                .map(|hit| hit.action);
            assert_eq!(hit, Some(RuleAction::Trash), "{from}");
        }
        let raw = b"From: \"alerts@example.com\" <other@example.com>\r\nSubject: Alert\r\n\r\n";
        assert!(mail_rules::first_hit(&[rule], &rule_headers(raw)).is_none());
    }

    #[test]
    fn sync_cursor_never_skips_pending_mail() {
        // 没有待处理的就正常前进。
        assert_eq!(next_cursor(120, None), 120);
        // 规则在 118 失败：游标停在 117，下一轮重拉 118 重试。
        assert_eq!(next_cursor(120, Some(118)), 117);
        // 起点比当前游标还大时不前进（不会因为异常数据把游标推到未来）。
        assert_eq!(next_cursor(110, Some(118)), 110);
        // 起点是 1 时退到 0（下一个同步会从头拉）。
        assert_eq!(next_cursor(5, Some(1)), 0);
        // 规则失败与超出上限两个起点取更早的。
        assert_eq!(earliest_pending(Some(130), Some(118)), Some(118));
        assert_eq!(earliest_pending(None, Some(118)), Some(118));
        assert_eq!(earliest_pending(Some(118), None), Some(118));
        assert_eq!(earliest_pending(None, None), None);
    }

    #[test]
    fn localizes_well_known_folder_names() {
        assert_eq!(folder_display("INBOX", &[]), "收件箱");
        assert_eq!(folder_display("Sent Items", &[r"\Sent".into()]), "已发送");
        assert_eq!(folder_display("Drafts", &[r"\Drafts".into()]), "草稿箱");
        assert_eq!(folder_display("Trash", &[]), "已删除");
        assert_eq!(folder_display("Junk", &[]), "垃圾邮件");
        // 自定义文件夹保持服务端原名，不能为了中文化瞎猜。
        assert_eq!(folder_display("项目组", &[]), "项目组");
    }

    #[test]
    fn hides_client_side_and_system_mailboxes() {
        for hidden in [
            "Outbox",
            "发件箱",
            "Virus Items",
            "病毒邮件",
            "personal",
            "Sync Issues",
            "Sync Issues/Conflicts",
            "同步问题",
            "同步问题/本地故障",
            "同步问题/服务器故障",
        ] {
            assert!(is_hidden_mailbox(hidden), "应隐藏 {hidden}");
        }
        for visible in [
            "INBOX",
            "Sent Items",
            "Drafts",
            "Trash",
            "Junk E-mail",
            "Archive",
            "项目组",
            "Personal Work",
        ] {
            assert!(!is_hidden_mailbox(visible), "不应隐藏 {visible}");
        }
    }

    #[test]
    fn encodes_custom_folder_paths_per_segment() {
        let path = encode_folder_path("项目 / 2026");
        let segments: Vec<&str> = path.split('/').collect();
        assert_eq!(segments.len(), 2, "{path}");
        assert_eq!(decode_utf7_imap(segments[0].to_string()), "项目");
        assert_eq!(decode_utf7_imap(segments[1].to_string()), "2026");
        assert!(encode_folder_path("   ").is_empty());
    }

    #[test]
    fn html_wrapper_blocks_remote_content() {
        let html = wrapped_html("<p>hi</p>");
        assert!(html.contains("default-src 'none'"));
        assert!(html.contains("img-src data:"));
        assert!(html.contains("<p>hi</p>"));
    }

    #[test]
    fn renders_referenced_mime_images_and_preserves_attachment_indices() {
        let raw = concat!(
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/related; boundary=test\r\n\r\n",
            "--test\r\nContent-Type: text/html; charset=utf-8\r\n\r\n",
            "<p>正文<img SRC='CID:logo%40example.com' alt='标志'>",
            "<img src=\"banner.png\"><img src=\"https://example.com/tracker.png\"></p>\r\n",
            "--test\r\nContent-Type: image/png\r\n",
            "Content-Disposition: inline; filename=logo.png\r\n",
            "Content-ID: <logo@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\n",
            "aGVsbG8=\r\n",
            "--test\r\nContent-Type: image/gif\r\n",
            "Content-Location: banner.png\r\nContent-Transfer-Encoding: base64\r\n\r\n",
            "d29ybGQ=\r\n",
            "--test\r\nContent-Type: image/png\r\n",
            "Content-Disposition: attachment; filename=extra.png\r\n",
            "Content-ID: <unused@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\n",
            "aGVsbG8=\r\n--test--\r\n",
        );
        let parsed = mail_parser::MessageParser::default().parse(raw.as_bytes()).unwrap();
        let original_index = parsed.attachments().position(|part| {
            part.attachment_name() == Some("extra.png")
        }).unwrap();
        let body = body_from_parsed(1, &parsed);
        let html = body.html.unwrap();
        assert!(html.contains("data:image/png;base64,aGVsbG8="), "{html}");
        assert!(html.contains("data:image/gif;base64,d29ybGQ="), "{html}");
        assert!(html.contains("img-src data:"));
        assert_eq!(body.attachments.len(), 1);
        assert_eq!(body.attachments[0].name, "extra.png");
        assert_eq!(body.attachments[0].index, original_index);
    }

    #[test]
    fn reply_headers_are_written() {
        let request = SendRequest {
            account: MailAccount {
                email: "me@example.com".into(),
                username: "me@example.com".into(),
                host: "mail.example.com".into(),
                imap_port: 993,
                smtp_port: 465,
            },
            password: None,
            to: vec!["you@example.com".into()],
            cc: vec![],
            bcc: vec![],
            subject: "Re: 测试".into(),
            body: "hi".into(),
            html: false,
            in_reply_to: Some("<parent@example.com>".into()),
            references: vec!["<root@example.com>".into(), "<parent@example.com>".into()],
            attachments: vec![],
        };
        let message = build_message(&request).unwrap();
        let raw = String::from_utf8_lossy(&message.formatted()).to_string();
        assert!(raw.contains("In-Reply-To: <parent@example.com>"), "{raw}");
        assert!(
            raw.contains("References: <root@example.com> <parent@example.com>"),
            "{raw}"
        );
    }

    #[test]
    fn plain_body_declares_utf8_charset() {
        let request = SendRequest {
            account: MailAccount {
                email: "me@example.com".into(),
                username: "me@example.com".into(),
                host: "mail.example.com".into(),
                imap_port: 993,
                smtp_port: 465,
            },
            password: None,
            to: vec!["you@example.com".into()],
            cc: vec![],
            bcc: vec![],
            subject: "Re: 测试".into(),
            body: "在 2026-11-30 写道：\n> QQQ".into(),
            html: false,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let message = build_message(&request).unwrap();
        let raw = String::from_utf8_lossy(&message.formatted()).to_string();
        assert!(
            raw.to_ascii_lowercase()
                .contains("content-type: text/plain; charset=utf-8"),
            "{raw}"
        );
        assert!(!raw.contains("Content-Type: text/plain\r\n"), "{raw}");
    }

    #[test]
    fn html_body_is_multipart_alternative_with_plain_fallback() {
        let request = SendRequest {
            account: MailAccount {
                email: "me@example.com".into(),
                username: "me@example.com".into(),
                host: "mail.example.com".into(),
                imap_port: 993,
                smtp_port: 465,
            },
            password: None,
            to: vec!["you@example.com".into()],
            cc: vec![],
            bcc: vec![],
            subject: "HTML".into(),
            body: "<p>你好</p><p>第二段</p>".into(),
            html: true,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let raw = String::from_utf8_lossy(&build_message(&request).unwrap().formatted()).to_string();
        let lower = raw.to_ascii_lowercase();
        assert!(lower.contains("multipart/alternative"), "{raw}");
        assert!(lower.contains("content-type: text/html; charset=utf-8"), "{raw}");
        assert!(lower.contains("content-type: text/plain; charset=utf-8"), "{raw}");
    }

    #[test]
    fn data_url_images_become_inline_parts() {
        // 1x1 透明 PNG
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let request = SendRequest {
            account: MailAccount {
                email: "me@example.com".into(),
                username: "me@example.com".into(),
                host: "mail.example.com".into(),
                imap_port: 993,
                smtp_port: 465,
            },
            password: None,
            to: vec!["you@example.com".into()],
            cc: vec![],
            bcc: vec![],
            subject: "签名".into(),
            body: format!(r#"<p>张三</p><img src="data:image/png;base64,{png}" alt="logo">"#),
            html: true,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let raw = String::from_utf8_lossy(&build_message(&request).unwrap().formatted()).to_string();
        assert!(raw.contains("multipart/related"), "{raw}");
        assert!(raw.contains("Content-ID: <yx-inline-1-"), "{raw}");
        assert!(raw.contains("cid:yx-inline-1-"), "{raw}");
        assert!(raw.contains("Content-Disposition: inline"), "{raw}");
        assert!(!raw.contains("data:image/png"), "{raw}");
        // 纯文本备选里不该漏出 base64
        assert!(!raw.contains(png), "{raw}");
    }

    #[test]
    fn html_to_text_keeps_visible_text_and_drops_scripts() {
        assert_eq!(
            html_to_text("<style>p{color:red}</style><p>第一段</p><div>第二段 &amp; 更多</div>"),
            "第一段\n第二段 & 更多"
        );
        assert_eq!(
            html_to_text("<script>alert('x')</script><blockquote>引用</blockquote>"),
            "引用"
        );
    }

    #[test]
    fn normalizes_message_ids_for_grouping() {
        assert_eq!(normalize_message_id(" <ABC@Example.COM> "), "abc@example.com");
    }

    #[test]
    fn thread_root_prefers_references_then_in_reply_to() {
        let raw = b"References: <b@x>\r\nMessage-ID: <c@x>\r\n\r\n";
        let parsed = mail_parser::MessageParser::default().parse(&raw[..]).unwrap();
        assert_eq!(thread_root(&parsed).as_deref(), Some("b@x"));

        let raw = b"In-Reply-To: <a@x>\r\nMessage-ID: <c@x>\r\n\r\n";
        let parsed = mail_parser::MessageParser::default().parse(&raw[..]).unwrap();
        assert_eq!(thread_root(&parsed).as_deref(), Some("a@x"));

        let raw = b"Message-ID: <solo@x>\r\n\r\n";
        let parsed = mail_parser::MessageParser::default().parse(&raw[..]).unwrap();
        assert_eq!(thread_root(&parsed).as_deref(), Some("solo@x"));
    }

    #[test]
    fn thread_index_uses_first_22_chars() {
        let raw = b"Thread-Index: Adv0hbkflmh4trpgto2npeAAAAdg==\r\n\r\n";
        let parsed = mail_parser::MessageParser::default().parse(&raw[..]).unwrap();
        assert_eq!(thread_index_of(&parsed).as_deref(), Some("adv0hbkflmh4trpgto2npe"));

        let raw = b"Thread-Index: short\r\n\r\n";
        let parsed = mail_parser::MessageParser::default().parse(&raw[..]).unwrap();
        assert_eq!(thread_index_of(&parsed), None);
    }

    #[test]
    fn guesses_mime_from_extension() {
        assert_eq!(guess_mime("报表.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        assert_eq!(guess_mime("photo.JPG"), "image/jpeg");
        assert_eq!(guess_mime("日程.ics"), "text/calendar; charset=utf-8");
        assert_eq!(guess_mime("unknown.bin"), "application/octet-stream");
    }

    /// 真实服务器上的移动/删除演练：只在临时文件夹里操作，不动真实邮件。
    ///
    /// Coremail 不支持 `MOVE`（CAPABILITY 里没有），所以这里验证的是 COPY +
    /// `\Deleted` + `UID EXPUNGE` 降级路径；另外该服务器在同一会话里 EXPUNGE 后
    /// 用 UID SEARCH 仍能看到刚删的邮件，必须重连才能确认，测试据此分阶段校验。
    ///
    /// 默认忽略；手动跑：
    /// `CM_USER=you@example.com CM_PASSWORD=... cargo test --lib live_move_delete -- --ignored --nocapture`
    #[test]
    #[ignore = "需要真实 IMAP 账号与网络（CM_USER / CM_PASSWORD）"]
    fn live_move_delete_in_temp_mailbox() {
        let Ok(user) = std::env::var("CM_USER") else {
            eprintln!("skip: CM_USER 未设置");
            return;
        };
        let Ok(password) = std::env::var("CM_PASSWORD") else {
            eprintln!("skip: CM_PASSWORD 未设置");
            return;
        };
        let account = MailAccount {
            email: user.clone(),
            username: user,
            host: "mail.yuexiu-finance.com".into(),
            imap_port: 993,
            smtp_port: 465,
        };
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let source = format!("YX-Test-A-{stamp}");
        let target = format!("YX-Test-B-{stamp}");

        struct Cleanup {
            account: MailAccount,
            password: String,
            folders: Vec<String>,
        }
        impl Cleanup {
            fn wipe(&self) {
                let Ok(mut session) = connect_imap(&self.account, &self.password) else {
                    return;
                };
                for folder in &self.folders {
                    if session.select(folder).is_ok() {
                        if let Ok(uids) = session.uid_search("ALL") {
                            if !uids.is_empty() {
                                let set = uids
                                    .iter()
                                    .map(u32::to_string)
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = session.uid_store(&set, "+FLAGS (\\Deleted)");
                                let _ = session.uid_expunge(&set);
                            }
                        }
                    }
                }
                session.logout().ok();
                // 同一会话里 EXPUNGE 的可见性有延迟，重连后再删文件夹。
                let Ok(mut session) = connect_imap(&self.account, &self.password) else {
                    return;
                };
                let _ = session.select("INBOX");
                for folder in &self.folders {
                    let _ = session.delete(folder);
                }
                session.logout().ok();
            }
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.wipe();
            }
        }
        let _cleanup = Cleanup {
            account: account.clone(),
            password: password.clone(),
            folders: vec![source.clone(), target.clone()],
        };

        // 阶段 1：复制一封 INBOX 邮件到临时文件夹，再移动到另一个临时文件夹。
        let mut session = connect_imap(&account, &password).unwrap();
        let capabilities = session.capabilities().unwrap();
        assert!(!capabilities.has_str("MOVE"), "该用例按无 MOVE 的降级路径设计");
        assert_eq!(
            trash_mailbox(&mut session).as_deref(),
            Some("Trash"),
            "应能识别 \\Trash 特殊文件夹"
        );
        session.create(&source).unwrap();
        session.create(&target).unwrap();
        session.select("INBOX").unwrap();
        let inbox = session.uid_search("ALL").unwrap();
        let uid = *inbox.iter().max().expect("INBOX 为空，无法演练");
        session.uid_copy(uid.to_string(), &source).unwrap();
        session.select(&source).unwrap();
        let copied = session.uid_search("ALL").unwrap();
        let moved_uid = *copied.iter().next().expect("临时文件夹没有复制成功");
        // 标记已读再标记未读，验证 mail_set_seen 两条分支。
        let pool = ImapPool::new();
        apply_seen(&pool, &account, &password, &source, moved_uid, true).unwrap();
        apply_seen(&pool, &account, &password, &source, moved_uid, false).unwrap();
        move_remote(&mut session, moved_uid, &target).unwrap();
        session.logout().ok();

        // 阶段 2：新会话确认源已清空、目标有一封，并永久删除它。
        let mut verify = connect_imap(&account, &password).unwrap();
        verify.select(&source).unwrap();
        assert!(
            verify.uid_search("ALL").unwrap().is_empty(),
            "源文件夹应已清空"
        );
        // Coremail 对刚 COPY 过的文件夹 SELECT EXISTS 会报 0，但 UID SEARCH 正常，
        // 所以这里用 UID SEARCH 校验。
        verify.select(&target).unwrap();
        let arrived = verify.uid_search("ALL").unwrap();
        assert_eq!(arrived.len(), 1, "目标文件夹应有一封");
        let arrived_uid = *arrived.iter().next().unwrap();
        let flags = verify
            .uid_fetch(arrived_uid.to_string(), "(FLAGS)")
            .unwrap();
        assert!(
            !flags
                .iter()
                .flat_map(|fetch| fetch.flags().iter())
                .any(|flag| matches!(flag, imap::types::Flag::Seen)),
            "标记未读应随移动保留"
        );
        verify
            .uid_store(arrived_uid.to_string(), "+FLAGS (\\Deleted)")
            .unwrap();
        verify.uid_expunge(arrived_uid.to_string()).unwrap();
        verify.logout().ok();

        // 阶段 3：新会话确认永久删除已生效，并清理临时文件夹。
        let mut confirm = connect_imap(&account, &password).unwrap();
        confirm.select(&target).unwrap();
        assert!(
            confirm.uid_search("ALL").unwrap().is_empty(),
            "删除后文件夹应为空"
        );
        confirm.select("INBOX").unwrap();
        confirm.delete(&source).unwrap();
        confirm.delete(&target).unwrap();
        confirm.logout().ok();
    }

    #[test]
    fn finds_text_calendar_part_in_alternative_message() {
        let raw = "From: boss@example.com\r\n\
To: me@example.com\r\n\
Subject: 邀请\r\n\
MIME-Version: 1.0\r\n\
Content-Type: multipart/alternative; boundary=\"b\"\r\n\
\r\n\
--b\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
会议邀请\r\n\
--b\r\n\
Content-Type: text/calendar; method=REPLY; charset=utf-8\r\n\
\r\n\
BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTART:20260105T010000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n\
--b--\r\n";
        let parsed = mail_parser::MessageParser::default().parse(raw).unwrap();
        let ics = calendar_invite(&parsed).expect("应找到 text/calendar");
        assert!(ics.contains("METHOD:REPLY"), "{ics}");
        assert!(!ics.contains("会议邀请"));
    }

    #[test]
    fn finds_text_calendar_as_whole_body() {
        let raw = "From: boss@example.com\r\n\
To: me@example.com\r\n\
Subject: 邀请\r\n\
MIME-Version: 1.0\r\n\
Content-Type: text/calendar; method=REQUEST; charset=utf-8\r\n\
\r\n\
BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:u2\r\nDTSTART:20260105T010000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let parsed = mail_parser::MessageParser::default().parse(raw).unwrap();
        let ics = calendar_invite(&parsed).expect("整封日历也应识别");
        assert!(ics.contains("UID:u2"), "{ics}");
    }

    fn body_part(
        ty: &'static str,
        subtype: &'static str,
        filename: Option<&'static str>,
        octets: u32,
        encoding: imap_proto::types::ContentEncoding<'static>,
    ) -> BodyStructure<'static> {
        BodyStructure::Basic {
            common: imap_proto::types::BodyContentCommon {
                ty: imap_proto::types::ContentType {
                    ty,
                    subtype,
                    params: filename.map(|name| vec![("name", name)]),
                },
                disposition: filename.map(|name| imap_proto::types::ContentDisposition {
                    ty: "attachment",
                    params: Some(vec![("filename", name)]),
                }),
                language: None,
                location: None,
            },
            other: imap_proto::types::BodyContentSinglePart {
                id: None,
                md5: None,
                description: None,
                transfer_encoding: encoding,
                octets,
            },
            extension: None,
        }
    }

    fn attachment(name: &str, mime: &str, size: u64) -> MailAttachment {
        MailAttachment {
            index: 0,
            name: name.to_string(),
            mime: mime.to_string(),
            size,
            inline: false,
        }
    }

    #[test]
    fn body_parts_numbers_multipart_leaves() {
        let structure = BodyStructure::Multipart {
            common: imap_proto::types::BodyContentCommon {
                ty: imap_proto::types::ContentType {
                    ty: "multipart",
                    subtype: "mixed",
                    params: None,
                },
                disposition: None,
                language: None,
                location: None,
            },
            bodies: vec![
                body_part("text", "plain", None, 120, imap_proto::types::ContentEncoding::SevenBit),
                body_part(
                    "application",
                    "pdf",
                    Some("报表.pdf"),
                    4000,
                    imap_proto::types::ContentEncoding::Base64,
                ),
            ],
            extension: None,
        };
        let parts = body_parts(&structure);
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].section, "1");
        assert_eq!(parts[0].name, None);
        assert_eq!(parts[1].section, "2");
        assert_eq!(parts[1].name.as_deref(), Some("报表.pdf"));
        assert_eq!(parts[1].mime, "application/pdf");
        assert_eq!(parts[1].encoding, "base64");
    }

    #[test]
    fn single_part_message_is_section_one() {
        let parts = body_parts(&body_part(
            "text",
            "plain",
            None,
            42,
            imap_proto::types::ContentEncoding::SevenBit,
        ));
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].section, "1");
    }

    #[test]
    fn matches_attachment_by_name() {
        let parts = body_parts(&BodyStructure::Multipart {
            common: imap_proto::types::BodyContentCommon {
                ty: imap_proto::types::ContentType {
                    ty: "multipart",
                    subtype: "mixed",
                    params: None,
                },
                disposition: None,
                language: None,
                location: None,
            },
            bodies: vec![
                body_part("text", "plain", None, 10, imap_proto::types::ContentEncoding::SevenBit),
                body_part(
                    "image",
                    "jpeg",
                    Some("photo.jpg"),
                    3000,
                    imap_proto::types::ContentEncoding::Base64,
                ),
            ],
            extension: None,
        });
        let matched = match_part(&parts, &attachment("photo.jpg", "image/jpeg", 2250)).unwrap();
        assert_eq!(matched.section, "2");
    }

    #[test]
    fn duplicate_names_pick_closest_octets() {
        let parts = body_parts(&BodyStructure::Multipart {
            common: imap_proto::types::BodyContentCommon {
                ty: imap_proto::types::ContentType {
                    ty: "multipart",
                    subtype: "mixed",
                    params: None,
                },
                disposition: None,
                language: None,
                location: None,
            },
            bodies: vec![
                body_part(
                    "text",
                    "plain",
                    Some("log.txt"),
                    100,
                    imap_proto::types::ContentEncoding::SevenBit,
                ),
                body_part(
                    "text",
                    "plain",
                    Some("log.txt"),
                    9000,
                    imap_proto::types::ContentEncoding::SevenBit,
                ),
            ],
            extension: None,
        });
        let small = match_part(&parts, &attachment("log.txt", "text/plain", 90)).unwrap();
        assert_eq!(small.section, "1");
        let big = match_part(&parts, &attachment("log.txt", "text/plain", 8900)).unwrap();
        assert_eq!(big.section, "2");
    }

    #[test]
    fn unmatched_name_falls_back_to_unique_mime() {
        let parts = body_parts(&BodyStructure::Multipart {
            common: imap_proto::types::BodyContentCommon {
                ty: imap_proto::types::ContentType {
                    ty: "multipart",
                    subtype: "mixed",
                    params: None,
                },
                disposition: None,
                language: None,
                location: None,
            },
            bodies: vec![
                body_part("text", "plain", None, 10, imap_proto::types::ContentEncoding::SevenBit),
                body_part(
                    "application",
                    "zip",
                    Some("=?UTF-8?B?5Y6L57yp5YyFLnppcA==?="),
                    2048,
                    imap_proto::types::ContentEncoding::Base64,
                ),
            ],
            extension: None,
        });
        // 名称对不上，但 zip 只有一个，仍能定位。
        let matched = match_part(&parts, &attachment("别的名字.zip", "application/zip", 1500)).unwrap();
        assert_eq!(matched.section, "2");
    }

    #[test]
    fn decodes_encoded_word_file_name() {
        assert_eq!(decode_param("=?UTF-8?B?5Lit5paH?="), "中文");
        assert_eq!(decode_param("plain.pdf"), "plain.pdf");
    }

    #[test]
    fn draft_message_id_is_stable_per_account_and_draft() {
        let first = draft_message_id("peng.zhiqiang@yuexiu-finance.com", "d1723");
        assert_eq!(first, "<peng.zhiqiang.d1723@draft.yx>");
        // 同一账号同一草稿必须稳定，否则重复推送会留下多份。
        assert_eq!(
            first,
            draft_message_id("peng.zhiqiang@yuexiu-finance.com", "d1723")
        );
        assert_ne!(first, draft_message_id("other@yuexiu-finance.com", "d1723"));
    }

    #[test]
    fn splits_draft_addresses_on_all_separators() {
        assert_eq!(
            split_addresses(" a@b.c, d@e.f；g@h.i ;; "),
            vec!["a@b.c", "d@e.f", "g@h.i"]
        );
        assert!(split_addresses("   ").is_empty());
    }

    #[test]
    fn bcc_is_dropped_when_sending_but_kept_in_draft() {
        let request = SendRequest {
            account: MailAccount {
                email: "me@example.com".into(),
                username: "me@example.com".into(),
                host: "mail.example.com".into(),
                imap_port: 993,
                smtp_port: 465,
            },
            password: None,
            to: vec!["you@example.com".into()],
            cc: vec![],
            bcc: vec!["hidden@example.com".into()],
            subject: "密送".into(),
            body: "body".into(),
            html: false,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let sent = String::from_utf8_lossy(&build_message(&request).unwrap().formatted()).to_string();
        assert!(!sent.to_ascii_lowercase().contains("\r\nbcc:"), "{sent}");
        let draft_id = draft_message_id("me@example.com", "d-bcc");
        let draft = String::from_utf8(
            build_message_with_id(&request, Some(draft_id))
                .unwrap()
                .formatted(),
        )
        .unwrap();
        assert!(draft.to_ascii_lowercase().contains("\r\nbcc: hidden@example.com"), "{draft}");
    }

    #[test]
    fn draft_message_carries_fixed_message_id() {
        let request = SendRequest {
            account: MailAccount {
                email: "me@example.com".into(),
                username: "me@example.com".into(),
                host: "mail.example.com".into(),
                imap_port: 993,
                smtp_port: 465,
            },
            password: None,
            to: vec!["you@example.com".into()],
            cc: vec![],
            bcc: vec![],
            subject: "草稿".into(),
            body: "body".into(),
            html: false,
            in_reply_to: None,
            references: vec![],
            attachments: vec![],
        };
        let message_id = draft_message_id("me@example.com", "d1");
        let raw = String::from_utf8(
            build_message_with_id(&request, Some(message_id.clone()))
                .unwrap()
                .formatted(),
        )
        .unwrap();
        assert!(raw.contains(&format!("Message-ID: {message_id}")), "{raw}");
    }
}
