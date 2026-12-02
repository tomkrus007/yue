//! 企业通讯录本地缓存（独立 `contacts.db`）。
//!
//! 为什么单独一个库（见 `doc/Coremail并行开发规划.md` §5.2）：通讯录缓存是
//! `oab:*` 私有接口的产物，随时可能因为服务端改版失效并被整体丢弃；和 `mail.db`
//! （邮件本体）、`yx.db`（IM/配置）放在一起会让三边的 `user_version` 互相牵着走。
//!
//! 只做缓存，不做协议：`oab:*` 的调用在 `oab.rs`，这里只负责把结果落盘与按需回读。
//! 所有查询按 `account_id` 隔离，切号不会看到上一个人的组织树。
//!
//! 迁移约定：只增不改，新版本往下追加 `if version < n`；已登记的下一个可用版本见
//! `doc/Coremail并行开发规划.md`。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// 组织树的一个节点（只存部门；成员按需另存）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirNode {
    /// 组织树全路径（本地主键 / 面包屑）；发给 `listEx` 前要用 `oab::remote_dn` 折算。
    pub dn: String,
    /// 父节点 dn，根节点为空串（前端按它组树）。
    pub parent_dn: String,
    pub name: String,
    pub child_count: u32,
    /// 部门邮箱（本租户实测是空的，保留字段以防后续有）。
    pub email: Option<String>,
}

/// 通讯录成员（内部用户 `U` / 外部联系人 `X`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    /// 服务端 `@id`，同一部门内唯一。
    pub id: String,
    /// `U`（内部用户）/ `X`（外部联系人）。
    pub kind: String,
    pub name: String,
    pub email: String,
}

/// 一次组织树读取的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeSnapshot {
    /// 实际读到的是哪个账号的缓存（请求的账号没数据时会回退到最近同步的账号）。
    pub account: String,
    pub nodes: Vec<DirNode>,
    /// 组织树上次同步时间（Unix 秒）；0 表示从未同步。
    pub synced_at: i64,
    /// 全量成员上次同步时间（Unix 秒）；0 表示还没做过全量同步。
    pub members_synced_at: i64,
    /// 本地库里的成员总数。
    pub member_total: u32,
}

/// 本地搜索命中：成员 + 所在部门（写信/日程补全、通讯录搜索都用它）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberHit {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub email: String,
    /// 直属部门 dn（组织树的完整路径）。
    pub dept_dn: String,
    /// 直属部门名；组织树里查不到时为空串。
    pub dept_name: String,
}

/// 邮箱 → 姓名的批量结果（邮件页把收件人/抄送显示成名字用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NameMatch {
    /// 小写邮箱。
    pub email: String,
    pub name: String,
}

/// 一个部门的成员读取结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberSnapshot {
    pub dn: String,
    pub members: Vec<Member>,
    /// 服务端给的直属成员总数（可能大于本次返回条数）。
    pub total: u32,
    pub fetched_at: i64,
}

#[derive(Clone)]
pub struct ContactsDb {
    conn: Arc<Mutex<Connection>>,
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    Ok(dir.join("contacts.db"))
}

fn open_at(path: &std::path::Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("打开通讯录库失败：{e}"))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("初始化通讯录库失败：{e}"))?;
    migrate(&conn)?;
    Ok(conn)
}

impl ContactsDb {
    pub fn open(app: &AppHandle) -> Result<Self, String> {
        let conn = open_at(&database_path(app)?)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开内存库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// 测试用：按文件路径打开，验证重启后缓存仍在。
    #[cfg(test)]
    pub(crate) fn from_path(path: &std::path::Path) -> Result<Self, String> {
        Ok(Self {
            conn: Arc::new(Mutex::new(open_at(path)?)),
        })
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn.lock().map_err(|_| "通讯录库不可用".to_string())
    }

    /// 整体替换组织树：`oab:getDirectories` 每次给的都是全量，逐条 diff 没有意义。
    pub fn replace_tree(
        &self,
        account_id: &str,
        nodes: &[DirNode],
        synced_at: i64,
    ) -> Result<(), String> {
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始组织树事务失败：{e}"))?;
        tx.execute("DELETE FROM oab_directory WHERE account_id = ?1", params![account_id])
            .map_err(|e| format!("清理组织树失败：{e}"))?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR REPLACE INTO oab_directory
                       (account_id, dn, parent_dn, name, child_count, email, seq)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(|e| format!("准备写入组织树失败：{e}"))?;
            for (index, node) in nodes.iter().enumerate() {
                stmt.execute(params![
                    account_id,
                    node.dn,
                    node.parent_dn,
                    node.name,
                    node.child_count,
                    node.email,
                    index as i64,
                ])
                .map_err(|e| format!("写入组织树失败：{e}"))?;
            }
        }
        tx.execute(
            "INSERT INTO oab_meta (account_id, tree_synced_at, tree_nodes)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(account_id) DO UPDATE SET
               tree_synced_at = excluded.tree_synced_at,
               tree_nodes     = excluded.tree_nodes",
            params![account_id, synced_at, nodes.len() as i64],
        )
        .map_err(|e| format!("记录组织树同步时间失败：{e}"))?;
        tx.commit()
            .map_err(|e| format!("提交组织树失败：{e}"))?;
        Ok(())
    }

