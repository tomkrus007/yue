//! 邮件本地缓存（独立 `mail.db`）。
//!
//! 与 `yx.db` 分开（见 `doc/Coremail接入路线决策.md` §4）：邮件数据量、清理策略和
//! 迁移节奏都与 IM 不同，混在一个库里会让两边升级互相牵连。
//!
//! 只存列表头、正文与同步游标；不做 SQL 直通，前端一律走命令。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::mail::{html_to_text, is_hidden_mailbox, MailBody, MessagePage, MessageSummary};
use crate::mail_rules::{MailRule, MailRuleCondition};

#[derive(Clone)]
pub struct MailDb {
    conn: Arc<Mutex<Connection>>,
    sync_lock: Arc<Mutex<()>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxUnread {
    pub mailbox: String,
    pub unread: u32,
}

/// 跨文件夹会话查询的一行：邮件本体 + 所在文件夹。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailThreadItem {
    pub mailbox: String,
    pub message: MessageSummary,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailDraft {
    pub id: String,
    pub to: String,
    pub cc: String,
    pub bcc: String,
    pub subject: String,
    /// `html` 为 true 时是 HTML 源码，否则是纯文本。
    pub body: String,
    pub html: bool,
    /// 本地附件路径（草稿只记路径，不复制文件）。
    pub attachments: Vec<String>,
    /// 回复时带上的线程头，续写草稿后仍能正确串会话。
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub updated_at: i64,
    /// 显式「保存到服务器」后记下的服务端位置；没推过就是 `None`。
    pub server_uid: Option<u32>,
    pub server_mailbox: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftInput {
    pub id: Option<String>,
    pub to: String,
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    pub subject: String,
    /// `html` 为 true 时是 HTML 源码，否则是纯文本。
    pub body: String,
    #[serde(default)]
    pub html: bool,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
}

/// 离线发件队列的一条待发邮件。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItem {
    pub id: String,
    pub to: String,
    pub cc: String,
    pub bcc: String,
    pub subject: String,
    /// `html` 为 true 时是 HTML 源码，否则是纯文本。
    pub body: String,
    pub html: bool,
    pub attachments: Vec<String>,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    /// 最近一次重试失败的原因；还没试过就是空串。
    pub error: String,
    pub attempts: i64,
    pub created_at: i64,
}

/// 全局搜索命中的一封邮件（邮件头 / 已缓存正文 / 归档 / 草稿 / 待发送）。
///
/// `kind`：`mail` 普通邮件，`archive` 本地归档，`draft` 草稿，`outbox` 待发送。
/// 归档的 `uid` 是归档表自增 id，与普通 IMAP UID 不混用。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSearchHit {
    pub kind: String,
    pub mailbox: String,
    pub uid: u32,
    /// 草稿 / 待发送条目的本地 id；普通邮件为空串。
    pub id: String,
    pub subject: String,
    pub from: String,
    pub from_name: String,
    pub date: Option<String>,
    pub snippet: String,
    pub seen: bool,
}

/// 规则的写入参数：没带 `id` 时由 Rust 生成。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRuleInput {
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_match_mode")]
    pub match_mode: String,
    #[serde(default)]
    pub conditions: Vec<MailRuleCondition>,
    pub action: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub mark_read: bool,
}

fn default_true() -> bool {
    true
}

fn default_match_mode() -> String {
    "all".into()
}

