//! 日程本地缓存（独立 `calendar.db`）。
//!
//! 与 `mail.db` / `yx.db` 分开：日程的同步游标是集合级 `ctag` + 每事件 `etag`，
//! 迁移节奏与邮件、IM 都不同，混库会让并行开发互相牵制（见
//! `doc/Coremail并行开发规划.md` §5.2）。
//!
//! 只存已展开的 VEVENT 主实例字段与原始 ICS；重复规则（RRULE）原样保留，
//! 首期按“单实例”展示，不做系列展开。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

/// 一个 CalDAV 日历集合（发现结果）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarCollectionRow {
    pub href: String,
    pub display: String,
    pub ctag: String,
    #[serde(default)]
    pub events: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarAttendee {
    pub name: String,
    pub email: String,
    #[serde(default)]
    pub partstat: String,
    #[serde(default)]
    pub role: String,
}

/// 规范化参会人角色：缺省/未知一律按「必需参会人」，保留可选与主席。
pub fn normalize_role(role: &str) -> &'static str {
    let role = role.trim();
    if role.eq_ignore_ascii_case("OPT-PARTICIPANT") {
        "OPT-PARTICIPANT"
    } else if role.eq_ignore_ascii_case("CHAIR") {
        "CHAIR"
    } else if role.eq_ignore_ascii_case("NON-PARTICIPANT") {
        "NON-PARTICIPANT"
    } else {
        "REQ-PARTICIPANT"
    }
}

/// 参会人入参：旧调用只传邮箱字符串（默认必需），新调用可带 `role`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CalendarAttendeeInput {
    Email(String),
    Detail {
        email: String,
        #[serde(default)]
        role: String,
    },
}

impl CalendarAttendeeInput {
    pub fn email(&self) -> &str {
        match self {
            Self::Email(email) => email.trim(),
            Self::Detail { email, .. } => email.trim(),
        }
    }