    /// 最近同步过的账号（所有账号都没数据时返回空串）。
    ///
    /// 写信补全、日程参会人拿不到通讯录会话，不知道当前是哪个账号，靠它回退。
    pub fn latest_account(&self) -> Result<String, String> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT account_id FROM oab_meta
              ORDER BY MAX(members_synced_at, tree_synced_at) DESC LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map(|value| value.unwrap_or_default())
        .map_err(|e| format!("读取通讯录账号失败：{e}"))
    }

    /// 读缓存的组织树（按写入顺序，父节点一定在前）。
    pub fn tree(&self, account_id: &str) -> Result<TreeSnapshot, String> {
        let conn = self.conn()?;
        let (synced_at, members_synced_at, member_total): (i64, i64, i64) = conn
            .query_row(
                "SELECT tree_synced_at, members_synced_at, member_total
                   FROM oab_meta WHERE account_id = ?1",
                params![account_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| format!("读取组织树同步时间失败：{e}"))?
            .unwrap_or((0, 0, 0));
        let mut stmt = conn
            .prepare(
                "SELECT dn, parent_dn, name, child_count, email
                   FROM oab_directory WHERE account_id = ?1 ORDER BY seq ASC",
            )
            .map_err(|e| format!("准备读取组织树失败：{e}"))?;
        let nodes = stmt
            .query_map(params![account_id], |row| {
                Ok(DirNode {
                    dn: row.get(0)?,
                    parent_dn: row.get(1)?,
                    name: row.get(2)?,
                    child_count: row.get::<_, i64>(3)?.max(0) as u32,
                    email: row.get(4)?,
                })
            })
            .map_err(|e| format!("读取组织树失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取组织树失败：{e}"))?;
        Ok(TreeSnapshot {
            account: account_id.to_string(),
            nodes,
            synced_at,
            members_synced_at,
            member_total: member_total.max(0) as u32,
        })
    }

    /// 写某个部门的成员列表（整体替换，避免分页残留）。
    pub fn put_members(
        &self,
        account_id: &str,
        dn: &str,
        members: &[Member],
        total: u32,
        fetched_at: i64,
    ) -> Result<(), String> {
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始成员事务失败：{e}"))?;
        tx.execute(
            "DELETE FROM oab_member WHERE account_id = ?1 AND dn = ?2",
            params![account_id, dn],
        )
        .map_err(|e| format!("清理成员失败：{e}"))?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR REPLACE INTO oab_member
                       (account_id, dn, member_id, kind, name, email, seq)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(|e| format!("准备写入成员失败：{e}"))?;
            for (index, member) in members.iter().enumerate() {
                stmt.execute(params![
                    account_id,
                    dn,
                    member.id,
                    member.kind,
                    member.name,
                    member.email,
                    index as i64,
                ])
                .map_err(|e| format!("写入成员失败：{e}"))?;
            }
        }
        tx.execute(
            "INSERT INTO oab_member_meta (account_id, dn, fetched_at, total)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(account_id, dn) DO UPDATE SET
               fetched_at = excluded.fetched_at,
               total      = excluded.total",
            params![account_id, dn, fetched_at, total],
        )
        .map_err(|e| format!("记录成员同步时间失败：{e}"))?;
        tx.commit().map_err(|e| format!("提交成员缓存失败：{e}"))?;
        Ok(())
    }

    /// 读缓存成员；没拉过返回 `Ok(None)`（空部门是 `Some(空 + total=0)`）。
    pub fn members(&self, account_id: &str, dn: &str) -> Result<Option<MemberSnapshot>, String> {
        let conn = self.conn()?;
        let meta: Option<(i64, i64)> = conn
            .query_row(
                "SELECT fetched_at, total FROM oab_member_meta
                  WHERE account_id = ?1 AND dn = ?2",
                params![account_id, dn],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("读取成员同步时间失败：{e}"))?;
        let Some((fetched_at, total)) = meta else {
            return Ok(None);
        };
        let mut stmt = conn
            .prepare(
                "SELECT member_id, kind, name, email FROM oab_member
                  WHERE account_id = ?1 AND dn = ?2 ORDER BY seq ASC",
            )
            .map_err(|e| format!("准备读取成员失败：{e}"))?;
        let members = stmt
            .query_map(params![account_id, dn], |row| {
                Ok(Member {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    name: row.get(2)?,
                    email: row.get(3)?,
                })
            })
            .map_err(|e| format!("读取成员失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取成员失败：{e}"))?;
        Ok(Some(MemberSnapshot {
            dn: dn.to_string(),
            members,
            total: total.max(0) as u32,
            fetched_at,
        }))
    }

    /// 全量成员同步收尾：删掉组织树里已经没有的部门成员，重算总数，必要时记同步时间。
    ///
    /// 单个部门在同步过程中就会 `put_members` 落盘，所以中途取消也能留下已拿到的部分；
    /// 只有真正跑完（`synced_at = Some(..)`）才更新「上次全量同步」。
    pub fn finalize_members(
        &self,
        account_id: &str,
        synced_at: Option<i64>,
    ) -> Result<(u32, i64), String> {
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始成员收尾事务失败：{e}"))?;
        tx.execute(
            "DELETE FROM oab_member
              WHERE account_id = ?1
                AND dn NOT IN (SELECT dn FROM oab_directory WHERE account_id = ?1)",
            params![account_id],
        )
        .map_err(|e| format!("清理过期部门成员失败：{e}"))?;
        tx.execute(
            "DELETE FROM oab_member_meta
              WHERE account_id = ?1
                AND dn NOT IN (SELECT dn FROM oab_directory WHERE account_id = ?1)",
            params![account_id],
        )
        .map_err(|e| format!("清理过期部门成员时间失败：{e}"))?;
        let total: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM oab_member WHERE account_id = ?1",
                params![account_id],
                |row| row.get(0),
            )
            .map_err(|e| format!("统计成员数失败：{e}"))?;
        if let Some(stamp) = synced_at {
            tx.execute(
                "INSERT INTO oab_meta (account_id, tree_synced_at, tree_nodes, members_synced_at, member_total)
                 VALUES (?1, 0, 0, ?2, ?3)
                 ON CONFLICT(account_id) DO UPDATE SET
                   members_synced_at = excluded.members_synced_at,
                   member_total      = excluded.member_total",
                params![account_id, stamp, total],
            )
            .map_err(|e| format!("记录成员同步时间失败：{e}"))?;
        } else {
            tx.execute(
                "UPDATE oab_meta SET member_total = ?2 WHERE account_id = ?1",
                params![account_id, total],
            )
            .map_err(|e| format!("更新成员总数失败：{e}"))?;
        }
        let stamp: i64 = tx
            .query_row(
                "SELECT members_synced_at FROM oab_meta WHERE account_id = ?1",
                params![account_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("读取成员同步时间失败：{e}"))?
            .unwrap_or(0);
        tx.commit()
            .map_err(|e| format!("提交成员收尾失败：{e}"))?;
        Ok((total.max(0) as u32, stamp))
    }

    /// 本地搜索（姓名 / 邮箱 / 账号，子串匹配）。
    ///
    /// `account_id` 为空时用「最近同步过成员的那个账号」：写信补全、日程参会人这些
    /// 调用点拿不到通讯录会话，不该逼它们先算账号。
    pub fn search_members(
        &self,
        account_id: Option<&str>,
        keyword: &str,
        limit: u32,
    ) -> Result<Vec<MemberHit>, String> {
        let keyword = keyword.trim();
        if keyword.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn()?;
        let account = resolve_account(&conn, account_id)?;
        if account.is_empty() {
            return Ok(Vec::new());
        }
        let contains = format!("%{}%", escape_like(keyword));
        let prefix = format!("{}%", escape_like(keyword));
        let mut stmt = conn
            .prepare(
                "SELECT m.member_id, m.kind, m.name, m.email, m.dn, COALESCE(d.name, '')
                   FROM oab_member m
                   LEFT JOIN oab_directory d
                     ON d.account_id = m.account_id AND d.dn = m.dn
                  WHERE m.account_id = ?1
                    AND (m.name LIKE ?2 ESCAPE '\\'
                      OR m.email LIKE ?2 ESCAPE '\\'
                      OR m.member_id LIKE ?2 ESCAPE '\\')
                  ORDER BY
                    CASE WHEN m.name LIKE ?3 ESCAPE '\\'
                           OR m.email LIKE ?3 ESCAPE '\\' THEN 0 ELSE 1 END,
                    m.name ASC, m.email ASC
                  LIMIT ?4",
            )
            .map_err(|e| format!("准备本地搜索失败：{e}"))?;
        let hits = stmt
            .query_map(
                params![account, contains, prefix, limit.max(1) as i64],
                |row| {
                    Ok(MemberHit {
                        id: row.get(0)?,
                        kind: row.get(1)?,
                        name: row.get(2)?,
                        email: row.get(3)?,
                        dept_dn: row.get(4)?,
                        dept_name: row.get(5)?,
                    })
                },
            )
            .map_err(|e| format!("本地搜索失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("本地搜索失败：{e}"))?;
        Ok(hits)
    }

    /// 按邮箱精确批量取姓名（邮件正文的收件人/抄送显示名）。
    ///
    /// 只查本地库，不联网；同一邮箱出现在多个部门时取第一个非空姓名。
    /// `account_id` 语义同 [`Self::search_members`]。
    pub fn names_by_emails(
        &self,
        account_id: Option<&str>,
        emails: &[String],
    ) -> Result<Vec<NameMatch>, String> {
        let mut wanted: Vec<String> = Vec::new();
        for email in emails {
            let email = email.trim().to_ascii_lowercase();
            if !email.is_empty() && !wanted.contains(&email) {
                wanted.push(email);
            }
        }
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn()?;
        let account = resolve_account(&conn, account_id)?;
        if account.is_empty() {
            return Ok(Vec::new());
        }
        let mut stmt = conn
            .prepare(
                "SELECT m.name FROM oab_member m
                  WHERE m.account_id = ?1 AND LOWER(m.email) = ?2
                    AND TRIM(m.name) <> ''
                  LIMIT 1",
            )
            .map_err(|e| format!("准备姓名查询失败：{e}"))?;
        let mut hits = Vec::new();
        for email in wanted {
            let name: Option<String> = stmt
                .query_row(params![account, email], |row| row.get(0))
                .optional()
                .map_err(|e| format!("查询成员姓名失败：{e}"))?;
            if let Some(name) = name {
                hits.push(NameMatch { email, name });
            }
        }
        Ok(hits)
    }

    /// 退出通讯录会话时清掉本人缓存（组织树是公司公开信息，但缓存跟着账号走更安全）。
    pub fn clear(&self, account_id: &str) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM oab_directory WHERE account_id = ?1", params![account_id])
            .map_err(|e| format!("清理组织树失败：{e}"))?;
        conn.execute("DELETE FROM oab_member WHERE account_id = ?1", params![account_id])
            .map_err(|e| format!("清理成员失败：{e}"))?;
        conn.execute(
            "DELETE FROM oab_member_meta WHERE account_id = ?1",
            params![account_id],
        )
        .map_err(|e| format!("清理成员时间失败：{e}"))?;
        conn.execute("DELETE FROM oab_meta WHERE account_id = ?1", params![account_id])
            .map_err(|e| format!("清理组织树时间失败：{e}"))?;
        Ok(())
    }
}