/// 写入本地归档的一封完整邮件（原文保存，服务端删除后仍可离线读）。
pub struct ArchiveEntry {
    pub mailbox: String,
    pub uid: u32,
    pub subject: String,
    pub from: String,
    pub from_name: String,
    pub date: Option<String>,
    pub flags: Vec<String>,
    pub seen: bool,
    pub thread_id: Option<String>,
    pub threaded: bool,
    pub thread_index: Option<String>,
    pub raw: Vec<u8>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxInput {
    pub to: String,
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    pub subject: String,
    /// `html` 为 true 时是 HTML 源码，否则是纯文本。
    pub body: String,
    #[serde(default)]
    pub html: bool,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    Ok(dir.join("mail.db"))
}

impl MailDb {
    pub fn open(app: &AppHandle) -> Result<Self, String> {
        let path = database_path(app)?;
        let conn = Connection::open(&path).map_err(|e| format!("打开邮件库失败：{e}"))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("初始化邮件库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            sync_lock: Arc::new(Mutex::new(())),
        })
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开内存库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            sync_lock: Arc::new(Mutex::new(())),
        })
    }

    /// 测试用：按文件路径打开，验证重启后数据仍在。
    #[cfg(test)]
    pub(crate) fn from_path(path: &std::path::Path) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| format!("打开邮件库失败：{e}"))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("初始化邮件库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            sync_lock: Arc::new(Mutex::new(())),
        })
    }

    /// 串行执行「读服务端旗标 → 写缓存」与「改服务端旗标 → 写缓存」两条链路：
    /// 避免后台轮询和手动补跑同时对同一封邮件执行规则，也避免同步拿到的旧 FLAGS
    /// 把用户刚点开/刚标记的已读状态覆盖回未读（角标清不掉）。
    pub(crate) fn lock_sync(&self) -> Result<std::sync::MutexGuard<'_, ()>, String> {
        self.sync_lock.lock().map_err(|_| "邮件同步不可用".to_string())
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn.lock().map_err(|_| "邮件库不可用".to_string())
    }

    pub fn page(
        &self,
        account_id: &str,
        mailbox: &str,
        offset: u32,
        limit: u32,
    ) -> Result<MessagePage, String> {
        let conn = self.conn()?;
        let total: i64 = conn
            .query_row(
                "SELECT count(*) FROM mail_messages WHERE account_id = ?1 AND mailbox = ?2",
                params![account_id, mailbox],
                |row| row.get(0),
            )
            .map_err(|e| format!("统计邮件失败：{e}"))?;
        let mut statement = conn
            .prepare(
                "SELECT uid, subject, from_addr, from_name, date, flags, seen, thread_id, threaded, thread_index
                 FROM mail_messages
                 WHERE account_id = ?1 AND mailbox = ?2
                 ORDER BY uid DESC LIMIT ?3 OFFSET ?4",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        let items = statement
            .query_map(
                params![account_id, mailbox, limit as i64, offset as i64],
                summary_from_row,
            )
            .map_err(|e| format!("读取邮件失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取邮件失败：{e}"))?;
        Ok(MessagePage {
            total: total as u32,
            items,
        })
    }

    /// 同一会话在其它文件夹/其它页的缓存邮件（按会话键跨库查询）。
    ///
    /// 只查已缓存的邮件：没同步过的文件夹不会出现在这里，跨文件夹结果
    /// 因此是「已见过的」那一部分，调用方按 `mailbox + uid` 去重。
    pub fn thread_items(
        &self,
        account_id: &str,
        thread_ids: &[String],
        thread_indexes: &[String],
        limit: u32,
    ) -> Result<Vec<MailThreadItem>, String> {
        let mut clauses: Vec<String> = Vec::new();
        let mut values: Vec<String> = vec![account_id.to_string()];
        if !thread_ids.is_empty() {
            let marks = placeholders(thread_ids.len(), values.len() + 1);
            clauses.push(format!("thread_id IN ({marks})"));
            values.extend(thread_ids.iter().cloned());
        }
        if !thread_indexes.is_empty() {
            let marks = placeholders(thread_indexes.len(), values.len() + 1);
            clauses.push(format!("(thread_index != '' AND thread_index IN ({marks}))"));
            values.extend(thread_indexes.iter().cloned());
        }
        if clauses.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT uid, subject, from_addr, from_name, date, flags, seen, thread_id, threaded, thread_index, mailbox
             FROM mail_messages
             WHERE account_id = ?1 AND ({})
             ORDER BY COALESCE(date, '') DESC, uid DESC
             LIMIT ?{}",
            clauses.join(" OR "),
            values.len() + 1
        );
        values.push((limit.clamp(1, 500) as i64).to_string());
        let conn = self.conn()?;
        let mut statement = conn.prepare(&sql).map_err(|e| format!("准备查询失败：{e}"))?;
        statement
            .query_map(rusqlite::params_from_iter(values.iter()), |row| {
                Ok(MailThreadItem {
                    message: summary_from_row(row)?,
                    mailbox: row.get(10)?,
                })
            })
            .map_err(|e| format!("读取会话邮件失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取会话邮件失败：{e}"))
    }

    pub fn upsert_summaries(
        &self,
        account_id: &str,
        mailbox: &str,
        uidvalidity: u32,
        items: &[MessageSummary],
    ) -> Result<(), String> {
        if items.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction().map_err(|e| format!("写邮件失败：{e}"))?;
        {
            let mut statement = tx
                .prepare(
                    "INSERT INTO mail_messages
                       (account_id, mailbox, uid, uidvalidity, subject, from_addr, from_name, date, flags, seen, thread_id, threaded, thread_index)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                     ON CONFLICT(account_id, mailbox, uid) DO UPDATE SET
                       uidvalidity = excluded.uidvalidity,
                       subject = excluded.subject,
                       from_addr = excluded.from_addr,
                       from_name = excluded.from_name,
                       date = excluded.date,
                       flags = excluded.flags,
                       seen = excluded.seen,
                       thread_id = excluded.thread_id,
                       threaded = excluded.threaded,
                       thread_index = excluded.thread_index",
                )
                .map_err(|e| format!("准备写入失败：{e}"))?;
            for item in items {
                // 没有 Message-ID 的邮件（少数老邮件/异常邮件）用自身 uid 占位，
                // 否则 thread_id 永远为空，每轮同步都会重复回填。
                let thread_id = item
                    .thread_id
                    .as_deref()
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("uid:{}", item.uid));
                statement
                    .execute(params![
                        account_id,
                        mailbox,
                        item.uid as i64,
                        uidvalidity as i64,
                        item.subject,
                        item.from,
                        item.from_name,
                        item.date,
                        item.flags.join(","),
                        if item.seen { 1 } else { 0 },
                        thread_id,
                        if item.threaded { 1 } else { 0 },
                        item.thread_index.as_deref().unwrap_or(""),
                    ])
                    .map_err(|e| format!("写邮件失败：{e}"))?;
            }
        }
        tx.commit().map_err(|e| format!("写邮件失败：{e}"))
    }

    /// 会话根为空的行（v5 之前写入的缓存），用于同步时回填。
    pub fn stale_thread_uids(
        &self,
        account_id: &str,
        mailbox: &str,
        limit: u32,
    ) -> Result<Vec<u32>, String> {
        let conn = self.conn()?;
        let mut statement = conn
            .prepare(
                "SELECT uid FROM mail_messages
                 WHERE account_id = ?1 AND mailbox = ?2 AND thread_id = ''
                 ORDER BY uid DESC LIMIT ?3",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        statement
            .query_map(params![account_id, mailbox, limit as i64], |row| {
                row.get::<_, i64>(0).map(|uid| uid as u32)
            })
            .map_err(|e| format!("查询待补会话失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("查询待补会话失败：{e}"))
    }

    /// 把取不到头部（例如服务端已删除但缓存还在）的邮件标成 uid 占位，
    /// 避免它每次同步都卡住回填批次。
    pub fn mark_thread_placeholder(
        &self,
        account_id: &str,
        mailbox: &str,
        uid: u32,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE mail_messages SET thread_id = ?3
             WHERE account_id = ?1 AND mailbox = ?2 AND uid = ?4 AND thread_id = ''",
            params![account_id, mailbox, format!("uid:{uid}"), uid as i64],
        )
        .map(|_| ())
        .map_err(|e| format!("更新会话根失败：{e}"))
    }

    pub fn unread(&self, account_id: &str) -> Result<Vec<MailboxUnread>, String> {
        let conn = self.conn()?;
        let mut statement = conn
            .prepare(
                "SELECT mailbox, count(*) FROM mail_messages
                 WHERE account_id = ?1 AND seen = 0 GROUP BY mailbox",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        let rows = statement
            .query_map(params![account_id], |row| {
                Ok(MailboxUnread {
                    mailbox: row.get(0)?,
                    unread: row.get(1)?,
                })
            })
            .map_err(|e| format!("统计未读失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("统计未读失败：{e}"))?;
        // 界面上被隐藏的系统文件夹（同步问题、发件箱、Virus Items 等）不计入角标，
        // 否则用户看得到未读数却找不到能打开的文件夹。
        Ok(rows
            .into_iter()
            .filter(|row| !is_hidden_mailbox(&row.mailbox))
            .collect())
    }

    /// 整个文件夹一键已读（服务端 `\Seen` 由调用方先改完，这里只回写缓存）。
    pub fn mark_all_seen(&self, account_id: &str, mailbox: &str) -> Result<u32, String> {
        let conn = self.conn()?;
        let changed = conn
            .execute(
                "UPDATE mail_messages SET seen = 1
                 WHERE account_id = ?1 AND mailbox = ?2 AND seen = 0",
                params![account_id, mailbox],
            )
            .map_err(|e| format!("批量标记已读失败：{e}"))?;
        Ok(changed as u32)
    }

    pub fn mark_seen(
        &self,
        account_id: &str,
        mailbox: &str,
        uid: u32,
        seen: bool,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE mail_messages SET seen = ?4 WHERE account_id = ?1 AND mailbox = ?2 AND uid = ?3",
            params![account_id, mailbox, uid as i64, if seen { 1i64 } else { 0i64 }],
        )
        .map(|_| ())
        .map_err(|e| format!("更新已读失败：{e}"))
    }

    /// 记录当前垃圾箱 UID 的首次发现时间，并返回已超过保留期的 UID。
    pub fn expired_trash_uids(
        &self,
        account_id: &str,
        mailbox: &str,
        uid_validity: u32,
        uids: &std::collections::HashSet<u32>,
        now: i64,
        cutoff: i64,
    ) -> Result<Vec<u32>, String> {
        let conn = self.conn()?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM mail_trash_age WHERE account_id = ?1
             AND (mailbox != ?2 OR uid_validity != ?3)",
            params![account_id, mailbox, uid_validity],
        )
        .map_err(|e| e.to_string())?;
        let mut expired = Vec::new();
        {
            let mut insert = tx
                .prepare_cached("INSERT OR IGNORE INTO mail_trash_age VALUES (?1, ?2, ?3, ?4, ?5)")
                .map_err(|e| e.to_string())?;
            let mut remove = tx
                .prepare_cached("DELETE FROM mail_trash_age WHERE account_id = ?1 AND uid = ?2")
                .map_err(|e| e.to_string())?;
            let mut query = tx
                .prepare_cached("SELECT uid, first_seen FROM mail_trash_age WHERE account_id = ?1")
                .map_err(|e| e.to_string())?;
            for uid in uids {
                insert
                    .execute(params![account_id, mailbox, uid_validity, uid, now])
                    .map_err(|e| e.to_string())?;
            }
            let rows = query
                .query_map([account_id], |row| {
                    Ok((row.get::<_, u32>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(|e| e.to_string())?;
            let mut missing = Vec::new();
            for row in rows {
                let (uid, first_seen) = row.map_err(|e| e.to_string())?;
                if !uids.contains(&uid) {
                    missing.push(uid);
                } else if first_seen <= cutoff {
                    expired.push(uid);
                }
            }
            for uid in missing {
                remove
                    .execute(params![account_id, uid])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(expired)
    }

    /// 邮件从本地缓存移除（服务端移动或删除后调用）。
    ///
    /// 目标文件夹的新 UID 由服务端重新分配，所以这里只删源文件夹的行；
    /// 目标文件夹靠下一次 `mail_sync` 拉回。
    pub fn remove_messages(
        &self,
        account_id: &str,
        mailbox: &str,
        uids: &[u32],
    ) -> Result<(), String> {
        if uids.is_empty() {
            return Ok(());
        }
        let marks = placeholders(uids.len(), 3);
        let mut values: Vec<String> = vec![account_id.to_string(), mailbox.to_string()];
        values.extend(uids.iter().map(u32::to_string));
        let conn = self.conn()?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("开启事务失败：{e}"))?;
        for table in ["mail_messages", "mail_bodies"] {
            tx.execute(
                &format!(
                    "DELETE FROM {table} WHERE account_id = ?1 AND mailbox = ?2 AND uid IN ({marks})"
                ),
                rusqlite::params_from_iter(values.iter()),
            )
            .map_err(|e| format!("删除缓存邮件失败：{e}"))?;
        }
        tx.commit().map_err(|e| format!("提交删除失败：{e}"))
    }

    pub fn body(&self, account_id: &str, mailbox: &str, uid: u32) -> Result<Option<MailBody>, String> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT uid, subject, from_addr, from_name, to_addr, cc_addr, date, text, html, attachments, message_id, refs, calendar
             FROM mail_bodies WHERE account_id = ?1 AND mailbox = ?2 AND uid = ?3",
            params![account_id, mailbox, uid as i64],
            |row| {
                let attachments_json: String = row.get(9)?;
                let refs_json: String = row.get(11)?;
                let calendar_json: String = row.get(12)?;
                Ok(MailBody {
                    uid: row.get(0)?,
                    subject: row.get(1)?,
                    from: row.get(2)?,
                    from_name: row.get(3)?,
                    to: row.get(4)?,
                    cc: row.get(5)?,
                    date: row.get(6)?,
                    text: row.get(7)?,
                    html: row.get(8)?,
                    attachments: serde_json::from_str(&attachments_json).unwrap_or_default(),
                    message_id: row.get(10)?,
                    references: serde_json::from_str(&refs_json).unwrap_or_default(),
                    calendar: if calendar_json.is_empty() || calendar_json == "null" {
                        None
                    } else {
                        serde_json::from_str(&calendar_json).ok()
                    },
                })
            },
        )
        .optional()
        .map_err(|e| format!("读取正文失败：{e}"))
    }

    pub fn save_body(&self, account_id: &str, mailbox: &str, body: &MailBody) -> Result<(), String> {
        let conn = self.conn()?;
        let attachments = serde_json::to_string(&body.attachments).unwrap_or_else(|_| "[]".into());
        let calendar = serde_json::to_string(&body.calendar).unwrap_or_else(|_| "null".into());
        conn.execute(
            "INSERT INTO mail_bodies
               (account_id, mailbox, uid, subject, from_addr, from_name, to_addr, cc_addr, date, text, html, attachments, message_id, refs, calendar, cached_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT(account_id, mailbox, uid) DO UPDATE SET
               subject = excluded.subject, from_addr = excluded.from_addr, from_name = excluded.from_name,
               to_addr = excluded.to_addr, cc_addr = excluded.cc_addr, date = excluded.date,
               text = excluded.text, html = excluded.html, attachments = excluded.attachments,
               message_id = excluded.message_id, refs = excluded.refs, calendar = excluded.calendar,
               cached_at = excluded.cached_at",
            params![
                account_id,
                mailbox,
                body.uid as i64,
                body.subject,
                body.from,
                body.from_name,
                body.to,
                body.cc,
                body.date,
                body.text,
                body.html,
                attachments,
                body.message_id,
                serde_json::to_string(&body.references).unwrap_or_else(|_| "[]".into()),
                calendar,
                now(),
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("缓存正文失败：{e}"))
    }

    /// 本地邮件搜索：邮件头、已缓存正文、附件名、归档、草稿与待发送。
    ///
    /// 只查本地库，不联网；覆盖范围取决于同步与打开过的邮件。结果按日期倒序，
    /// 邮件头与正文命中会按 `mailbox + uid` 合并，正文命中补上片段。
    pub fn search(
        &self,
        account_id: &str,
        keyword: &str,
        limit: u32,
    ) -> Result<Vec<MailSearchHit>, String> {
        let keyword = keyword.trim();
        if keyword.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 50) as usize;
        let query_limit = (limit * 2) as i64;
        let conn = self.conn()?;
        let mut hits: Vec<MailSearchHit> = Vec::new();

        // 已缓存邮件头（所有文件夹）。
        {
            let mut statement = conn
                .prepare(
                    "SELECT mailbox, uid, subject, from_addr, from_name, date, seen
                       FROM mail_messages
                      WHERE account_id = ?1
                        AND (instr(lower(subject), lower(?2)) > 0
                          OR instr(lower(from_addr), lower(?2)) > 0
                          OR instr(lower(from_name), lower(?2)) > 0)
                      ORDER BY COALESCE(date, '') DESC, uid DESC
                      LIMIT ?3",
                )
                .map_err(|e| format!("准备邮件搜索失败：{e}"))?;
            let rows = statement
                .query_map(params![account_id, keyword, query_limit], |row| {
                    Ok(MailSearchHit {
                        kind: "mail".into(),
                        mailbox: row.get(0)?,
                        uid: row.get(1)?,
                        id: String::new(),
                        subject: row.get(2)?,
                        from: row.get(3)?,
                        from_name: row.get(4)?,
                        date: row.get(5)?,
                        snippet: String::new(),
                        seen: row.get::<_, i64>(6)? != 0,
                    })
                })
                .map_err(|e| format!("搜索邮件失败：{e}"))?;
            for row in rows {
                hits.push(row.map_err(|e| format!("读取搜索结果失败：{e}"))?);
            }
        }

        // 已打开过的正文与附件名。正文行可能比邮件头更新，命中后补片段。
        {
            let mut statement = conn
                .prepare(
                    "SELECT mailbox, uid, subject, from_addr, from_name, date, text, html,
                            attachments
                       FROM mail_bodies
                      WHERE account_id = ?1
                        AND (instr(lower(subject), lower(?2)) > 0
                          OR instr(lower(from_addr), lower(?2)) > 0
                          OR instr(lower(from_name), lower(?2)) > 0
                          OR instr(lower(to_addr), lower(?2)) > 0
                          OR instr(lower(cc_addr), lower(?2)) > 0
                          OR instr(lower(COALESCE(text, '')), lower(?2)) > 0
                          OR instr(lower(COALESCE(html, '')), lower(?2)) > 0
                          OR instr(lower(attachments), lower(?2)) > 0)
                      ORDER BY COALESCE(date, '') DESC, uid DESC
                      LIMIT ?3",
                )
                .map_err(|e| format!("准备正文搜索失败：{e}"))?;
            let rows = statement
                .query_map(params![account_id, keyword, query_limit], |row| {
                    let text: Option<String> = row.get(6)?;
                    let html: Option<String> = row.get(7)?;
                    let mailbox: String = row.get(0)?;
                    let uid: u32 = row.get(1)?;
                    Ok(MailSearchHit {
                        kind: "mail".into(),
                        mailbox,
                        uid,
                        id: String::new(),
                        subject: row.get(2)?,
                        from: row.get(3)?,
                        from_name: row.get(4)?,
                        date: row.get(5)?,
                        snippet: body_snippet(&text, &html, keyword),
                        seen: false,
                    })
                })
                .map_err(|e| format!("搜索邮件正文失败：{e}"))?;
            for row in rows {
                let hit = row.map_err(|e| format!("读取正文搜索结果失败：{e}"))?;
                if let Some(existing) = hits
                    .iter_mut()
                    .find(|item| item.mailbox == hit.mailbox && item.uid == hit.uid)
                {
                    if existing.snippet.is_empty() {
                        existing.snippet = hit.snippet;
                    }
                } else {
                    hits.push(hit);
                }
            }
        }

        // 本地归档：`uid` 列存的是归档表自增 id，打开时走归档正文接口。
        {
            let mut statement = conn
                .prepare(
                    "SELECT id, subject, from_addr, from_name, date, seen
                       FROM mail_archive
                      WHERE account_id = ?1
                        AND (instr(lower(subject), lower(?2)) > 0
                          OR instr(lower(from_addr), lower(?2)) > 0
                          OR instr(lower(from_name), lower(?2)) > 0)
                      ORDER BY COALESCE(date, '') DESC, id DESC
                      LIMIT ?3",
                )
                .map_err(|e| format!("准备归档搜索失败：{e}"))?;
            let rows = statement
                .query_map(params![account_id, keyword, query_limit], |row| {
                    Ok(MailSearchHit {
                        kind: "archive".into(),
                        mailbox: "__local_archive__".into(),
                        uid: row.get(0)?,
                        id: String::new(),
                        subject: row.get(1)?,
                        from: row.get(2)?,
                        from_name: row.get(3)?,
                        date: row.get(4)?,
                        snippet: String::new(),
                        seen: row.get::<_, i64>(5)? != 0,
                    })
                })
                .map_err(|e| format!("搜索归档失败：{e}"))?;
            for row in rows {
                hits.push(row.map_err(|e| format!("读取归档搜索结果失败：{e}"))?);
            }
        }

        // 草稿。
        {
            let mut statement = conn
                .prepare(
                    "SELECT id, to_addr, subject, body, html, updated_at
                       FROM mail_drafts
                      WHERE account_id = ?1
                        AND (instr(lower(subject), lower(?2)) > 0
                          OR instr(lower(to_addr), lower(?2)) > 0
                          OR instr(lower(cc_addr), lower(?2)) > 0
                          OR instr(lower(body), lower(?2)) > 0)
                      ORDER BY updated_at DESC
                      LIMIT ?3",
                )
                .map_err(|e| format!("准备草稿搜索失败：{e}"))?;
            let rows = statement
                .query_map(params![account_id, keyword, query_limit], |row| {
                    let body: String = row.get(3)?;
                    let html: i64 = row.get(4)?;
                    let updated_at: i64 = row.get(5)?;
                    Ok(MailSearchHit {
                        kind: "draft".into(),
                        mailbox: String::new(),
                        uid: 0,
                        id: row.get(0)?,
                        subject: row.get(2)?,
                        from: row.get(1)?,
                        from_name: "草稿".into(),
                        date: millis_date(updated_at),
                        snippet: draft_snippet(&body, html != 0, keyword),
                        seen: true,
                    })
                })
                .map_err(|e| format!("搜索草稿失败：{e}"))?;
            for row in rows {
                hits.push(row.map_err(|e| format!("读取草稿搜索结果失败：{e}"))?);
            }
        }

        // 离线发件队列。
        {
            let mut statement = conn
                .prepare(
                    "SELECT id, to_addr, subject, body, html, created_at
                       FROM mail_outbox
                      WHERE account_id = ?1
                        AND (instr(lower(subject), lower(?2)) > 0
                          OR instr(lower(to_addr), lower(?2)) > 0
                          OR instr(lower(cc_addr), lower(?2)) > 0
                          OR instr(lower(body), lower(?2)) > 0)
                      ORDER BY created_at DESC
                      LIMIT ?3",
                )
                .map_err(|e| format!("准备待发送搜索失败：{e}"))?;
            let rows = statement
                .query_map(params![account_id, keyword, query_limit], |row| {
                    let body: String = row.get(3)?;
                    let html: i64 = row.get(4)?;
                    let created_at: i64 = row.get(5)?;
                    Ok(MailSearchHit {
                        kind: "outbox".into(),
                        mailbox: String::new(),
                        uid: 0,
                        id: row.get(0)?,
                        subject: row.get(2)?,
                        from: row.get(1)?,
                        from_name: "待发送".into(),
                        date: millis_date(created_at),
                        snippet: draft_snippet(&body, html != 0, keyword),
                        seen: true,
                    })
                })
                .map_err(|e| format!("搜索待发送失败：{e}"))?;
            for row in rows {
                hits.push(row.map_err(|e| format!("读取待发送搜索结果失败：{e}"))?);
            }
        }

        hits.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| b.uid.cmp(&a.uid)));
        hits.truncate(limit);
        Ok(hits)
    }

    /* ---------------- 邮件规则 ---------------- */

    pub fn rules(&self, account_id: &str) -> Result<Vec<MailRule>, String> {
        let conn = self.conn()?;
        let mut statement = conn
            .prepare(
                "SELECT id, name, enabled, match_mode, conditions, action, target, mark_read
                 FROM mail_rules WHERE account_id = ?1
                 ORDER BY position ASC, id ASC",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        statement
            .query_map(params![account_id], |row| {
                let conditions: String = row.get(4)?;
                Ok(MailRule {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    enabled: row.get::<_, i64>(2)? != 0,
                    match_mode: row.get(3)?,
                    conditions: serde_json::from_str(&conditions).unwrap_or_default(),
                    action: row.get(5)?,
                    target: row.get(6)?,
                    mark_read: row.get::<_, i64>(7)? != 0,
                })
            })
            .map_err(|e| format!("读取规则失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取规则失败：{e}"))
    }

    /// 有 `id` 就更新，没有就追加到末尾。返回规则 id。
    pub fn save_rule(&self, account_id: &str, input: &MailRuleInput) -> Result<String, String> {
        let conn = self.conn()?;
        // 毫秒级时间戳在同一毫秒内连续建两条规则会撞 id，拼一个进程内自增序号。
        static RULE_SEQ: AtomicU64 = AtomicU64::new(0);
        let id = input
            .id
            .clone()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "r{}{}",
                    now_millis(),
                    RULE_SEQ.fetch_add(1, Ordering::Relaxed)
                )
            });
        let position: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM mail_rules WHERE account_id = ?1",
                params![account_id],
                |row| row.get(0),
            )
            .map_err(|e| format!("读取规则顺序失败：{e}"))?;
        let conditions =
            serde_json::to_string(&input.conditions).unwrap_or_else(|_| "[]".into());
        conn.execute(
            "INSERT INTO mail_rules
               (account_id, id, name, enabled, position, match_mode, conditions, action, target, mark_read)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(account_id, id) DO UPDATE SET
               name = excluded.name, enabled = excluded.enabled,
               match_mode = excluded.match_mode, conditions = excluded.conditions,
               action = excluded.action, target = excluded.target,
               mark_read = excluded.mark_read",
            params![
                account_id,
                id,
                input.name,
                if input.enabled { 1i64 } else { 0 },
                position,
                if input.match_mode.is_empty() {
                    "all"
                } else {
                    input.match_mode.as_str()
                },
                conditions,
                input.action,
                input.target,
                if input.mark_read { 1i64 } else { 0 },
            ],
        )
        .map_err(|e| format!("保存规则失败：{e}"))?;
        Ok(id)
    }

    pub fn delete_rule(&self, account_id: &str, id: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "DELETE FROM mail_rules WHERE account_id = ?1 AND id = ?2",
            params![account_id, id],
        )
        .map(|_| ())
        .map_err(|e| format!("删除规则失败：{e}"))
    }

    /* ---------------- 本地归档 ---------------- */

    /// 归档一封：同一账号 + 原文件夹 + 原 UID 只保留一行（重试不会产生副本）。
    /// 返回本地归档主键（列表里当 uid 用）。
    pub fn archive_add(&self, account_id: &str, entry: &ArchiveEntry) -> Result<i64, String> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO mail_archive
               (account_id, mailbox, uid, subject, from_addr, from_name, date, flags, seen,
                thread_id, threaded, thread_index, size, raw, archived_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(account_id, mailbox, uid) DO UPDATE SET
               subject = excluded.subject, from_addr = excluded.from_addr,
               from_name = excluded.from_name, date = excluded.date, flags = excluded.flags,
               seen = excluded.seen, thread_id = excluded.thread_id,
               threaded = excluded.threaded, thread_index = excluded.thread_index,
               size = excluded.size, raw = excluded.raw, archived_at = excluded.archived_at",
            params![
                account_id,
                entry.mailbox,
                entry.uid as i64,
                entry.subject,
                entry.from,
                entry.from_name,
                entry.date,
                entry.flags.join(","),
                if entry.seen { 1i64 } else { 0 },
                entry.thread_id.as_deref().unwrap_or(""),
                if entry.threaded { 1i64 } else { 0 },
                entry.thread_index.as_deref().unwrap_or(""),
                entry.raw.len() as i64,
                entry.raw,
                now(),
            ],
        )
        .map_err(|e| format!("写入本地归档失败：{e}"))?;
        conn.query_row(
            "SELECT id FROM mail_archive WHERE account_id = ?1 AND mailbox = ?2 AND uid = ?3",
            params![account_id, entry.mailbox, entry.uid as i64],
            |row| row.get(0),
        )
        .map_err(|e| format!("读取归档主键失败：{e}"))
    }

    pub fn archive_page(
        &self,
        account_id: &str,
        offset: u32,
        limit: u32,
    ) -> Result<MessagePage, String> {
        let conn = self.conn()?;
        let total: i64 = conn
            .query_row(
                "SELECT count(*) FROM mail_archive WHERE account_id = ?1",
                params![account_id],
                |row| row.get(0),
            )
            .map_err(|e| format!("统计归档失败：{e}"))?;
        let mut statement = conn
            .prepare(
                "SELECT id, subject, from_addr, from_name, date, flags, seen,
                        thread_id, threaded, thread_index
                 FROM mail_archive WHERE account_id = ?1
                 ORDER BY archived_at DESC, id DESC LIMIT ?2 OFFSET ?3",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        let items = statement
            .query_map(params![account_id, limit as i64, offset as i64], |row| {
                let flags: String = row.get(5)?;
                let thread_id: String = row.get(7)?;
                let thread_index: String = row.get(9)?;
                Ok(MessageSummary {
                    uid: row.get::<_, i64>(0)? as u32,
                    subject: row.get(1)?,
                    from: row.get(2)?,
                    from_name: row.get(3)?,
                    date: row.get(4)?,
                    flags: flags
                        .split(',')
                        .filter(|flag| !flag.is_empty())
                        .map(str::to_string)
                        .collect(),
                    seen: row.get::<_, i64>(6)? != 0,
                    thread_id: if thread_id.is_empty() {
                        None
                    } else {
                        Some(thread_id)
                    },
                    threaded: row.get::<_, i64>(8)? != 0,
                    thread_index: if thread_index.is_empty() {
                        None
                    } else {
                        Some(thread_index)
                    },
                })
            })
            .map_err(|e| format!("读取归档失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取归档失败：{e}"))?;
        Ok(MessagePage {
            total: total as u32,
            items,
        })
    }

    pub fn archive_raw(&self, account_id: &str, id: u32) -> Result<Option<Vec<u8>>, String> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT raw FROM mail_archive WHERE account_id = ?1 AND id = ?2",
            params![account_id, id as i64],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()
        .map_err(|e| format!("读取归档原文失败：{e}"))
    }

    pub fn archive_delete(&self, account_id: &str, ids: &[u32]) -> Result<u32, String> {
        if ids.is_empty() {
            return Ok(0);
        }
        let marks = placeholders(ids.len(), 2);
        let mut values: Vec<String> = vec![account_id.to_string()];
        values.extend(ids.iter().map(u32::to_string));
        let conn = self.conn()?;
        let changed = conn
            .execute(
                &format!("DELETE FROM mail_archive WHERE account_id = ?1 AND id IN ({marks})"),
                rusqlite::params_from_iter(values.iter()),
            )
            .map_err(|e| format!("删除归档失败：{e}"))?;
        Ok(changed as u32)
    }

    pub fn sync_state(&self, account_id: &str, mailbox: &str) -> Result<Option<(u32, u32)>, String> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT uidvalidity, last_uid FROM mail_sync WHERE account_id = ?1 AND mailbox = ?2",
            params![account_id, mailbox],
            |row| Ok((row.get::<_, i64>(0)? as u32, row.get::<_, i64>(1)? as u32)),
        )
        .optional()
        .map_err(|e| format!("读取同步状态失败：{e}"))
    }

    pub fn set_sync_state(
        &self,
        account_id: &str,
        mailbox: &str,
        uidvalidity: u32,
        last_uid: u32,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO mail_sync (account_id, mailbox, uidvalidity, last_uid, synced_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(account_id, mailbox) DO UPDATE SET
               uidvalidity = excluded.uidvalidity, last_uid = excluded.last_uid, synced_at = excluded.synced_at",
            params![account_id, mailbox, uidvalidity as i64, last_uid as i64, now()],
        )
        .map(|_| ())
        .map_err(|e| format!("保存同步状态失败：{e}"))
    }

    /// UIDVALIDITY 变了（服务端重建过邮箱）就整体重来。
    pub fn clear_mailbox(&self, account_id: &str, mailbox: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "DELETE FROM mail_messages WHERE account_id = ?1 AND mailbox = ?2",
            params![account_id, mailbox],
        )
        .map_err(|e| format!("清理邮件缓存失败：{e}"))?;
        conn.execute(
            "DELETE FROM mail_bodies WHERE account_id = ?1 AND mailbox = ?2",
            params![account_id, mailbox],
        )
        .map_err(|e| format!("清理正文缓存失败：{e}"))?;
        conn.execute(
            "DELETE FROM mail_sync WHERE account_id = ?1 AND mailbox = ?2",
            params![account_id, mailbox],
        )
        .map(|_| ())
        .map_err(|e| format!("清理同步状态失败：{e}"))
    }

    /* ---------------- 草稿 ---------------- */

    pub fn drafts(&self, account_id: &str) -> Result<Vec<MailDraft>, String> {
        let conn = self.conn()?;
        let mut statement = conn
            .prepare(
                "SELECT id, to_addr, cc_addr, bcc_addr, subject, body, html, attachments, in_reply_to, refs, updated_at,
                        server_uid, server_mailbox
                 FROM mail_drafts WHERE account_id = ?1
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        statement
            .query_map(params![account_id], |row| {
                let attachments: String = row.get(7)?;
                let refs: String = row.get(9)?;
                Ok(MailDraft {
                    id: row.get(0)?,
                    to: row.get(1)?,
                    cc: row.get(2)?,
                    bcc: row.get(3)?,
                    subject: row.get(4)?,
                    body: row.get(5)?,
                    html: row.get::<_, i64>(6)? != 0,
                    attachments: serde_json::from_str(&attachments).unwrap_or_default(),
                    in_reply_to: row.get(8)?,
                    references: serde_json::from_str(&refs).unwrap_or_default(),
                    updated_at: row.get(10)?,
                    server_uid: row.get(11)?,
                    server_mailbox: row.get(12)?,
                })
            })
            .map_err(|e| format!("读取草稿失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取草稿失败：{e}"))
    }

    pub fn draft(&self, account_id: &str, id: &str) -> Result<Option<MailDraft>, String> {
        Ok(self
            .drafts(account_id)?
            .into_iter()
            .find(|draft| draft.id == id))
    }

    /// 有 `id` 就更新，没有就按时间戳生成新 id。返回草稿 id。
    pub fn save_draft(&self, account_id: &str, input: &DraftInput) -> Result<String, String> {
        let conn = self.conn()?;
        let id = input
            .id
            .clone()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| format!("d{}", now_millis()));
        let attachments = serde_json::to_string(&input.attachments).unwrap_or_else(|_| "[]".into());
        let references = serde_json::to_string(&input.references).unwrap_or_else(|_| "[]".into());
        conn.execute(
            "INSERT INTO mail_drafts
               (account_id, id, to_addr, cc_addr, bcc_addr, subject, body, html, attachments, in_reply_to, refs, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(account_id, id) DO UPDATE SET
               to_addr = excluded.to_addr, cc_addr = excluded.cc_addr,
               bcc_addr = excluded.bcc_addr,
               subject = excluded.subject, body = excluded.body,
               html = excluded.html,
               attachments = excluded.attachments, in_reply_to = excluded.in_reply_to,
               refs = excluded.refs, updated_at = excluded.updated_at",
            params![
                account_id,
                id,
                input.to,
                input.cc,
                input.bcc,
                input.subject,
                input.body,
                input.html,
                attachments,
                input.in_reply_to,
                references,
                now(),
            ],
        )
        .map_err(|e| format!("保存草稿失败：{e}"))?;
        Ok(id)
    }

    pub fn delete_draft(&self, account_id: &str, id: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "DELETE FROM mail_drafts WHERE account_id = ?1 AND id = ?2",
            params![account_id, id],
        )
        .map(|_| ())
        .map_err(|e| format!("删除草稿失败：{e}"))
    }

    /// 记下草稿在服务端的位置（显式推送成功后调用）。
    pub fn set_draft_server(
        &self,
        account_id: &str,
        id: &str,
        mailbox: &str,
        uid: u32,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE mail_drafts SET server_uid = ?3, server_mailbox = ?4
               WHERE account_id = ?1 AND id = ?2",
            params![account_id, id, uid, mailbox],
        )
        .map(|_| ())
        .map_err(|e| format!("记录草稿服务端位置失败：{e}"))
    }

    pub fn clear_draft_server(&self, account_id: &str, id: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE mail_drafts SET server_uid = NULL, server_mailbox = NULL
               WHERE account_id = ?1 AND id = ?2",
            params![account_id, id],
        )
        .map(|_| ())
        .map_err(|e| format!("清除草稿服务端位置失败：{e}"))
    }

    /* ---------------- 发件箱 ---------------- */

    pub fn outbox(&self, account_id: &str) -> Result<Vec<OutboxItem>, String> {
        let conn = self.conn()?;
        let mut statement = conn
            .prepare(
                "SELECT id, to_addr, cc_addr, bcc_addr, subject, body, html, attachments, in_reply_to, refs,
                        error, attempts, created_at
                 FROM mail_outbox WHERE account_id = ?1
                 ORDER BY created_at ASC",
            )
            .map_err(|e| format!("准备查询失败：{e}"))?;
        statement
            .query_map(params![account_id], |row| {
                let attachments: String = row.get(7)?;
                let refs: String = row.get(9)?;
                Ok(OutboxItem {
                    id: row.get(0)?,
                    to: row.get(1)?,
                    cc: row.get(2)?,
                    bcc: row.get(3)?,
                    subject: row.get(4)?,
                    body: row.get(5)?,
                    html: row.get::<_, i64>(6)? != 0,
                    attachments: serde_json::from_str(&attachments).unwrap_or_default(),
                    in_reply_to: row.get(8)?,
                    references: serde_json::from_str(&refs).unwrap_or_default(),
                    error: row.get(10)?,
                    attempts: row.get(11)?,
                    created_at: row.get(12)?,
                })
            })
            .map_err(|e| format!("读取发件箱失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取发件箱失败：{e}"))
    }

    pub fn outbox_item(&self, account_id: &str, id: &str) -> Result<Option<OutboxItem>, String> {
        Ok(self
            .outbox(account_id)?
            .into_iter()
            .find(|item| item.id == id))
    }

    pub fn add_to_outbox(&self, account_id: &str, input: &OutboxInput) -> Result<String, String> {
        let conn = self.conn()?;
        let id = format!("o{}", now_millis());
        let attachments = serde_json::to_string(&input.attachments).unwrap_or_else(|_| "[]".into());
        let references = serde_json::to_string(&input.references).unwrap_or_else(|_| "[]".into());
        conn.execute(
            "INSERT INTO mail_outbox
               (account_id, id, to_addr, cc_addr, bcc_addr, subject, body, html, attachments, in_reply_to, refs,
                error, attempts, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, '', 0, ?12)",
            params![
                account_id,
                id,
                input.to,
                input.cc,
                input.bcc,
                input.subject,
                input.body,
                input.html,
                attachments,
                input.in_reply_to,
                references,
                now(),
            ],
        )
        .map_err(|e| format!("存入发件箱失败：{e}"))?;
        Ok(id)
    }

    pub fn remove_from_outbox(&self, account_id: &str, id: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "DELETE FROM mail_outbox WHERE account_id = ?1 AND id = ?2",
            params![account_id, id],
        )
        .map(|_| ())
        .map_err(|e| format!("移出发件箱失败：{e}"))
    }

    /// 记一次重试失败：次数 +1 并留下最近错误，方便界面显示。
    pub fn mark_outbox_failed(&self, account_id: &str, id: &str, error: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE mail_outbox SET error = ?3, attempts = attempts + 1
               WHERE account_id = ?1 AND id = ?2",
            params![account_id, id, error],
        )
        .map(|_| ())
        .map_err(|e| format!("更新发件箱状态失败：{e}"))
    }
}