    pub fn role(&self) -> &str {
        match self {
            Self::Email(_) => "REQ-PARTICIPANT",
            Self::Detail { role, .. } => normalize_role(role),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEvent {
    pub href: String,
    pub collection: String,
    pub etag: String,
    pub uid: String,
    pub summary: String,
    pub location: String,
    pub description: String,
    /// 开始时间（Unix 毫秒，UTC）。
    pub start_at: i64,
    /// 结束时间（Unix 毫秒）；缺失表示与开始同一时刻。
    pub end_at: Option<i64>,
    pub all_day: bool,
    pub organizer: String,
    pub status: String,
    #[serde(default)]
    pub rrule: String,
    #[serde(default)]
    pub attendees: Vec<CalendarAttendee>,
    /// 原始 ICS，发邀请/更新时复用。
    #[serde(default)]
    pub raw_ics: String,
    /// 会议邀请正文 HTML（与 ICS 的 `X-YX-INVITE-HTML` 同步）。
    #[serde(default)]
    pub invite_html: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarDraft {
    pub summary: String,
    #[serde(default)]
    pub location: String,
    #[serde(default)]
    pub description: String,
    /// Unix 毫秒，UTC。
    pub start_at: i64,
    pub end_at: Option<i64>,
    #[serde(default)]
    pub all_day: bool,
    /// 旧调用传邮箱字符串数组；新调用可传 `{ email, role }`。
    #[serde(default)]
    pub attendees: Vec<CalendarAttendeeInput>,
    /// 更新时沿用原 UID / 原始 ICS 的序列号。
    #[serde(default)]
    pub uid: Option<String>,
    /// 会议邀请正文 HTML；更新时缺省（`None`）保留原值。
    #[serde(default)]
    pub invite_html: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarSyncResult {
    pub collection: String,
    pub ctag: String,
    pub fetched: u32,
    pub removed: u32,
    pub total: u32,
    /// `true` 表示 `ctag` 未变，直接用本地缓存。
    pub unchanged: bool,
}

#[derive(Clone)]
pub struct CalendarDb {
    conn: Arc<Mutex<Connection>>,
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    Ok(dir.join("calendar.db"))
}

impl CalendarDb {
    pub fn open(app: &AppHandle) -> Result<Self, String> {
        let path = database_path(app)?;
        let conn = Connection::open(&path).map_err(|e| format!("打开日程库失败：{e}"))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("初始化日程库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    #[cfg(test)]
    pub fn open_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// 按时间窗取事件（与 `[start, end)` 有交集）；给了集合就只取该日历。
    pub fn events_between(
        &self,
        account: &str,
        start: i64,
        end: i64,
        collection: Option<&str>,
    ) -> Result<Vec<CalendarEvent>, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT href, collection, etag, uid, summary, location, description,
                        start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, invite_html
                   FROM calendar_events
                  WHERE account_id = ?1
                    AND start_at < ?3
                    AND (COALESCE(end_at, start_at) >= ?2 OR rrule <> '')
                    AND (?4 IS NULL OR collection = ?4 OR collection = 'imip:')
                  ORDER BY start_at, summary",
            )
            .map_err(|e| format!("查询日程失败：{e}"))?;
        let rows = stmt
            .query_map(params![account, start, end, collection], row_to_event)
            .map_err(|e| format!("查询日程失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取日程失败：{e}"))
    }

    pub fn event_by_href(&self, account: &str, href: &str) -> Result<Option<CalendarEvent>, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.query_row(
            "SELECT href, collection, etag, uid, summary, location, description,
                    start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, invite_html
               FROM calendar_events WHERE account_id = ?1 AND href = ?2",
            params![account, href],
            row_to_event,
        )
        .optional()
        .map_err(|e| format!("读取日程失败：{e}"))
    }

    /// 按 UID 找主实例（同一 UID 可能有多条，优先真实 CalDAV href）。
    pub fn event_by_uid(&self, account: &str, uid: &str) -> Result<Option<CalendarEvent>, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.query_row(
            "SELECT href, collection, etag, uid, summary, location, description,
                    start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, invite_html
               FROM calendar_events
              WHERE account_id = ?1 AND uid = ?2
              ORDER BY href LIKE 'imip:%', href
              LIMIT 1",
            params![account, uid],
            row_to_event,
        )
        .optional()
        .map_err(|e| format!("读取日程失败：{e}"))
    }

    /// iMIP CANCEL：把同一 UID 的事件标记为已取消（保留行，UI 灰显）。
    pub fn set_status_by_uid(&self, account: &str, uid: &str, status: &str) -> Result<u32, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.execute(
            "UPDATE calendar_events SET status = ?3, updated_at = ?4
              WHERE account_id = ?1 AND uid = ?2",
            params![account, uid, status, now_seconds()],
        )
        .map(|count| count as u32)
        .map_err(|e| format!("更新日程状态失败：{e}"))
    }

    /// CalDAV 同步拿到服务端规范 href 后，删掉同一 UID 的本地 iMIP 临时副本，
    /// 以及同一集合里因历史 href 编码不一致留下的重复行。
    pub fn remove_duplicates(
        &self,
        account: &str,
        uid: &str,
        collection: &str,
        href: &str,
    ) -> Result<u32, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.execute(
            "DELETE FROM calendar_events
              WHERE account_id = ?1 AND uid = ?2 AND href <> ?4
                AND (href LIKE 'imip:%' OR collection = ?3)",
            params![account, uid, collection, href],
        )
        .map(|count| count as u32)
        .map_err(|e| format!("清理日程重复副本失败：{e}"))
    }

    /// 本地日程搜索：摘要 / 地点 / 描述 / 组织者 / 参会人都参与匹配。
    /// 只查已同步到本机的日历集合，按开始时间倒序返回。
    pub fn search(
        &self,
        account: &str,
        keyword: &str,
        limit: u32,
    ) -> Result<Vec<CalendarEvent>, String> {
        let keyword = keyword.trim();
        if keyword.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT href, collection, etag, uid, summary, location, description,
                        start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, invite_html
                   FROM calendar_events
                  WHERE account_id = ?1
                    AND (instr(lower(summary), lower(?2)) > 0
                      OR instr(lower(location), lower(?2)) > 0
                      OR instr(lower(description), lower(?2)) > 0
                      OR instr(lower(organizer), lower(?2)) > 0
                      OR instr(lower(attendees), lower(?2)) > 0)
                  ORDER BY start_at DESC
                  LIMIT ?3",
            )
            .map_err(|e| format!("准备日程搜索失败：{e}"))?;
        let rows = stmt
            .query_map(params![account, keyword, limit.clamp(1, 50)], row_to_event)
            .map_err(|e| format!("搜索日程失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取日程搜索结果失败：{e}"))
    }