/// 解析查询用的账号：优先调用方传入的，否则取最近同步过的账号（空串表示没有缓存）。
fn resolve_account(conn: &Connection, account_id: Option<&str>) -> Result<String, String> {
    match account_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => Ok(id.to_ascii_lowercase()),
        None => Ok(conn
            .query_row(
                "SELECT account_id FROM oab_meta
                  ORDER BY MAX(members_synced_at, tree_synced_at) DESC LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("读取通讯录账号失败：{e}"))?
            .unwrap_or_default()),
    }
}

/// `LIKE` 的通配符转义（`ESCAPE '\'`）。
fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    for ch in input.chars() {
        if ch == '\\' || ch == '%' || ch == '_' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取通讯录库版本失败：{e}"))?;
    if version < 1 {
        // v1：组织树 + 部门成员 + 各自的同步时间。`seq` 保证回读顺序与接口一致。
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS oab_meta (
               account_id     TEXT    NOT NULL PRIMARY KEY,
               tree_synced_at INTEGER NOT NULL,
               tree_nodes     INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS oab_directory (
               account_id  TEXT    NOT NULL,
               dn          TEXT    NOT NULL,
               parent_dn   TEXT    NOT NULL,
               name        TEXT    NOT NULL,
               child_count INTEGER NOT NULL DEFAULT 0,
               email       TEXT,
               seq         INTEGER NOT NULL,
               PRIMARY KEY (account_id, dn)
             );
             CREATE INDEX IF NOT EXISTS oab_directory_parent
               ON oab_directory(account_id, parent_dn, seq);
             CREATE TABLE IF NOT EXISTS oab_member_meta (
               account_id TEXT    NOT NULL,
               dn         TEXT    NOT NULL,
               fetched_at INTEGER NOT NULL,
               total      INTEGER NOT NULL,
               PRIMARY KEY (account_id, dn)
             );
             CREATE TABLE IF NOT EXISTS oab_member (
               account_id TEXT    NOT NULL,
               dn         TEXT    NOT NULL,
               member_id  TEXT    NOT NULL,
               kind       TEXT    NOT NULL,
               name       TEXT    NOT NULL,
               email      TEXT    NOT NULL,
               seq        INTEGER NOT NULL,
               PRIMARY KEY (account_id, dn, member_id)
             );
             PRAGMA user_version = 1;
             COMMIT;",
        )
        .map_err(|e| format!("迁移通讯录库失败：{e}"))?;
    }
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取通讯录库版本失败：{e}"))?;
    if version < 2 {
        // v2：全量成员同步（整库可搜索）。`oab_meta` 记「上次全量同步 / 本地总人数」，
        // 搜索按姓名、邮箱走索引。
        conn.execute_batch(
            "BEGIN;
             ALTER TABLE oab_meta ADD COLUMN members_synced_at INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE oab_meta ADD COLUMN member_total      INTEGER NOT NULL DEFAULT 0;
             CREATE INDEX IF NOT EXISTS oab_member_search
               ON oab_member(account_id, name, email);
             PRAGMA user_version = 2;
             COMMIT;",
        )
        .map_err(|e| format!("迁移通讯录库到 v2 失败：{e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(dn: &str, parent: &str, name: &str) -> DirNode {
        DirNode {
            dn: dn.to_string(),
            parent_dn: parent.to_string(),
            name: name.to_string(),
            child_count: 0,
            email: None,
        }
    }

    fn member(id: &str, name: &str) -> Member {
        Member {
            id: id.to_string(),
            kind: "U".to_string(),
            name: name.to_string(),
            email: format!("{id}@yuexiu-finance.com"),
        }
    }

    #[test]
    fn tree_round_trips_in_insert_order() {
        let db = ContactsDb::in_memory().unwrap();
        let nodes = vec![node("a", "", "越秀资本"), node("a/1", "a", "办公室")];
        db.replace_tree("me@x", &nodes, 100).unwrap();
        let snapshot = db.tree("me@x").unwrap();
        assert_eq!(snapshot.nodes, nodes);
        assert_eq!(snapshot.synced_at, 100);
    }

    #[test]
    fn replace_tree_drops_removed_nodes() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("me@x", &[node("a", "", "旧"), node("a/1", "a", "旧部门")], 1)
            .unwrap();
        db.replace_tree("me@x", &[node("a", "", "新")], 2).unwrap();
        let snapshot = db.tree("me@x").unwrap();
        assert_eq!(snapshot.nodes.len(), 1);
        assert_eq!(snapshot.nodes[0].name, "新");
        assert_eq!(snapshot.synced_at, 2);
    }

    #[test]
    fn accounts_are_isolated() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("a@x", &[node("a", "", "甲")], 1).unwrap();
        db.replace_tree("b@x", &[node("a", "", "乙")], 2).unwrap();
        assert_eq!(db.tree("a@x").unwrap().nodes[0].name, "甲");
        assert_eq!(db.tree("b@x").unwrap().nodes[0].name, "乙");
    }

    #[test]
    fn members_round_trip_and_keep_total() {
        let db = ContactsDb::in_memory().unwrap();
        db.put_members("me@x", "a/1", &[member("zhang.san", "张三")], 7, 42)
            .unwrap();
        let snapshot = db.members("me@x", "a/1").unwrap().expect("已拉过");
        assert_eq!(snapshot.members.len(), 1);
        assert_eq!(snapshot.members[0].email, "zhang.san@yuexiu-finance.com");
        assert_eq!(snapshot.total, 7);
        assert_eq!(snapshot.fetched_at, 42);
    }

    #[test]
    fn empty_department_is_cached_but_missing_is_none() {
        let db = ContactsDb::in_memory().unwrap();
        assert!(db.members("me@x", "a/1").unwrap().is_none());
        db.put_members("me@x", "a/1", &[], 0, 1).unwrap();
        let snapshot = db.members("me@x", "a/1").unwrap().unwrap();
        assert!(snapshot.members.is_empty());
        assert_eq!(snapshot.total, 0);
    }

    #[test]
    fn put_members_replaces_previous_page() {
        let db = ContactsDb::in_memory().unwrap();
        db.put_members("me@x", "a/1", &[member("old", "旧的")], 1, 1)
            .unwrap();
        db.put_members("me@x", "a/1", &[member("new", "新的")], 1, 2)
            .unwrap();
        let snapshot = db.members("me@x", "a/1").unwrap().unwrap();
        assert_eq!(snapshot.members.len(), 1);
        assert_eq!(snapshot.members[0].id, "new");
    }

    #[test]
    fn clear_removes_tree_and_members_for_one_account() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("a@x", &[node("a", "", "甲")], 1).unwrap();
        db.put_members("a@x", "a", &[member("u1", "甲")], 1, 1).unwrap();
        db.replace_tree("b@x", &[node("a", "", "乙")], 1).unwrap();
        db.clear("a@x").unwrap();
        assert_eq!(db.tree("a@x").unwrap().synced_at, 0);
        assert!(db.members("a@x", "a").unwrap().is_none());
        assert_eq!(db.tree("b@x").unwrap().nodes.len(), 1);
    }

    #[test]
    fn finalize_prunes_stale_departments_and_counts() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("me@x", &[node("a", "", "甲"), node("a/1", "a", "子")], 10)
            .unwrap();
        db.put_members("me@x", "a/1", &[member("u1", "张三")], 1, 10)
            .unwrap();
        // 组织树里已经没有的部门：同步末尾应当被清掉
        db.put_members("me@x", "a/9", &[member("u2", "李四")], 1, 10)
            .unwrap();
        let (total, stamp) = db.finalize_members("me@x", Some(20)).unwrap();
        assert_eq!(total, 1);
        assert_eq!(stamp, 20);
        assert!(db.members("me@x", "a/9").unwrap().is_none());
        let snapshot = db.tree("me@x").unwrap();
        assert_eq!(snapshot.members_synced_at, 20);
        assert_eq!(snapshot.member_total, 1);
    }

    #[test]
    fn finalize_without_stamp_keeps_previous_sync_time() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("me@x", &[node("a", "", "甲")], 1).unwrap();
        db.finalize_members("me@x", Some(30)).unwrap();
        let (total, stamp) = db.finalize_members("me@x", None).unwrap();
        assert_eq!(total, 0);
        assert_eq!(stamp, 30);
    }

    #[test]
    fn search_matches_name_email_and_member_id() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("me@x", &[node("a/1", "a", "信息技术部")], 1)
            .unwrap();
        db.put_members(
            "me@x",
            "a/1",
            &[
                member("peng.zhiqiang", "彭志强"),
                member("li.si", "李四"),
            ],
            2,
            1,
        )
        .unwrap();
        let by_name = db.search_members(Some("me@x"), "彭", 10).unwrap();
        assert_eq!(by_name.len(), 1);
        assert_eq!(by_name[0].email, "peng.zhiqiang@yuexiu-finance.com");
        assert_eq!(by_name[0].dept_name, "信息技术部");
        assert_eq!(by_name[0].dept_dn, "a/1");
        // 邮箱不分大小写；账号也能搜
        assert_eq!(db.search_members(Some("me@x"), "PENG.ZHI", 10).unwrap().len(), 1);
        assert_eq!(db.search_members(Some("me@x"), "li.si", 10).unwrap().len(), 1);
        // 前缀命中排在子串命中之前
        let hits = db.search_members(Some("me@x"), "li", 10).unwrap();
        assert_eq!(hits[0].name, "李四");
        assert!(db.search_members(Some("me@x"), "王", 10).unwrap().is_empty());
        assert!(db.search_members(Some("me@x"), "", 10).unwrap().is_empty());
    }

    #[test]
    fn search_without_account_uses_latest_synced() {
        let db = ContactsDb::in_memory().unwrap();
        for (account, stamp) in [("old@x", 10), ("new@x", 20)] {
            db.replace_tree(account, &[node("a/1", "a", "部门")], stamp)
                .unwrap();
            db.put_members(account, "a/1", &[member("u1", "张三")], 1, stamp)
                .unwrap();
        }
        let hits = db.search_members(None, "张三", 10).unwrap();
        assert_eq!(hits.len(), 1, "只该命中最近同步的账号，不该两个账号各一条");
        let hits = db.search_members(Some("old@x"), "张三", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(db.search_members(None, "%", 10).unwrap().is_empty(), "通配符要转义");
    }

    #[test]
    fn names_by_emails_matches_case_insensitively() {
        let db = ContactsDb::in_memory().unwrap();
        db.replace_tree("me@x", &[node("a/1", "a", "部门")], 1).unwrap();
        db.put_members("me@x", "a/1", &[member("peng.zhiqiang", "彭志强")], 1, 1)
            .unwrap();
        let hits = db
            .names_by_emails(
                Some("me@x"),
                &[
                    "PENG.ZHIQIANG@yuexiu-finance.com".to_string(),
                    "nobody@yuexiu-finance.com".to_string(),
                ],
            )
            .unwrap();
        assert_eq!(hits.len(), 1, "查不到的邮箱不返回");
        assert_eq!(hits[0].email, "peng.zhiqiang@yuexiu-finance.com");
        assert_eq!(hits[0].name, "彭志强");
        assert!(db.names_by_emails(Some("me@x"), &[]).unwrap().is_empty());
    }

    #[test]
    fn migrate_upgrades_v1_database_in_place() {
        let dir = std::env::temp_dir().join(format!("yx-contacts-v1-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("contacts.db");
        {
            // 手搓一个 v1 库（只建迁移会用到的表与列）
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE oab_meta (
                   account_id TEXT NOT NULL PRIMARY KEY,
                   tree_synced_at INTEGER NOT NULL,
                   tree_nodes INTEGER NOT NULL);
                 CREATE TABLE oab_member (
                   account_id TEXT NOT NULL,
                   dn TEXT NOT NULL,
                   member_id TEXT NOT NULL,
                   kind TEXT NOT NULL,
                   name TEXT NOT NULL,
                   email TEXT NOT NULL,
                   seq INTEGER NOT NULL,
                   PRIMARY KEY (account_id, dn, member_id));
                 CREATE TABLE oab_directory (
                   account_id TEXT NOT NULL,
                   dn TEXT NOT NULL,
                   parent_dn TEXT NOT NULL,
                   name TEXT NOT NULL,
                   child_count INTEGER NOT NULL DEFAULT 0,
                   email TEXT,
                   seq INTEGER NOT NULL,
                   PRIMARY KEY (account_id, dn));
                 CREATE TABLE oab_member_meta (
                   account_id TEXT NOT NULL,
                   dn TEXT NOT NULL,
                   fetched_at INTEGER NOT NULL,
                   total INTEGER NOT NULL,
                   PRIMARY KEY (account_id, dn));
                 INSERT INTO oab_meta VALUES ('me@x', 5, 1);
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        }
        let db = ContactsDb::from_path(&path).unwrap();
        let snapshot = db.tree("me@x").unwrap();
        assert_eq!(snapshot.synced_at, 5, "升级不该丢 v1 的同步时间");
        assert_eq!(snapshot.members_synced_at, 0);
        db.put_members("me@x", "a/1", &[member("u1", "张三")], 1, 9)
            .unwrap();
        assert_eq!(db.search_members(Some("me@x"), "张三", 5).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_is_idempotent_and_survives_reopen() {
        let dir = std::env::temp_dir().join(format!("yx-contacts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("contacts.db");
        {
            let db = ContactsDb::from_path(&path).unwrap();
            db.replace_tree("me@x", &[node("a", "", "甲")], 5).unwrap();
        }
        // 重开一次：迁移不应报错，数据应还在。
        let db = ContactsDb::from_path(&path).unwrap();
        assert_eq!(db.tree("me@x").unwrap().nodes.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