/// 把命中位置前后的正文压成一行片段，供全局搜索展示。
fn snippet_from_text(text: &str, keyword: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = flat.chars().collect();
    let lower: Vec<char> = flat.to_lowercase().chars().collect();
    let needle: Vec<char> = keyword.to_lowercase().chars().collect();
    let found = if needle.is_empty() {
        None
    } else {
        lower
            .windows(needle.len())
            .position(|window| window == needle.as_slice())
    };
    let (start, end) = match found {
        Some(index) => (
            index.saturating_sub(32),
            (index + needle.len() + 96).min(chars.len()),
        ),
        None => (0, 140.min(chars.len())),
    };
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(chars[start..end].iter());
    if end < chars.len() {
        out.push('…');
    }
    out
}

fn body_snippet(text: &Option<String>, html: &Option<String>, keyword: &str) -> String {
    if let Some(text) = text.as_deref().filter(|value| !value.trim().is_empty()) {
        return snippet_from_text(text, keyword);
    }
    if let Some(html) = html.as_deref().filter(|value| !value.trim().is_empty()) {
        return snippet_from_text(&html_to_text(html), keyword);
    }
    String::new()
}

fn draft_snippet(body: &str, html: bool, keyword: &str) -> String {
    if html {
        snippet_from_text(&html_to_text(body), keyword)
    } else {
        snippet_from_text(body, keyword)
    }
}