    pub fn count(&self, account: &str, collection: &str) -> Result<u32, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.query_row(
            "SELECT COUNT(*) FROM calendar_events WHERE account_id = ?1 AND collection = ?2",
            params![account, collection],
            |row| row.get::<_, i64>(0),
        )
        .map(|value| value as u32)
        .map_err(|e| format!("统计日程失败：{e}"))
    }

    pub fn upsert_event(&self, account: &str, event: &CalendarEvent) -> Result<(), String> {
        let attendees = serde_json::to_string(&event.attendees)
            .map_err(|e| format!("序列化参会人失败：{e}"))?;
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.execute(
            "INSERT INTO calendar_events
               (account_id, collection, href, etag, uid, summary, location, description,
                start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, invite_html, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
             ON CONFLICT(account_id, href) DO UPDATE SET
               collection = excluded.collection,
               etag = excluded.etag,
               uid = excluded.uid,
               summary = excluded.summary,
               location = excluded.location,
               description = excluded.description,
               start_at = excluded.start_at,
               end_at = excluded.end_at,
               all_day = excluded.all_day,
               organizer = excluded.organizer,
               status = excluded.status,
               rrule = excluded.rrule,
               attendees = excluded.attendees,
               raw_ics = excluded.raw_ics,
               invite_html = excluded.invite_html,
               updated_at = excluded.updated_at",
            params![
                account,
                event.collection,
                event.href,
                event.etag,
                event.uid,
                event.summary,
                event.location,
                event.description,
                event.start_at,
                event.end_at,
                event.all_day as i64,
                event.organizer,
                event.status,
                event.rrule,
                attendees,
                event.raw_ics,
                event.invite_html,
                now_seconds(),
            ],
        )
        .map_err(|e| format!("写入日程失败：{e}"))?;
        Ok(())
    }

    pub fn remove_event(&self, account: &str, href: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.execute(
            "DELETE FROM calendar_events WHERE account_id = ?1 AND href = ?2",
            params![account, href],
        )
        .map_err(|e| format!("删除日程失败：{e}"))?;
        Ok(())
    }

    /// 删掉服务端已不存在的条目（同步时用来对齐删除）。
    /// `grace_seconds`：刚写入的记录在服务端列表里可能还没出现（Coremail 的
    /// Depth:1 列表有缓存），宽限期内不删，避免刚建就被同步“对齐”掉。
    pub fn remove_missing(
        &self,
        account: &str,
        collection: &str,
        keep: &[String],
        grace_seconds: i64,
    ) -> Result<u32, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        let cutoff = now_seconds() - grace_seconds;
        let mut existing = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT href FROM calendar_events
                      WHERE account_id = ?1 AND collection = ?2 AND updated_at < ?3",
                )
                .map_err(|e| format!("查询待删日程失败：{e}"))?;
            let rows = stmt
                .query_map(params![account, collection, cutoff], |row| row.get::<_, String>(0))
                .map_err(|e| format!("查询待删日程失败：{e}"))?;
            for row in rows {
                existing.push(row.map_err(|e| format!("读取待删日程失败：{e}"))?);
            }
        }
        let mut removed = 0;
        for href in existing {
            if !keep.iter().any(|value| value == &href) {
                conn.execute(
                    "DELETE FROM calendar_events WHERE account_id = ?1 AND href = ?2",
                    params![account, &href],
                )
                .map_err(|e| format!("删除失效日程失败：{e}"))?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    pub fn sync_ctag(&self, account: &str, collection: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.query_row(
            "SELECT ctag FROM calendar_sync WHERE account_id = ?1 AND collection = ?2",
            params![account, collection],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("读取日程同步游标失败：{e}"))
    }

    pub fn set_sync_ctag(
        &self,
        account: &str,
        collection: &str,
        ctag: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.execute(
            "INSERT INTO calendar_sync (account_id, collection, ctag, synced_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(account_id, collection) DO UPDATE SET
               ctag = excluded.ctag, synced_at = excluded.synced_at",
            params![account, collection, ctag, now_seconds()],
        )
        .map_err(|e| format!("写入日程同步游标失败：{e}"))?;
        Ok(())
    }

    /// 本地写入后把 ctag 清空，下一次同步强制拉一次服务端状态。
    pub fn invalidate(&self, account: &str, collection: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        conn.execute(
            "UPDATE calendar_sync SET ctag = '' WHERE account_id = ?1 AND collection = ?2",
            params![account, collection],
        )
        .map_err(|e| format!("重置日程同步游标失败：{e}"))?;
        Ok(())
    }

    /// iMIP REPLY：按 UID 更新参会人状态。
    pub fn update_partstat(
        &self,
        account: &str,
        uid: &str,
        email: &str,
        partstat: &str,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "日程库被锁住".to_string())?;
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT href, collection, attendees FROM calendar_events
                  WHERE account_id = ?1 AND uid = ?2",
                params![account, uid],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| format!("读取日程参会人失败：{e}"))?;
        let Some((_href, _collection, attendees)) = row else {
            return Ok(false);
        };
        let mut list: Vec<CalendarAttendee> =
            serde_json::from_str(&attendees).unwrap_or_default();
        let mut changed = false;
        for attendee in &mut list {
            if attendee.email.eq_ignore_ascii_case(email) {
                attendee.partstat = partstat.to_string();
                changed = true;
            }
        }
        if !changed {
            return Ok(false);
        }
        let encoded =
            serde_json::to_string(&list).map_err(|e| format!("序列化参会人失败：{e}"))?;
        conn.execute(
            "UPDATE calendar_events SET attendees = ?3, updated_at = ?4
              WHERE account_id = ?1 AND uid = ?2",
            params![account, uid, encoded, now_seconds()],
        )
        .map_err(|e| format!("更新参会人状态失败：{e}"))?;
        Ok(true)
    }
}

fn row_to_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<CalendarEvent> {
    let attendees: String = row.get(13)?;
    Ok(CalendarEvent {
        href: row.get(0)?,
        collection: row.get(1)?,
        etag: row.get(2)?,
        uid: row.get(3)?,
        summary: row.get(4)?,
        location: row.get(5)?,
        description: row.get(6)?,
        start_at: row.get(7)?,
        end_at: row.get(8)?,
        all_day: row.get::<_, i64>(9)? != 0,
        organizer: row.get(10)?,
        status: row.get(11)?,
        rrule: row.get(12)?,
        attendees: serde_json::from_str(&attendees).unwrap_or_default(),
        raw_ics: row.get(14)?,
        invite_html: row.get(15)?,
    })
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

/// 迁移只增不改：并行开发时新表/新列一律追加新版本。
fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取日程库版本失败：{e}"))?;
    if version < 1 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS calendar_events (
               account_id  TEXT    NOT NULL,
               collection  TEXT    NOT NULL,
               href        TEXT    NOT NULL,
               etag        TEXT    NOT NULL DEFAULT '',
               uid         TEXT    NOT NULL DEFAULT '',
               summary     TEXT    NOT NULL DEFAULT '',
               location    TEXT    NOT NULL DEFAULT '',
               description TEXT    NOT NULL DEFAULT '',
               start_at    INTEGER NOT NULL,
               end_at      INTEGER,
               all_day     INTEGER NOT NULL DEFAULT 0,
               organizer   TEXT    NOT NULL DEFAULT '',
               status      TEXT    NOT NULL DEFAULT '',
               rrule       TEXT    NOT NULL DEFAULT '',
               attendees   TEXT    NOT NULL DEFAULT '[]',
               raw_ics     TEXT    NOT NULL DEFAULT '',
               updated_at  INTEGER NOT NULL,
               PRIMARY KEY (account_id, href)
             );
             CREATE INDEX IF NOT EXISTS calendar_events_range
               ON calendar_events(account_id, start_at);
             CREATE INDEX IF NOT EXISTS calendar_events_uid
               ON calendar_events(account_id, uid);
             CREATE TABLE IF NOT EXISTS calendar_sync (
               account_id TEXT    NOT NULL,
               collection TEXT    NOT NULL,
               ctag       TEXT    NOT NULL DEFAULT '',
               synced_at  INTEGER NOT NULL,
               PRIMARY KEY (account_id, collection)
             );
             PRAGMA user_version = 1;
             COMMIT;",
        )
        .map_err(|e| format!("初始化日程库失败：{e}"))?;
    }
    if version < 2 {
        // 旧版本新建事件时用未编码的 UID 拼 href（含 `@`），而 CalDAV 同步拿到的是
        // `%40` 形式，同一 UID 在本地变成两行。清掉 iMIP 临时副本和同集合重复行，
        // 保留最近更新的一条（通常是服务端返回的规范 href）。
        conn.execute_batch(
            "BEGIN;
             DELETE FROM calendar_events
              WHERE href LIKE 'imip:%'
                AND EXISTS (
                  SELECT 1 FROM calendar_events AS real
                   WHERE real.account_id = calendar_events.account_id
                     AND real.uid = calendar_events.uid
                     AND real.href NOT LIKE 'imip:%'
                );
             DELETE FROM calendar_events
              WHERE uid <> '' AND href NOT LIKE 'imip:%'
                AND EXISTS (
                  SELECT 1 FROM calendar_events AS newer
                   WHERE newer.account_id = calendar_events.account_id
                     AND newer.collection = calendar_events.collection
                     AND newer.uid = calendar_events.uid
                     AND newer.href NOT LIKE 'imip:%'
                     AND (newer.updated_at > calendar_events.updated_at
                          OR (newer.updated_at = calendar_events.updated_at
                              AND newer.rowid > calendar_events.rowid))
                );
             PRAGMA user_version = 2;
             COMMIT;",
        )
        .map_err(|e| format!("清理日程重复数据失败：{e}"))?;
    }
    if version < 3 {
        // 会议邀请富文本正文：和 ICS 的 `X-YX-INVITE-HTML` 对应，旧事件默认空。
        let has_column = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(calendar_events)")
                .map_err(|e| format!("读取日程表结构失败：{e}"))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| format!("读取日程表结构失败：{e}"))?;
            let mut found = false;
            for row in rows {
                if row.map_err(|e| format!("读取日程表结构失败：{e}"))? == "invite_html" {
                    found = true;
                    break;
                }
            }
            found
        };
        if !has_column {
            conn.execute(
                "ALTER TABLE calendar_events ADD COLUMN invite_html TEXT NOT NULL DEFAULT ''",
                [],
            )
            .map_err(|e| format!("添加邀请正文列失败：{e}"))?;
        }
        conn.pragma_update(None, "user_version", 3)
            .map_err(|e| format!("写日程库版本失败：{e}"))?;
    }
    Ok(())
}