fn millis_date(millis: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp_millis(millis).map(|value| value.to_rfc3339())
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取邮件库版本失败：{e}"))?;
    if version < 1 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS mail_messages (
               account_id  TEXT    NOT NULL,
               mailbox     TEXT    NOT NULL,
               uid         INTEGER NOT NULL,
               uidvalidity INTEGER NOT NULL,
               subject     TEXT    NOT NULL,
               from_addr   TEXT    NOT NULL,
               from_name   TEXT    NOT NULL,
               date        TEXT,
               flags       TEXT    NOT NULL,
               seen        INTEGER NOT NULL,
               PRIMARY KEY (account_id, mailbox, uid)
             );
             CREATE INDEX IF NOT EXISTS mail_messages_page
               ON mail_messages(account_id, mailbox, uid DESC);
             CREATE INDEX IF NOT EXISTS mail_messages_unread
               ON mail_messages(account_id, seen);
             CREATE TABLE IF NOT EXISTS mail_bodies (
               account_id TEXT    NOT NULL,
               mailbox    TEXT    NOT NULL,
               uid        INTEGER NOT NULL,
               subject    TEXT    NOT NULL,
               from_addr  TEXT    NOT NULL,
               from_name  TEXT    NOT NULL,
               to_addr    TEXT    NOT NULL,
               cc_addr    TEXT    NOT NULL,
               date       TEXT,
               text       TEXT,
               html       TEXT,
               cached_at  INTEGER NOT NULL,
               PRIMARY KEY (account_id, mailbox, uid)
             );
             CREATE TABLE IF NOT EXISTS mail_sync (
               account_id  TEXT    NOT NULL,
               mailbox     TEXT    NOT NULL,
               uidvalidity INTEGER NOT NULL,
               last_uid    INTEGER NOT NULL,
               synced_at   INTEGER NOT NULL,
               PRIMARY KEY (account_id, mailbox)
             );
             PRAGMA user_version = 1;
             COMMIT;",
        )
        .map_err(|e| format!("迁移邮件库失败：{e}"))?;
    }
    if version < 2 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS mail_drafts (
               account_id TEXT    NOT NULL,
               id         TEXT    NOT NULL,
               to_addr    TEXT    NOT NULL,
               cc_addr    TEXT    NOT NULL,
               subject    TEXT    NOT NULL,
               body       TEXT    NOT NULL,
               updated_at INTEGER NOT NULL,
               PRIMARY KEY (account_id, id)
             );
             CREATE INDEX IF NOT EXISTS mail_drafts_recent
               ON mail_drafts(account_id, updated_at DESC);
             PRAGMA user_version = 2;
             COMMIT;",
        )
        .map_err(|e| format!("迁移草稿表失败：{e}"))?;
    }
    if version < 3 {
        // 附件元数据随正文缓存一起存，离线也能看到附件列表；草稿同样记本地路径。
        conn.execute_batch(
            "BEGIN;
             ALTER TABLE mail_bodies ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
             ALTER TABLE mail_drafts ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
             PRAGMA user_version = 3;
             COMMIT;",
        )
        .map_err(|e| format!("迁移附件列失败：{e}"))?;
    }
    if version < 4 {
        // 会话串接所需的 RFC 5322 头；正文与草稿都要带，离线回复才不会断线程。
        conn.execute_batch(
            "BEGIN;
             ALTER TABLE mail_bodies ADD COLUMN message_id TEXT;
             ALTER TABLE mail_bodies ADD COLUMN refs TEXT NOT NULL DEFAULT '[]';
             ALTER TABLE mail_drafts ADD COLUMN in_reply_to TEXT;
             ALTER TABLE mail_drafts ADD COLUMN refs TEXT NOT NULL DEFAULT '[]';
             PRAGMA user_version = 4;
             COMMIT;",
        )
        .map_err(|e| format!("迁移会话头失败：{e}"))?;
    }
    if version < 5 {
        // 列表聚合所需的会话根；旧行留空，下次同步自然补齐。
        conn.execute_batch(
            "BEGIN;
             ALTER TABLE mail_messages ADD COLUMN thread_id TEXT NOT NULL DEFAULT '';
             PRAGMA user_version = 5;
             COMMIT;",
        )
        .map_err(|e| format!("迁移会话根失败：{e}"))?;
    }
    if version < 6 {
        // 补 threaded 标记（转发通常没有 References）与 Exchange `Thread-Index`。
        // 旧行 thread_id 是 v5 算的，无法判断来源，统一清空让同步重新回填。
        conn.execute_batch(
            "BEGIN;
             ALTER TABLE mail_messages ADD COLUMN threaded INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE mail_messages ADD COLUMN thread_index TEXT NOT NULL DEFAULT '';
             UPDATE mail_messages SET thread_id = '';
             PRAGMA user_version = 6;
             COMMIT;",
        )
        .map_err(|e| format!("迁移会话标记失败：{e}"))?;
    }
    if version < 7 {
        // v6 曾在只加了 threaded 时就打了 user_version=6，之后才补 thread_index；
        // 这样的库版本号已到位、列却缺失，写入会一直失败。这里按列是否存在补齐，
        // 不只看版本号，避免迁移号被提前消耗。
        add_column_if_missing(conn, "mail_messages", "threaded", "INTEGER NOT NULL DEFAULT 0")?;
        add_column_if_missing(conn, "mail_messages", "thread_index", "TEXT NOT NULL DEFAULT ''")?;
        conn.execute_batch(
            "BEGIN;
             UPDATE mail_messages SET thread_id = '';
             PRAGMA user_version = 7;
             COMMIT;",
        )
        .map_err(|e| format!("迁移会话索引失败：{e}"))?;
    }
    if version < 8 {
        // iMIP：正文缓存里记下日程处理结果，离线打开仍能看到「已更新日程」提示。
        // 旧库里 mail_bodies 一定存在；测试会构造只有 mail_messages 的最小库，跳过即可。
        let has_bodies: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'mail_bodies'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .map(|count| count > 0)
            .map_err(|e| format!("检查正文表失败：{e}"))?;
        if has_bodies {
            add_column_if_missing(conn, "mail_bodies", "calendar", "TEXT NOT NULL DEFAULT ''")?;
        }
        conn.execute_batch(
            "BEGIN;
             PRAGMA user_version = 8;
             COMMIT;",
        )
        .map_err(|e| format!("迁移日程邮件字段失败：{e}"))?;
    }
    if version < 9 {
        // 服务端草稿：显式「保存到服务器」后记下 IMAP 位置，便于下次替换同一封。
        // 最小测试库只有 mail_messages，没有草稿表，跳过即可。
        if table_exists(conn, "mail_drafts")? {
            add_column_if_missing(conn, "mail_drafts", "server_uid", "INTEGER")?;
            add_column_if_missing(conn, "mail_drafts", "server_mailbox", "TEXT")?;
        }
        conn.execute_batch(
            "BEGIN;
             PRAGMA user_version = 9;
             COMMIT;",
        )
        .map_err(|e| format!("迁移草稿服务端位置失败：{e}"))?;
    }
    if version < 10 {
        // 离线发件队列：发送失败时（多为断网）先把整封信留在本地，联网后手动重试。
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS mail_outbox (
               account_id  TEXT    NOT NULL,
               id          TEXT    NOT NULL,
               to_addr     TEXT    NOT NULL,
               cc_addr     TEXT    NOT NULL,
               subject     TEXT    NOT NULL,
               body        TEXT    NOT NULL,
               attachments TEXT    NOT NULL DEFAULT '[]',
               in_reply_to TEXT,
               refs        TEXT    NOT NULL DEFAULT '[]',
               error       TEXT    NOT NULL DEFAULT '',
               attempts    INTEGER NOT NULL DEFAULT 0,
               created_at  INTEGER NOT NULL,
               PRIMARY KEY (account_id, id)
             );
             PRAGMA user_version = 10;
             COMMIT;",
        )
        .map_err(|e| format!("迁移发件箱失败：{e}"))?;
    }
    if version < 11 {
        // 邮件规则 + 本地归档。
        // - 规则只在「收件箱增量同步到新邮件」时执行一次，按 position 取首条命中；
        // - 归档保存整封原文（含附件），服务端删除后仍能离线读正文与附件。
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS mail_rules (
               account_id TEXT    NOT NULL,
               id         TEXT    NOT NULL,
               name       TEXT    NOT NULL,
               enabled    INTEGER NOT NULL DEFAULT 1,
               position   INTEGER NOT NULL DEFAULT 0,
               match_mode TEXT    NOT NULL DEFAULT 'all',
               conditions TEXT    NOT NULL DEFAULT '[]',
               action     TEXT    NOT NULL,
               target     TEXT    NOT NULL DEFAULT '',
               mark_read  INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY (account_id, id)
             );
             CREATE INDEX IF NOT EXISTS mail_rules_order
               ON mail_rules(account_id, position, id);
             CREATE TABLE IF NOT EXISTS mail_archive (
               account_id   TEXT    NOT NULL,
               id           INTEGER PRIMARY KEY AUTOINCREMENT,
               mailbox      TEXT    NOT NULL,
               uid          INTEGER NOT NULL,
               subject      TEXT    NOT NULL,
               from_addr    TEXT    NOT NULL,
               from_name    TEXT    NOT NULL,
               date         TEXT,
               flags        TEXT    NOT NULL DEFAULT '',
               seen         INTEGER NOT NULL DEFAULT 0,
               thread_id    TEXT    NOT NULL DEFAULT '',
               threaded     INTEGER NOT NULL DEFAULT 0,
               thread_index TEXT    NOT NULL DEFAULT '',
               size         INTEGER NOT NULL DEFAULT 0,
               raw          BLOB    NOT NULL,
               archived_at  INTEGER NOT NULL,
               UNIQUE (account_id, mailbox, uid)
             );
             CREATE INDEX IF NOT EXISTS mail_archive_page
               ON mail_archive(account_id, archived_at DESC, id DESC);
             PRAGMA user_version = 11;
             COMMIT;",
        )
        .map_err(|e| format!("迁移邮件规则与归档失败：{e}"))?;
    }
    if version < 12 {
        // HTML 正文：草稿与待发送队列记下 body 是 HTML 还是纯文本。
        // 最小测试库可能没有这两张表，按实际表存在与否补齐。
        if table_exists(conn, "mail_drafts")? {
            add_column_if_missing(conn, "mail_drafts", "html", "INTEGER NOT NULL DEFAULT 0")?;
        }
        if table_exists(conn, "mail_outbox")? {
            add_column_if_missing(conn, "mail_outbox", "html", "INTEGER NOT NULL DEFAULT 0")?;
        }
        conn.execute_batch(
            "BEGIN;
             PRAGMA user_version = 12;
             COMMIT;",
        )
        .map_err(|e| format!("迁移 HTML 正文标记失败：{e}"))?;
    }
    if version < 13 {
        // v13：旧版 `mail_list` 会顺手把同步游标推到本页最大 UID，在列表里先露过脸的
        // 新邮件因此被收件箱规则永久跳过（用户看到的「规则偶尔不生效」）。清掉收件箱
        // 游标让下一次增量同步按「最后 N 封」重拉一遍并补跑规则；其他文件夹的游标不受
        // 影响，重拉也不会重复搬移（已经被规则搬走的信不在收件箱里）。
        // 最小测试库可能没有 mail_sync（只建了 mail_messages），按表是否存在决定要不要清。
        if table_exists(conn, "mail_sync")? {
            conn.execute("DELETE FROM mail_sync WHERE lower(mailbox) = 'inbox'", [])
                .map_err(|e| format!("清理收件箱同步游标失败：{e}"))?;
        }
        conn.execute_batch(
            "BEGIN;
             PRAGMA user_version = 13;
             COMMIT;",
        )
        .map_err(|e| format!("迁移收件箱同步游标失败：{e}"))?;
    }
    if version < 14 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS mail_trash_age (
                account_id TEXT NOT NULL,
                mailbox TEXT NOT NULL,
                uid_validity INTEGER NOT NULL,
                uid INTEGER NOT NULL,
                first_seen INTEGER NOT NULL,
                PRIMARY KEY (account_id, uid)
             );
             PRAGMA user_version = 14;
             COMMIT;",
        )
        .map_err(|e| format!("迁移已删除邮件保留记录失败：{e}"))?;
    }
    if version < 15 {
        // 密送地址：草稿和离线发件队列都要保留，重试/同步服务端草稿时不能丢。
        if table_exists(conn, "mail_drafts")? {
            add_column_if_missing(conn, "mail_drafts", "bcc_addr", "TEXT NOT NULL DEFAULT ''")?;
        }
        if table_exists(conn, "mail_outbox")? {
            add_column_if_missing(conn, "mail_outbox", "bcc_addr", "TEXT NOT NULL DEFAULT ''")?;
        }
        conn.execute_batch(
            "BEGIN;
             PRAGMA user_version = 15;
             COMMIT;",
        )
        .map_err(|e| format!("迁移密送地址失败：{e}"))?;
    }
    Ok(())
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![table],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .map_err(|e| format!("检查表 {table} 失败：{e}"))
}