/// 全局搜索的日程源：只读本地 `calendar.db`。
#[tauri::command]
pub async fn calendar_search(
    db: State<'_, CalendarDb>,
    account_id: String,
    keyword: String,
    limit: Option<u32>,
) -> Result<Vec<CalendarEvent>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.search(&account_id, &keyword, limit.unwrap_or(20))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(href: &str, start_at: i64) -> CalendarEvent {
        CalendarEvent {
            href: href.into(),
            collection: "https://example.com/cas/default/".into(),
            etag: "\"e1\"".into(),
            uid: href.trim_end_matches(".ics").to_string(),
            summary: "会议".into(),
            location: "会议室".into(),
            description: String::new(),
            start_at,
            end_at: Some(start_at + 3_600_000),
            all_day: false,
            organizer: "me@example.com".into(),
            status: "CONFIRMED".into(),
            rrule: String::new(),
            attendees: vec![CalendarAttendee {
                name: "张三".into(),
                email: "zs@example.com".into(),
                partstat: "NEEDS-ACTION".into(),
                role: "REQ-PARTICIPANT".into(),
            }],
            raw_ics: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n".into(),
            invite_html: String::new(),
        }
    }

    #[test]
    fn search_matches_summary_location_and_attendees() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        let mut first = event("a.ics", 1_000);
        first.summary = "季度经营会".into();
        let mut second = event("b.ics", 2_000);
        second.summary = "项目复盘".into();
        second.location = "越秀大厦".into();
        let mut third = event("c.ics", 3_000);
        third.summary = "评审".into();
        third.attendees = vec![CalendarAttendee {
            name: "李四".into(),
            email: "lisi@example.com".into(),
            partstat: String::new(),
            role: String::new(),
        }];
        for item in [&first, &second, &third] {
            db.upsert_event(account, item).unwrap();
        }

        let by_summary = db.search(account, "经营", 10).unwrap();
        assert_eq!(by_summary.len(), 1);
        assert_eq!(by_summary[0].href, "a.ics");
        let by_location = db.search(account, "越秀", 10).unwrap();
        assert_eq!(by_location.len(), 1);
        assert_eq!(by_location[0].href, "b.ics");
        let by_attendee = db.search(account, "lisi@example.com", 10).unwrap();
        assert_eq!(by_attendee.len(), 1);
        assert_eq!(by_attendee[0].href, "c.ics");
        assert!(db.search("other@example.com", "经营", 10).unwrap().is_empty());
    }

    #[test]
    fn upsert_and_query_range() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        db.upsert_event(account, &event("a.ics", 1_000)).unwrap();
        db.upsert_event(account, &event("b.ics", 10_000_000)).unwrap();
        let got = db.events_between(account, 0, 2_000, None).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].href, "a.ics");
        assert_eq!(got[0].attendees.len(), 1);
        // 同一 href 覆盖写，不产生第二条。
        db.upsert_event(account, &event("a.ics", 1_500)).unwrap();
        assert_eq!(db.count(account, "https://example.com/cas/default/").unwrap(), 2);
    }

    #[test]
    fn collection_filter_keeps_selected_and_imip_copies() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        let default = "https://example.com/cas/default/";
        db.upsert_event(account, &event("a.ics", 1_000)).unwrap();
        let mut work = event("b.ics", 2_000);
        work.collection = "https://example.com/cas/work/".into();
        db.upsert_event(account, &work).unwrap();
        let mut imip = event("imip:x", 3_000);
        imip.collection = "imip:".into();
        db.upsert_event(account, &imip).unwrap();

        let got = db.events_between(account, 0, 10_000, Some(default)).unwrap();
        let hrefs: Vec<&str> = got.iter().map(|item| item.href.as_str()).collect();
        assert!(hrefs.contains(&"a.ics"));
        // 邮件里临时导入的日程没有真实集合，不能因为选了日历就藏起来。
        assert!(hrefs.contains(&"imip:x"));
        assert!(!hrefs.contains(&"b.ics"));
    }

    #[test]
    fn remove_missing_only_deletes_absent_hrefs() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        db.upsert_event(account, &event("a.ics", 1_000)).unwrap();
        db.upsert_event(account, &event("b.ics", 2_000)).unwrap();
        let removed = db
            .remove_missing(
                account,
                "https://example.com/cas/default/",
                &["a.ics".to_string()],
                -3600,
            )
            .unwrap();
        assert_eq!(removed, 1);
        assert!(db.event_by_href(account, "b.ics").unwrap().is_none());
    }

    #[test]
    fn sync_ctag_roundtrip_and_invalidate() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        let collection = "https://example.com/cas/default/";
        assert!(db.sync_ctag(account, collection).unwrap().is_none());
        db.set_sync_ctag(account, collection, "c1").unwrap();
        assert_eq!(db.sync_ctag(account, collection).unwrap().as_deref(), Some("c1"));
        db.invalidate(account, collection).unwrap();
        assert_eq!(db.sync_ctag(account, collection).unwrap().as_deref(), Some(""));
    }

    #[test]
    fn partstat_updates_matching_attendee() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        db.upsert_event(account, &event("a.ics", 1_000)).unwrap();
        assert!(db
            .update_partstat(account, "a", "ZS@example.com", "ACCEPTED")
            .unwrap());
        let got = db.event_by_href(account, "a.ics").unwrap().unwrap();
        assert_eq!(got.attendees[0].partstat, "ACCEPTED");
    }

    #[test]
    fn migrate_is_idempotent_and_sets_version() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 3);
    }

    #[test]
    fn migration_v3_adds_invite_html_without_losing_rows() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "DELETE FROM calendar_events;
             ALTER TABLE calendar_events DROP COLUMN invite_html;
             PRAGMA user_version = 2;
             INSERT INTO calendar_events
               (account_id, collection, href, etag, uid, summary, location, description,
                start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, updated_at)
             VALUES
               ('me@example.com', 'https://e/cas/default/', 'https://e/cas/default/a.ics',
                '', 'a', '旧会议', '', '', 1000, 2000, 0, '', 'CONFIRMED', '', '[]', '', 10);",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let event = CalendarDb {
            conn: Arc::new(Mutex::new(conn)),
        }
        .event_by_href("me@example.com", "https://e/cas/default/a.ics")
        .unwrap()
        .unwrap();
        assert_eq!(event.summary, "旧会议");
        assert_eq!(event.invite_html, "");
    }

    #[test]
    fn remove_duplicates_cleans_same_collection_and_imip_rows() {
        let db = CalendarDb::open_memory().unwrap();
        let account = "me@example.com";
        let collection = "https://example.com/cas/default/";
        let mut raw = event("a@yx.ics", 1_000);
        raw.uid = "a@yx".into();
        let mut encoded = event("a%40yx.ics", 1_000);
        encoded.uid = "a@yx".into();
        let mut imip = event("imip:a@yx", 1_000);
        imip.uid = "a@yx".into();
        imip.collection = "imip:".into();
        let mut other = event("other/b@yx.ics", 1_000);
        other.uid = "a@yx".into();
        other.collection = "https://example.com/cas/work/".into();
        for item in [&raw, &encoded, &imip, &other] {
            db.upsert_event(account, item).unwrap();
        }
        let removed = db
            .remove_duplicates(account, "a@yx", collection, &encoded.href)
            .unwrap();
        assert_eq!(removed, 2);
        let got = db.events_between(account, 0, 2_000, None).unwrap();
        let hrefs: Vec<&str> = got.iter().map(|item| item.href.as_str()).collect();
        assert!(hrefs.contains(&"a%40yx.ics"));
        assert!(hrefs.contains(&"other/b@yx.ics"));
        assert!(!hrefs.contains(&"a@yx.ics"));
        assert!(!hrefs.contains(&"imip:a@yx"));
    }

    #[test]
    fn migration_v2_dedupes_legacy_events() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        // 模拟旧库：同 UID 的未编码 href 与编码 href 各一条，另有 imip 副本。
        conn.execute_batch(
            "DELETE FROM calendar_events;
             INSERT INTO calendar_events
               (account_id, collection, href, etag, uid, summary, location, description,
                start_at, end_at, all_day, organizer, status, rrule, attendees, raw_ics, updated_at)
             VALUES
               ('me@example.com', 'https://e/cas/default/', 'https://e/cas/default/a@yx.ics',
                '', 'a@yx', '会议', '', '', 1000, 2000, 0, '', 'CONFIRMED', '', '[]', '', 10),
               ('me@example.com', 'https://e/cas/default/', 'https://e/cas/default/a%40yx.ics',
                '', 'a@yx', '会议', '', '', 1000, 2000, 0, '', 'CONFIRMED', '', '[]', '', 20),
               ('me@example.com', 'imip:', 'imip:a@yx',
                '', 'a@yx', '会议', '', '', 1000, 2000, 0, '', 'CONFIRMED', '', '[]', '', 30);
             PRAGMA user_version = 1;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let mut stmt = conn
            .prepare("SELECT href FROM calendar_events ORDER BY href")
            .unwrap();
        let hrefs: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(hrefs, vec!["https://e/cas/default/a%40yx.ics"]);
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 3);
    }
}