/// SQLite 没有 `ADD COLUMN IF NOT EXISTS`，按实际列名补，
/// 保证「版本已打标但列没加上」的库也能自愈。
fn add_column_if_missing(
    conn: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<(), String> {
    let existing: Vec<String> = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| format!("读取表结构失败：{e}"))?
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("读取表结构失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取表结构失败：{e}"))?;
    if existing.iter().any(|name| name == column) {
        return Ok(());
    }
    conn.execute_batch(&format!(
        "ALTER TABLE {table} ADD COLUMN {column} {definition}"
    ))
    .map_err(|e| format!("补列 {table}.{column} 失败：{e}"))
}

/// `mail_messages` 的公共列映射：列顺序必须与查询的 SELECT 一致。
fn summary_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MessageSummary> {
    let flags: String = row.get(5)?;
    let thread_id: String = row.get(7)?;
    let thread_index: String = row.get(9)?;
    Ok(MessageSummary {
        uid: row.get(0)?,
        subject: row.get(1)?,
        from: row.get(2)?,
        from_name: row.get(3)?,
        date: row.get(4)?,
        flags: flags
            .split(',')
            .filter(|flag| !flag.is_empty())
            .map(str::to_string)
            .collect(),
        seen: row.get::<_, i64>(6)? != 0,
        thread_id: if thread_id.is_empty() {
            None
        } else {
            Some(thread_id)
        },
        threaded: row.get::<_, i64>(8)? != 0,
        thread_index: if thread_index.is_empty() {
            None
        } else {
            Some(thread_index)
        },
    })
}

/// 生成 `?n, ?n+1, ...` 形式的占位符列表。
fn placeholders(count: usize, start: usize) -> String {
    (0..count)
        .map(|index| format!("?{}", start + index))
        .collect::<Vec<_>>()
        .join(", ")
}

/* ---------------- Tauri commands ---------------- */

#[tauri::command]
pub async fn mail_cached_page(
    db: State<'_, MailDb>,
    account_id: String,
    mailbox: String,
    offset: u32,
    limit: u32,
) -> Result<MessagePage, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.page(&account_id, &mailbox, offset, limit))
        .await
        .map_err(|e| e.to_string())?
}

/// 全局搜索的邮件源：本地邮件头 / 正文 / 归档 / 草稿 / 待发送。
#[tauri::command]
pub async fn mail_search(
    db: State<'_, MailDb>,
    account_id: String,
    keyword: String,
    limit: Option<u32>,
) -> Result<Vec<MailSearchHit>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.search(&account_id, &keyword, limit.unwrap_or(20))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_thread(
    db: State<'_, MailDb>,
    account_id: String,
    thread_ids: Vec<String>,
    thread_indexes: Vec<String>,
) -> Result<Vec<MailThreadItem>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.thread_items(&account_id, &thread_ids, &thread_indexes, 200)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_cached_body(    db: State<'_, MailDb>,
    account_id: String,
    mailbox: String,
    uid: u32,
) -> Result<Option<MailBody>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.body(&account_id, &mailbox, uid))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_unread(
    db: State<'_, MailDb>,
    account_id: String,
) -> Result<Vec<MailboxUnread>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.unread(&account_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_rule_list(
    db: State<'_, MailDb>,
    account_id: String,
) -> Result<Vec<MailRule>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.rules(&account_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_rule_save(
    db: State<'_, MailDb>,
    account_id: String,
    rule: MailRuleInput,
) -> Result<String, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.save_rule(&account_id, &rule))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_rule_delete(
    db: State<'_, MailDb>,
    account_id: String,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.delete_rule(&account_id, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_archive_page(
    db: State<'_, MailDb>,
    account_id: String,
    offset: u32,
    limit: u32,
) -> Result<MessagePage, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.archive_page(&account_id, offset, limit.clamp(1, 200))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_archive_delete(
    db: State<'_, MailDb>,
    account_id: String,
    ids: Vec<u32>,
) -> Result<u32, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.archive_delete(&account_id, &ids))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_drafts(db: State<'_, MailDb>, account_id: String) -> Result<Vec<MailDraft>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.drafts(&account_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_draft_save(
    db: State<'_, MailDb>,
    account_id: String,
    draft: DraftInput,
) -> Result<String, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.save_draft(&account_id, &draft))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_draft_delete(
    db: State<'_, MailDb>,
    account_id: String,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.delete_draft(&account_id, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_outbox_list(
    db: State<'_, MailDb>,
    account_id: String,
) -> Result<Vec<OutboxItem>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.outbox(&account_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_outbox_add(
    db: State<'_, MailDb>,
    account_id: String,
    item: OutboxInput,
) -> Result<String, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.add_to_outbox(&account_id, &item))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_outbox_remove(
    db: State<'_, MailDb>,
    account_id: String,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.remove_from_outbox(&account_id, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trash_retention_ages_only_current_mailbox_uids() {
        let db = MailDb::in_memory().unwrap();
        let day = 86_400;
        let scan = |validity, uids: &[u32], now| {
            db.expired_trash_uids(
                "me",
                "Trash",
                validity,
                &uids.iter().copied().collect(),
                now,
                now - 7 * day,
            )
            .unwrap()
        };

        assert!(scan(1, &[1, 2], 0).is_empty());
        assert!(scan(1, &[1], 7 * day - 1).is_empty());
        assert_eq!(scan(1, &[1, 2], 7 * day), vec![1]);
        assert!(scan(2, &[1, 2], 7 * day).is_empty());
    }

    fn summary(uid: u32, seen: bool) -> MessageSummary {
        MessageSummary {
            uid,
            subject: format!("s{uid}"),
            from: "a@b.c".into(),
            from_name: "A".into(),
            date: None,
            flags: vec![],
            seen,
            thread_id: None,
            threaded: false,
            thread_index: None,
        }
    }

    fn archive_entry(uid: u32, raw: &[u8]) -> ArchiveEntry {
        ArchiveEntry {
            mailbox: "INBOX".into(),
            uid,
            subject: format!("归档 {uid}"),
            from: "a@b.c".into(),
            from_name: "A".into(),
            date: Some("2026-11-30T10:00:00+08:00".into()),
            flags: vec!["seen".into()],
            seen: true,
            thread_id: Some("tid".into()),
            threaded: false,
            thread_index: None,
            raw: raw.to_vec(),
        }
    }

    #[test]
    fn pages_newest_first_and_counts_unread() {
        let db = MailDb::in_memory().unwrap();
        db.upsert_summaries("me", "INBOX", 7, &[summary(1, true), summary(2, false), summary(3, false)])
            .unwrap();
        let page = db.page("me", "INBOX", 0, 2).unwrap();
        assert_eq!(page.total, 3);
        assert_eq!(page.items.iter().map(|i| i.uid).collect::<Vec<_>>(), vec![3, 2]);

        let unread = db.unread("me").unwrap();
        assert_eq!(unread.len(), 1);
        assert_eq!(unread[0].unread, 2);

        db.mark_seen("me", "INBOX", 2, true).unwrap();
        assert_eq!(db.unread("me").unwrap()[0].unread, 1);

        // 标记未读会重新计入未读；删除后列表与未读都不再包含它。
        db.mark_seen("me", "INBOX", 2, false).unwrap();
        assert_eq!(db.unread("me").unwrap()[0].unread, 2);
        db.remove_messages("me", "INBOX", &[2]).unwrap();
        assert_eq!(db.page("me", "INBOX", 0, 10).unwrap().total, 2);
        assert_eq!(db.unread("me").unwrap()[0].unread, 1);
        // 其它账号同名文件夹不受影响。
        db.upsert_summaries("other", "INBOX", 7, &[summary(2, false)]).unwrap();
        assert_eq!(db.page("other", "INBOX", 0, 10).unwrap().total, 1);
    }

    #[test]
    fn search_matches_headers_cached_bodies_and_drafts() {
        let db = MailDb::in_memory().unwrap();
        let mut inbox = summary(1, false);
        inbox.subject = "季度经营会纪要".into();
        let mut other = summary(2, true);
        other.subject = "无关邮件".into();
        db.upsert_summaries("me", "INBOX", 7, &[inbox, other])
            .unwrap();
        let body = MailBody {
            uid: 2,
            subject: "无关邮件".into(),
            from: "b@c.d".into(),
            from_name: "B".into(),
            to: "me@example.com".into(),
            cc: String::new(),
            date: None,
            text: Some("正文里提到越秀大厦的停车安排".into()),
            html: None,
            attachments: vec![],
            message_id: None,
            references: vec![],
            calendar: None,
        };
        db.save_body("me", "INBOX", &body).unwrap();
        db.save_draft(
            "me",
            &DraftInput {
                id: None,
                to: "team@example.com".into(),
                cc: String::new(),
                bcc: String::new(),
                subject: "草稿：越秀项目".into(),
                body: "下周开会".into(),
                html: false,
                attachments: vec![],
                in_reply_to: None,
                references: vec![],
            },
        )
        .unwrap();

        let by_header = db.search("me", "经营", 10).unwrap();
        assert_eq!(by_header.len(), 1);
        assert_eq!(by_header[0].mailbox, "INBOX");
        assert_eq!(by_header[0].uid, 1);
        // 正文命中，但邮件头没有关键词：合并成一条并带片段。
        let by_body = db.search("me", "停车", 10).unwrap();
        assert_eq!(by_body.len(), 1);
        assert_eq!(by_body[0].uid, 2);
        assert!(by_body[0].snippet.contains("停车"));
        // 草稿单独返回，id 可用。
        let drafts = db.search("me", "越秀项目", 10).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].kind, "draft");
        assert!(!drafts[0].id.is_empty());
        assert!(db.search("other@example.com", "经营", 10).unwrap().is_empty());
    }

    #[test]
    fn mark_all_seen_only_touches_one_mailbox() {
        let db = MailDb::in_memory().unwrap();
        db.upsert_summaries(
            "me",
            "INBOX",
            7,
            &[summary(1, false), summary(2, false), summary(3, true)],
        )
        .unwrap();
        db.upsert_summaries("me", "Trash", 7, &[summary(4, false)])
            .unwrap();
        db.upsert_summaries("other", "INBOX", 7, &[summary(5, false)])
            .unwrap();

        assert_eq!(db.mark_all_seen("me", "INBOX").unwrap(), 2);
        assert_eq!(db.unread("me").unwrap().len(), 1);
        assert_eq!(db.unread("me").unwrap()[0].mailbox, "Trash");
        let kept = db.page("me", "INBOX", 0, 10).unwrap();
        assert!(kept.items.iter().all(|item| item.seen));
        // 其他账号不受影响。
        assert_eq!(db.unread("other").unwrap()[0].unread, 1);
        // 没有未读时返回 0，不报错。
        assert_eq!(db.mark_all_seen("me", "INBOX").unwrap(), 0);
    }

    #[test]
    fn hidden_mailboxes_do_not_count_towards_unread() {
        let db = MailDb::in_memory().unwrap();
        db.upsert_summaries("me", "INBOX", 7, &[summary(1, false)])
            .unwrap();
        db.upsert_summaries("me", "同步问题/冲突", 7, &[summary(2, false)])
            .unwrap();
        db.upsert_summaries("me", "Virus Items", 7, &[summary(3, false)])
            .unwrap();
        let unread = db.unread("me").unwrap();
        assert_eq!(unread.len(), 1);
        assert_eq!(unread[0].mailbox, "INBOX");
    }

    fn rule_input(name: &str, action: &str, target: &str) -> MailRuleInput {
        MailRuleInput {
            id: None,
            name: name.into(),
            enabled: true,
            match_mode: "all".into(),
            conditions: vec![MailRuleCondition {
                field: "from".into(),
                op: "contains".into(),
                value: "boss".into(),
            }],
            action: action.into(),
            target: target.into(),
            mark_read: false,
        }
    }

    #[test]
    fn rules_keep_insertion_order_and_update_in_place() {
        let db = MailDb::in_memory().unwrap();
        let first = db.save_rule("me", &rule_input("归档老板", "move", "Projects")).unwrap();
        let second = db.save_rule("me", &rule_input("已读", "read", "")).unwrap();
        let rules = db.rules("me").unwrap();
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].id, first);
        assert_eq!(rules[0].target, "Projects");
        assert_eq!(rules[1].id, second);

        let mut edit = rule_input("归档老板（停用）", "move", "Projects");
        edit.id = Some(first.clone());
        edit.enabled = false;
        edit.mark_read = true;
        assert_eq!(db.save_rule("me", &edit).unwrap(), first);
        let rules = db.rules("me").unwrap();
        assert_eq!(rules.len(), 2, "更新不应插入新行");
        assert_eq!(rules[0].name, "归档老板（停用）");
        assert!(!rules[0].enabled);
        assert!(rules[0].mark_read);

        // 账号隔离，且删除只影响目标行。
        assert!(db.rules("other").unwrap().is_empty());
        db.delete_rule("me", &first).unwrap();
        assert_eq!(db.rules("me").unwrap().len(), 1);
    }

    #[test]
    fn archive_saves_raw_and_dedupes_by_source_uid() {
        let db = MailDb::in_memory().unwrap();
        let raw = b"Subject: hi\r\n\r\nbody";
        let id = db.archive_add("me", &archive_entry(9, raw)).unwrap();

        let page = db.archive_page("me", 0, 10).unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].uid, id as u32);
        assert_eq!(page.items[0].subject, "归档 9");
        assert!(page.items[0].seen);
        assert_eq!(page.items[0].thread_id.as_deref(), Some("tid"));

        // 同一封重试（服务端删除上次失败）只更新，不多一行。
        let again = db.archive_add("me", &archive_entry(9, b"Subject: hi2\r\n\r\nbody")).unwrap();
        assert_eq!(again, id);
        assert_eq!(db.archive_page("me", 0, 10).unwrap().total, 1);
        assert_eq!(db.archive_raw("me", id as u32).unwrap().unwrap(), b"Subject: hi2\r\n\r\nbody");

        // 另一个账号看不到。
        assert_eq!(db.archive_page("other", 0, 10).unwrap().total, 0);
        assert!(db.archive_raw("other", id as u32).unwrap().is_none());

        assert_eq!(db.archive_delete("me", &[id as u32]).unwrap(), 1);
        assert_eq!(db.archive_page("me", 0, 10).unwrap().total, 0);
        assert!(db.archive_raw("me", id as u32).unwrap().is_none());
    }

    #[test]
    fn clears_mailbox_on_uidvalidity_reset() {
        let db = MailDb::in_memory().unwrap();
        db.upsert_summaries("me", "INBOX", 7, &[summary(9, false)]).unwrap();
        db.set_sync_state("me", "INBOX", 7, 9).unwrap();
        db.clear_mailbox("me", "INBOX").unwrap();
        assert_eq!(db.page("me", "INBOX", 0, 10).unwrap().total, 0);
        assert!(db.sync_state("me", "INBOX").unwrap().is_none());
    }

    #[test]
    fn drafts_roundtrip_and_update_in_place() {
        let db = MailDb::in_memory().unwrap();
        let first = db
            .save_draft(
                "me",
                &DraftInput {
                    id: None,
                    to: "a@b.c".into(),
                    cc: String::new(),
                    bcc: String::new(),
                    subject: "hi".into(),
                    body: "body".into(),
                    html: false,
                    attachments: vec![],
                    in_reply_to: None,
                    references: vec![],
                },
            )
            .unwrap();
        assert_eq!(db.drafts("me").unwrap().len(), 1);

        db.save_draft(
            "me",
            &DraftInput {
                id: Some(first.clone()),
                to: "a@b.c".into(),
                cc: "c@d.e".into(),
                bcc: "b@d.e".into(),
                subject: "hi2".into(),
                body: "body2".into(),
                html: true,
                attachments: vec!["/tmp/a.pdf".into()],
                in_reply_to: Some("<orig@example.com>".into()),
                references: vec!["<root@example.com>".into()],
            },
        )
        .unwrap();
        let drafts = db.drafts("me").unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].subject, "hi2");
        assert_eq!(drafts[0].cc, "c@d.e");
        assert_eq!(drafts[0].bcc, "b@d.e");
        assert!(drafts[0].html);
        assert_eq!(drafts[0].attachments, vec!["/tmp/a.pdf".to_string()]);
        assert_eq!(drafts[0].in_reply_to.as_deref(), Some("<orig@example.com>"));
        assert_eq!(drafts[0].references, vec!["<root@example.com>".to_string()]);

        db.delete_draft("me", &first).unwrap();
        assert!(db.drafts("me").unwrap().is_empty());
    }

    #[test]
    fn outbox_queues_and_tracks_retry_failures() {
        let db = MailDb::in_memory().unwrap();
        let id = db
            .add_to_outbox(
                "me",
                &OutboxInput {
                    to: "a@b.c".into(),
                    cc: String::new(),
                    bcc: "hidden@e.f".into(),
                    subject: "离线".into(),
                    body: "body".into(),
                    html: false,
                    attachments: vec!["/tmp/a.pdf".into()],
                    in_reply_to: None,
                    references: vec![],
                },
            )
            .unwrap();
        let items = db.outbox("me").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].subject, "离线");
        assert_eq!(items[0].bcc, "hidden@e.f");
        assert_eq!(items[0].attachments, vec!["/tmp/a.pdf".to_string()]);
        assert_eq!(items[0].attempts, 0);
        assert_eq!(items[0].error, "");

        db.mark_outbox_failed("me", &id, "连接超时").unwrap();
        let item = db.outbox_item("me", &id).unwrap().unwrap();
        assert_eq!(item.attempts, 1);
        assert_eq!(item.error, "连接超时");

        // 别的账号看不到。
        assert!(db.outbox("other").unwrap().is_empty());
        db.remove_from_outbox("me", &id).unwrap();
        assert!(db.outbox("me").unwrap().is_empty());
    }

    #[test]
    fn draft_remembers_server_position() {
        let db = MailDb::in_memory().unwrap();
        let id = db
            .save_draft(
                "me",
                &DraftInput {
                    id: None,
                    to: "a@b.c".into(),
                    cc: String::new(),
                    bcc: String::new(),
                    subject: "hi".into(),
                    body: "body".into(),
                    html: false,
                    attachments: vec![],
                    in_reply_to: None,
                    references: vec![],
                },
            )
            .unwrap();
        assert_eq!(db.draft("me", &id).unwrap().unwrap().server_uid, None);

        db.set_draft_server("me", &id, "Drafts", 42).unwrap();
        let draft = db.draft("me", &id).unwrap().unwrap();
        assert_eq!(draft.server_uid, Some(42));
        assert_eq!(draft.server_mailbox.as_deref(), Some("Drafts"));

        // 改内容不能把服务端位置冲掉，否则下次推送就找不到旧副本了。
        db.save_draft(
            "me",
            &DraftInput {
                id: Some(id.clone()),
                to: "a@b.c".into(),
                cc: String::new(),
                bcc: String::new(),
                subject: "hi2".into(),
                body: "body2".into(),
                html: false,
                attachments: vec![],
                in_reply_to: None,
                references: vec![],
            },
        )
        .unwrap();
        assert_eq!(db.draft("me", &id).unwrap().unwrap().server_uid, Some(42));

        db.clear_draft_server("me", &id).unwrap();
        assert_eq!(db.draft("me", &id).unwrap().unwrap().server_uid, None);
    }

    #[test]
    fn thread_id_roundtrips_through_cache() {
        let db = MailDb::in_memory().unwrap();
        let mut item = summary(2, false);
        item.thread_id = Some("root@x".into());
        item.threaded = true;
        item.thread_index = Some("adv0hbkflmh4trpgto2npe".into());
        db.upsert_summaries("me", "INBOX", 1, &[item]).unwrap();
        let page = db.page("me", "INBOX", 0, 10).unwrap();
        assert_eq!(page.items[0].thread_id.as_deref(), Some("root@x"));
        assert!(page.items[0].threaded);
        assert_eq!(
            page.items[0].thread_index.as_deref(),
            Some("adv0hbkflmh4trpgto2npe")
        );
    }

    #[test]
    fn rows_without_thread_root_get_uid_placeholder() {
        let db = MailDb::in_memory().unwrap();
        let mut a = summary(1, false);
        a.thread_id = Some("root@x".into());
        // 没有 Message-ID 的邮件（thread_id 为空）。
        let b = summary(2, false);
        db.upsert_summaries("me", "INBOX", 1, &[a, b]).unwrap();
        let page = db.page("me", "INBOX", 0, 10).unwrap();
        let item = page.items.iter().find(|item| item.uid == 2).unwrap();
        assert_eq!(item.thread_id.as_deref(), Some("uid:2"));
        // 占位后不应再被当成待回填的行，否则每轮同步都会重复拉取。
        assert!(db.stale_thread_uids("me", "INBOX", 10).unwrap().is_empty());
    }

    #[test]
    fn migrate_repairs_missing_thread_index_when_version_is_already_6() {
        // 模拟被 v6 提前打标的库：有 threaded、没有 thread_index。
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE mail_messages (
               account_id  TEXT    NOT NULL,
               mailbox     TEXT    NOT NULL,
               uid         INTEGER NOT NULL,
               uidvalidity INTEGER NOT NULL,
               subject     TEXT    NOT NULL,
               from_addr   TEXT    NOT NULL,
               from_name   TEXT    NOT NULL,
               date        TEXT,
               flags       TEXT    NOT NULL,
               seen        INTEGER NOT NULL,
               thread_id   TEXT    NOT NULL DEFAULT '',
               threaded    INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY (account_id, mailbox, uid)
             );
             PRAGMA user_version = 6;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let columns: Vec<String> = conn
            .prepare("PRAGMA table_info(mail_messages)")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(columns.iter().any(|name| name == "thread_index"), "{columns:?}");
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert!(version >= 7, "user_version={version}");
    }

    #[test]
    fn migrate_v13_rewinds_inbox_cursor_only() {
        // 旧库：收件箱游标被 `mail_list` 推到了远超缓存的最大 UID。
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE mail_sync (
               account_id  TEXT    NOT NULL,
               mailbox     TEXT    NOT NULL,
               uidvalidity INTEGER NOT NULL,
               last_uid    INTEGER NOT NULL,
               synced_at   INTEGER NOT NULL,
               PRIMARY KEY (account_id, mailbox)
             );
             INSERT INTO mail_sync VALUES ('me', 'INBOX', 7, 900, 0);
             INSERT INTO mail_sync VALUES ('me', 'Trash', 8, 800, 0);
             PRAGMA user_version = 12;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let inbox: i64 = conn
            .query_row(
                "SELECT count(*) FROM mail_sync WHERE lower(mailbox) = 'inbox'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(inbox, 0, "收件箱游标应被清掉，让规则重跑");
        let trash: i64 = conn
            .query_row(
                "SELECT count(*) FROM mail_sync WHERE mailbox = 'Trash'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(trash, 1, "其他文件夹的游标不该动");
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert!(version >= 13);
    }

    #[test]
    fn thread_items_spans_mailboxes_and_matches_ti() {
        let db = MailDb::in_memory().unwrap();
        let mut inbox = summary(10, false);
        inbox.thread_id = Some("root@x".into());
        inbox.threaded = true;
        let mut sent = summary(7, true);
        sent.thread_id = Some("root@x".into());
        sent.threaded = true;
        // 只有 Thread-Index 的转发：靠 ti 键跨文件夹命中。
        let mut forward = summary(9, false);
        forward.thread_index = Some("adv0hbkflmh4trpgto2npe".into());
        db.upsert_summaries("me", "INBOX", 1, &[inbox, forward]).unwrap();
        db.upsert_summaries("me", "Sent", 1, &[sent]).unwrap();

        let by_id = db.thread_items("me", &["root@x".into()], &[], 50).unwrap();
        assert_eq!(by_id.len(), 2);
        assert_eq!(by_id.iter().filter(|item| item.mailbox == "Sent").count(), 1);

        let by_ti = db
            .thread_items("me", &[], &["adv0hbkflmh4trpgto2npe".into()], 50)
            .unwrap();
        assert_eq!(by_ti.len(), 1);
        assert_eq!(by_ti[0].message.uid, 9);

        // 账号隔离 + 空键不查全表
        assert!(db.thread_items("other", &["root@x".into()], &[], 50).unwrap().is_empty());
        assert!(db.thread_items("me", &[], &[], 50).unwrap().is_empty());
    }

    #[test]
    fn body_cache_keeps_attachment_metadata() {
        let db = MailDb::in_memory().unwrap();
        let body = MailBody {
            uid: 5,
            subject: "s".into(),
            from: "a@b.c".into(),
            from_name: "A".into(),
            to: "me@b.c".into(),
            cc: String::new(),
            date: None,
            text: Some("hello".into()),
            html: None,
            attachments: vec![crate::mail::MailAttachment {
                index: 0,
                name: "报表.xlsx".into(),
                mime: "application/vnd.ms-excel".into(),
                size: 1024,
                inline: false,
            }],
            message_id: Some("<m5@example.com>".into()),
            references: vec!["<m1@example.com>".into()],
            calendar: None,
        };
        db.save_body("me", "INBOX", &body).unwrap();
        let cached = db.body("me", "INBOX", 5).unwrap().expect("cached body");
        assert_eq!(cached.attachments.len(), 1);
        assert_eq!(cached.attachments[0].name, "报表.xlsx");
        assert_eq!(cached.attachments[0].size, 1024);
        assert_eq!(cached.message_id.as_deref(), Some("<m5@example.com>"));
        assert_eq!(cached.references, vec!["<m1@example.com>".to_string()]);

        // 切号不串：正文、草稿、列表都按 account_id 隔离。
        assert!(db.body("other", "INBOX", 5).unwrap().is_none());
        db.save_draft(
            "me",
            &DraftInput {
                id: None,
                to: "a@b.c".into(),
                cc: String::new(),
                bcc: String::new(),
                subject: "隔离".into(),
                body: "body".into(),
                html: false,
                attachments: vec![],
                in_reply_to: None,
                references: vec![],
            },
        )
        .unwrap();
        assert_eq!(db.drafts("me").unwrap().len(), 1);
        assert!(db.drafts("other").unwrap().is_empty());
        assert!(db.page("other", "INBOX", 0, 10).unwrap().items.is_empty());
        assert!(db.unread("other").unwrap().is_empty());
        assert!(db
            .thread_items("other", &["m5@example.com".into()], &[], 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn reopens_file_and_resumes_sync_state() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "yx-mail-test-{}-{stamp}.db",
            std::process::id()
        ));
        {
            let db = MailDb::from_path(&path).unwrap();
            db.upsert_summaries("me", "INBOX", 7, &[summary(3, false)])
                .unwrap();
            db.set_sync_state("me", "INBOX", 7, 3).unwrap();
            db.save_draft(
                "me",
                &DraftInput {
                    id: None,
                    to: "a@b.c".into(),
                    cc: String::new(),
                    bcc: String::new(),
                    subject: "重启续读".into(),
                    body: "body".into(),
                    html: false,
                    attachments: vec![],
                    in_reply_to: None,
                    references: vec![],
                },
            )
            .unwrap();
        }
        {
            let db = MailDb::from_path(&path).unwrap();
            assert_eq!(db.sync_state("me", "INBOX").unwrap(), Some((7, 3)));
            assert_eq!(db.page("me", "INBOX", 0, 10).unwrap().total, 1);
            assert_eq!(db.unread("me").unwrap()[0].unread, 1);
            assert_eq!(db.drafts("me").unwrap().len(), 1);
        }
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn migrations_add_rules_and_archive_tables() {
        let db = MailDb::in_memory().unwrap();
        let conn = db.conn().unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert!(version >= 11, "当前迁移版本 {version}");
        for table in ["mail_rules", "mail_archive"] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "缺少表 {table}");
        }
    }
}
