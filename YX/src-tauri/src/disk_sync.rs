//! 云盘「同步到本地」的 Rust 侧持久化与文件通道。
//!
//! 独立 `disk_sync.db`（与 `yx.db` / `calendar.db` / `mail.db` 分开）：
//! - `sync_tasks`：目录级单向下行镜像任务（按 `account_id` 隔离）；
//! - `sync_entries`：以远端 id 为键保存相对路径与本地同步元数据；
//! - `sync_runs`：预留同步运行记录。
//!
//! 文件正文只走 Tauri 原始字节通道（`InvokeBody::Raw`），与 `store_download.rs`
//! 同模式：前端用 plugin-http 下载流式分片，Rust 负责临时文件、原子替换、
//! 冲突备份与路径安全。不保存任何 token / URL。

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

/// 单个分片上限 1 MiB（与 `store_download` 一致）。
const MAX_CHUNK: usize = 1024 * 1024;
/// 相对路径最大层级。
const MAX_REL_DEPTH: usize = 32;
/// 冲突备份目录名（位于任务根目录下）。
const CONFLICT_DIR: &str = ".yx-conflict";
/// 未完成分片临时文件后缀。
const PART_SUFFIX: &str = ".yx-sync-part";
const VALID_STATUSES: [&str; 5] = ["idle", "syncing", "paused", "error", "abandoned"];
const VALID_POLICIES: [&str; 3] = ["backup_and_overwrite", "skip", "local_overwrite_cloud"];
const VALID_MODES: [&str; 2] = ["download_only", "bidirectional"];
/// 默认忽略规则：分号/逗号分隔的后缀、`~$` 前缀或通配符（`*`/`?`）。
const DEFAULT_IGNORE_PATTERNS: &str = ".DS_Store;.saving;.partial;.download;.tmp;~$";

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn mtime_millis(metadata: &std::fs::Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_millis() as i64)
}

fn gen_id(prefix: &str) -> String {
    let millis = now_millis();
    let counter = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("{prefix}-{millis:x}-{counter:x}-{pid:x}")
}

// ---------------------------------------------------------------------------
// 数据结构（JSON 统一 camelCase）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTask {
    pub id: String,
    pub account_id: String,
    pub drive_kind: String,
    pub dir_id: String,
    pub dir_name: String,
    pub server_label: String,
    pub local_path: String,
    pub mode: String,
    pub conflict_policy: String,
    pub ignore_patterns: String,
    pub max_file_size_mb: Option<f64>,
    pub status: String,
    pub last_sync_at: Option<i64>,
    pub last_error: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEntry {
    pub task_id: String,
    pub remote_id: String,
    pub parent_remote_id: Option<String>,
    pub rel_path: String,
    pub item_type: String,
    pub size: Option<i64>,
    pub remote_updated_at: Option<i64>,
    pub synced_updated_at: Option<i64>,
    pub local_mtime: Option<i64>,
    pub local_size: Option<i64>,
    pub local_hash: Option<String>,
    pub state: String,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

fn deserialize_nullable_f64<'de, D>(
    deserializer: D,
) -> Result<Option<Option<f64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    // 字段存在时：JSON null -> Some(None)（清空上限），数字 -> Some(Some(v))；
    // 字段缺失由 `#[serde(default)]` 给出 None（保持原值）。
    Option::<f64>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskPatch {
    #[serde(default)]
    pub paused: Option<bool>,
    #[serde(default)]
    pub conflict_policy: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub local_name: Option<String>,
    #[serde(default)]
    pub ignore_patterns: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_f64")]
    pub max_file_size_mb: Option<Option<f64>>,
}

/// 前端从云盘递归拉取后传入的远端条目（字段对齐 `PanDiskItem`）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRemoteItem {
    pub id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub name: String,
    #[serde(rename = "type", alias = "itemType", alias = "item_type")]
    pub item_type: String,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub permissions: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SyncAction {
    CreateDir {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(default, rename = "remoteId", alias = "remote_id")]
        remote_id: Option<String>,
        #[serde(default, rename = "parentRemoteId", alias = "parent_remote_id")]
        parent_remote_id: Option<String>,
    },
    DownloadFile {
        #[serde(rename = "remoteId", alias = "remote_id")]
        remote_id: String,
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(default)]
        size: Option<i64>,
        #[serde(default, rename = "updatedAt", alias = "updated_at")]
        updated_at: Option<i64>,
        #[serde(default, rename = "backupExisting", alias = "backup_existing")]
        backup_existing: bool,
    },
    RenameLocal {
        #[serde(rename = "fromRel", alias = "from_rel")]
        from_rel: String,
        #[serde(rename = "toRel", alias = "to_rel")]
        to_rel: String,
        #[serde(default, rename = "remoteId", alias = "remote_id")]
        remote_id: Option<String>,
        #[serde(default, rename = "parentRemoteId", alias = "parent_remote_id")]
        parent_remote_id: Option<String>,
    },
    DeleteLocal {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(default, rename = "remoteId", alias = "remote_id")]
        remote_id: Option<String>,
    },
    RemoveLocalDir {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(default, rename = "remoteId", alias = "remote_id")]
        remote_id: Option<String>,
    },
    UploadNewFile {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(default)]
        size: Option<i64>,
        #[serde(default, rename = "localMtime", alias = "local_mtime")]
        local_mtime: Option<i64>,
    },
    UploadReplaceFile {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(rename = "remoteId", alias = "remote_id")]
        remote_id: String,
        #[serde(default)]
        size: Option<i64>,
        #[serde(default, rename = "localMtime", alias = "local_mtime")]
        local_mtime: Option<i64>,
    },
    DeleteRemote {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(rename = "remoteId", alias = "remote_id")]
        remote_id: String,
    },
    DeleteRemoteDir {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
        #[serde(rename = "remoteId", alias = "remote_id")]
        remote_id: String,
    },
    CreateRemoteDir {
        #[serde(rename = "relPath", alias = "rel_path")]
        rel_path: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflict {
    pub remote_id: String,
    pub rel_path: String,
    pub reason: String,
    /// `backup_and_overwrite` / `skip` / `blocked`
    pub policy: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFilteredItem {
    pub remote_id: String,
    pub rel_path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlan {
    pub task_id: String,
    pub actions: Vec<SyncAction>,
    pub conflicts: Vec<SyncConflict>,
    pub download_count: usize,
    pub upload_count: usize,
    pub remote_delete_count: usize,
    pub unchanged_count: usize,
    pub filtered_count: usize,
    pub filtered: Vec<SyncFilteredItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileResult {
    pub task_id: String,
    pub entry_count: usize,
    pub removed_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionError {
    pub action_index: usize,
    pub kind: String,
    pub rel_path: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalChange {
    pub rel_path: String,
    pub remote_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalScanReport {
    pub task_id: String,
    pub scanned_files: usize,
    pub added: Vec<String>,
    pub modified: Vec<LocalChange>,
    pub missing: Vec<String>,
}

// ---------------------------------------------------------------------------
// SQLite 存储
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct DiskSyncDb {
    conn: Arc<Mutex<Connection>>,
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    Ok(dir.join("disk_sync.db"))
}

impl DiskSyncDb {
    pub fn open(app: &AppHandle) -> Result<Self, String> {
        let path = database_path(app)?;
        Self::open_at(&path)
    }

    fn open_at(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建同步库目录失败：{e}"))?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(path)
                .map_err(|e| format!("打开同步库失败：{e}"))?;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("限制同步库访问权限失败：{e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("打开同步库失败：{e}"))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("初始化同步库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    #[cfg(test)]
    fn open_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开内存库失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "同步数据库不可用".to_string())
    }

    fn list_tasks(&self, account_id: &str) -> Result<Vec<SyncTask>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                        mode, conflict_policy, ignore_patterns, max_file_size_mb, status, last_sync_at, last_error, created_at
                   FROM sync_tasks WHERE account_id = ?1 ORDER BY created_at, id",
            )
            .map_err(|_| "读取同步任务失败")?;
        let rows = stmt
            .query_map(params![account_id], row_to_task)
            .map_err(|_| "读取同步任务失败")?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| "读取同步任务失败".to_string())
    }

    fn list_all_tasks(&self) -> Result<Vec<SyncTask>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                        mode, conflict_policy, ignore_patterns, max_file_size_mb, status, last_sync_at, last_error, created_at
                   FROM sync_tasks ORDER BY created_at, id",
            )
            .map_err(|_| "读取同步任务失败")?;
        let rows = stmt
            .query_map([], row_to_task)
            .map_err(|_| "读取同步任务失败")?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| "读取同步任务失败".to_string())
    }

    fn get_task(&self, task_id: &str, account_id: &str) -> Result<SyncTask, String> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                    mode, conflict_policy, ignore_patterns, max_file_size_mb, status, last_sync_at, last_error, created_at
               FROM sync_tasks WHERE id = ?1 AND account_id = ?2",
            params![task_id, account_id],
            row_to_task,
        )
        .optional()
        .map_err(|_| "读取同步任务失败".to_string())?
        .ok_or_else(|| "同步任务不存在或不属于当前账号".to_string())
    }

    fn find_task_by_dir(&self, account_id: &str, dir_id: &str) -> Result<Option<SyncTask>, String> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                    mode, conflict_policy, ignore_patterns, max_file_size_mb, status, last_sync_at, last_error, created_at
               FROM sync_tasks WHERE account_id = ?1 AND dir_id = ?2",
            params![account_id, dir_id],
            row_to_task,
        )
        .optional()
        .map_err(|_| "读取同步任务失败".to_string())
    }

    fn insert_task(&self, task: &SyncTask) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sync_tasks
               (id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                mode, conflict_policy, ignore_patterns, max_file_size_mb, status,
                last_sync_at, last_error, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                task.id,
                task.account_id,
                task.drive_kind,
                task.dir_id,
                task.dir_name,
                task.server_label,
                task.local_path,
                task.mode,
                task.conflict_policy,
                task.ignore_patterns,
                task.max_file_size_mb,
                task.status,
                task.last_sync_at,
                task.last_error,
                task.created_at,
            ],
        )
        .map(|_| ())
        .map_err(|e| {
            let text = e.to_string();
            if text.contains("UNIQUE constraint failed") {
                "该云盘目录已添加同步任务".to_string()
            } else {
                format!("保存同步任务失败：{e}")
            }
        })
    }

    fn update_task_fields(
        &self,
        task_id: &str,
        status: &str,
        conflict_policy: &str,
        mode: &str,
        local_path: &str,
        ignore_patterns: &str,
        max_file_size_mb: Option<f64>,
    ) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE sync_tasks
                SET status = ?2, conflict_policy = ?3, mode = ?4, local_path = ?5,
                    ignore_patterns = ?6, max_file_size_mb = ?7
              WHERE id = ?1",
            params![
                task_id,
                status,
                conflict_policy,
                mode,
                local_path,
                ignore_patterns,
                max_file_size_mb
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("更新同步任务失败：{e}"))
    }

    fn update_task_status(
        &self,
        task_id: &str,
        account_id: &str,
        status: &str,
        last_error: Option<&str>,
        last_sync_at: Option<i64>,
    ) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE sync_tasks
                SET status = ?3, last_error = ?4, last_sync_at = COALESCE(?5, last_sync_at)
              WHERE id = ?1 AND account_id = ?2",
            params![task_id, account_id, status, last_error, last_sync_at],
        )
        .map(|_| ())
        .map_err(|e| format!("更新同步状态失败：{e}"))
    }

    fn delete_task(&self, task_id: &str) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|_| "删除同步任务失败")?;
        tx.execute("DELETE FROM sync_entries WHERE task_id = ?1", params![task_id])
            .map_err(|_| "删除同步条目失败")?;
        tx.execute("DELETE FROM sync_runs WHERE task_id = ?1", params![task_id])
            .map_err(|_| "删除同步记录失败")?;
        tx.execute("DELETE FROM sync_tasks WHERE id = ?1", params![task_id])
            .map_err(|_| "删除同步任务失败")?;
        tx.commit().map_err(|_| "删除同步任务失败")?;
        Ok(())
    }

    fn list_entries(&self, task_id: &str) -> Result<Vec<SyncEntry>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT task_id, remote_id, parent_remote_id, rel_path, item_type, size,
                        remote_updated_at, synced_updated_at, local_mtime, local_size,
                        local_hash, state, last_error, updated_at
                   FROM sync_entries WHERE task_id = ?1 ORDER BY rel_path",
            )
            .map_err(|_| "读取同步条目失败")?;
        let rows = stmt
            .query_map(params![task_id], row_to_entry)
            .map_err(|_| "读取同步条目失败")?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| "读取同步条目失败".to_string())
    }

    fn get_entry(&self, task_id: &str, remote_id: &str) -> Result<Option<SyncEntry>, String> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT task_id, remote_id, parent_remote_id, rel_path, item_type, size,
                    remote_updated_at, synced_updated_at, local_mtime, local_size,
                    local_hash, state, last_error, updated_at
               FROM sync_entries WHERE task_id = ?1 AND remote_id = ?2",
            params![task_id, remote_id],
            row_to_entry,
        )
        .optional()
        .map_err(|_| "读取同步条目失败".to_string())
    }

    fn get_entry_by_rel(&self, task_id: &str, rel_path: &str) -> Result<Option<SyncEntry>, String> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT task_id, remote_id, parent_remote_id, rel_path, item_type, size,
                    remote_updated_at, synced_updated_at, local_mtime, local_size,
                    local_hash, state, last_error, updated_at
               FROM sync_entries WHERE task_id = ?1 AND rel_path = ?2",
            params![task_id, rel_path],
            row_to_entry,
        )
        .optional()
        .map_err(|_| "读取同步条目失败".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_file_entry(
        &self,
        task_id: &str,
        remote_id: &str,
        rel_path: &str,
        size: Option<i64>,
        remote_updated_at: Option<i64>,
        synced_updated_at: Option<i64>,
        local_mtime: Option<i64>,
        local_size: Option<i64>,
        state: &str,
        last_error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.lock()?;
        let parent: Option<String> = conn
            .query_row(
                "SELECT parent_remote_id FROM sync_entries WHERE task_id = ?1 AND remote_id = ?2",
                params![task_id, remote_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "读取同步条目失败")?
            .flatten();
        conn.execute(
            "INSERT INTO sync_entries
               (task_id, remote_id, parent_remote_id, rel_path, item_type, size,
                remote_updated_at, synced_updated_at, local_mtime, local_size,
                local_hash, state, last_error, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'F', ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?11, ?12)
             ON CONFLICT(task_id, remote_id) DO UPDATE SET
               parent_remote_id = COALESCE(sync_entries.parent_remote_id, excluded.parent_remote_id),
               rel_path = excluded.rel_path,
               item_type = 'F',
               size = excluded.size,
               remote_updated_at = excluded.remote_updated_at,
               synced_updated_at = excluded.synced_updated_at,
               local_mtime = excluded.local_mtime,
               local_size = excluded.local_size,
               local_hash = NULL,
               state = excluded.state,
               last_error = excluded.last_error,
               updated_at = excluded.updated_at",
            params![
                task_id,
                remote_id,
                parent,
                rel_path,
                size,
                remote_updated_at,
                synced_updated_at,
                local_mtime,
                local_size,
                state,
                last_error,
                now_millis(),
            ],
        )
        .map(|_| ())
        .map_err(|e| db_entry_error(e, "保存同步文件条目失败"))
    }

    fn upsert_dir_entry(
        &self,
        task_id: &str,
        remote_id: &str,
        parent_remote_id: Option<&str>,
        rel_path: &str,
    ) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sync_entries
               (task_id, remote_id, parent_remote_id, rel_path, item_type, size,
                remote_updated_at, synced_updated_at, local_mtime, local_size,
                local_hash, state, last_error, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'D', NULL, NULL, NULL, NULL, NULL, NULL, 'synced', NULL, ?5)
             ON CONFLICT(task_id, remote_id) DO UPDATE SET
               parent_remote_id = excluded.parent_remote_id,
               rel_path = excluded.rel_path,
               item_type = 'D',
               size = NULL,
               remote_updated_at = NULL,
               synced_updated_at = NULL,
               local_mtime = NULL,
               local_size = NULL,
               local_hash = NULL,
               state = 'synced',
               last_error = NULL,
               updated_at = excluded.updated_at",
            params![task_id, remote_id, parent_remote_id, rel_path, now_millis()],
        )
        .map(|_| ())
        .map_err(|e| db_entry_error(e, "保存同步目录条目失败"))
    }

    fn delete_entry(&self, task_id: &str, remote_id: &str) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM sync_entries WHERE task_id = ?1 AND remote_id = ?2",
            params![task_id, remote_id],
        )
        .map(|_| ())
        .map_err(|_| "删除同步条目失败".to_string())
    }

    fn delete_entry_by_rel(&self, task_id: &str, rel_path: &str) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM sync_entries WHERE task_id = ?1 AND rel_path = ?2",
            params![task_id, rel_path],
        )
        .map(|_| ())
        .map_err(|_| "删除同步条目失败".to_string())
    }

    fn rename_entry_prefix(
        &self,
        task_id: &str,
        from_rel: &str,
        to_rel: &str,
        remote_id: Option<&str>,
        parent_remote_id: Option<&str>,
    ) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|_| "更新同步条目路径失败")?;
        let rows: Vec<(String, String, Option<String>)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT remote_id, rel_path, parent_remote_id
                       FROM sync_entries WHERE task_id = ?1",
                )
                .map_err(|_| "读取同步条目失败")?;
            let mapped = stmt
                .query_map(params![task_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })
                .map_err(|_| "读取同步条目失败")?;
            mapped
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| "读取同步条目失败")?
        };
        let prefix = format!("{from_rel}/");
        let now = now_millis();
        for (entry_remote_id, rel_path, parent) in rows {
            let is_self = rel_path == from_rel;
            let is_child = rel_path.starts_with(&prefix);
            if !is_self && !is_child {
                continue;
            }
            let new_rel = if is_self {
                to_rel.to_string()
            } else {
                format!("{to_rel}/{}", &rel_path[prefix.len()..])
            };
            let new_parent = if is_self
                && remote_id.is_none_or(|id| id == entry_remote_id.as_str())
            {
                parent_remote_id
                    .map(|value| value.to_string())
                    .or(parent)
            } else {
                parent
            };
            tx.execute(
                "UPDATE sync_entries
                    SET rel_path = ?1, parent_remote_id = ?2, updated_at = ?3
                  WHERE task_id = ?4 AND remote_id = ?5",
                params![new_rel, new_parent, now, task_id, entry_remote_id],
            )
            .map_err(|e| db_entry_error(e, "更新同步条目路径失败"))?;
        }
        tx.commit().map_err(|_| "提交同步条目路径失败")?;
        Ok(())
    }

    /// reconcile 写入用：先清掉同 rel_path 但 remote_id 不同的旧条目，再按 remote_id upsert。
    #[allow(clippy::too_many_arguments)]
    fn apply_reconcile(
        &self,
        task_id: &str,
        desired: &[ReconcileEntry],
        present_ids: &HashSet<String>,
    ) -> Result<(usize, usize), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|_| "更新同步条目失败")?;
        let now = now_millis();
        let mut removed_count = 0usize;
        for item in desired {
            removed_count += tx
                .execute(
                    "DELETE FROM sync_entries
                      WHERE task_id = ?1 AND rel_path = ?2 AND remote_id <> ?3",
                    params![task_id, item.rel_path, item.remote_id],
                )
                .map_err(|_| "清理旧同步条目失败")?;
            tx.execute(
                "INSERT INTO sync_entries
                   (task_id, remote_id, parent_remote_id, rel_path, item_type, size,
                    remote_updated_at, synced_updated_at, local_mtime, local_size,
                    local_hash, state, last_error, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, 'synced', NULL, ?11)
                 ON CONFLICT(task_id, remote_id) DO UPDATE SET
                   parent_remote_id = excluded.parent_remote_id,
                   rel_path = excluded.rel_path,
                   item_type = excluded.item_type,
                   size = excluded.size,
                   remote_updated_at = excluded.remote_updated_at,
                   synced_updated_at = excluded.synced_updated_at,
                   local_mtime = excluded.local_mtime,
                   local_size = excluded.local_size,
                   local_hash = NULL,
                   state = 'synced',
                   last_error = NULL,
                   updated_at = excluded.updated_at",
                params![
                    task_id,
                    item.remote_id,
                    item.parent_remote_id,
                    item.rel_path,
                    item.item_type,
                    item.size,
                    item.remote_updated_at,
                    item.synced_updated_at,
                    item.local_mtime,
                    item.local_size,
                    now,
                ],
            )
            .map_err(|e| db_entry_error(e, "保存同步条目失败"))?;
        }
        let existing: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT remote_id FROM sync_entries WHERE task_id = ?1")
                .map_err(|_| "读取同步条目失败")?;
            let rows = stmt
                .query_map(params![task_id], |row| row.get::<_, String>(0))
                .map_err(|_| "读取同步条目失败")?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|_| "读取同步条目失败")?
        };
        for remote_id in existing {
            if !present_ids.contains(&remote_id) {
                removed_count += tx
                    .execute(
                        "DELETE FROM sync_entries WHERE task_id = ?1 AND remote_id = ?2",
                        params![task_id, remote_id],
                    )
                    .map_err(|_| "清理同步条目失败")?;
            }
        }
        let entry_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM sync_entries WHERE task_id = ?1",
                params![task_id],
                |row| row.get(0),
            )
            .map_err(|_| "统计同步条目失败")?;
        tx.commit().map_err(|_| "提交同步条目失败")?;
        Ok((entry_count.max(0) as usize, removed_count))
    }
}

struct ReconcileEntry {
    remote_id: String,
    parent_remote_id: Option<String>,
    rel_path: String,
    item_type: String,
    size: Option<i64>,
    remote_updated_at: Option<i64>,
    synced_updated_at: Option<i64>,
    local_mtime: Option<i64>,
    local_size: Option<i64>,
}

fn row_to_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncTask> {
    let mode: String = row.get(7)?;
    Ok(SyncTask {
        id: row.get(0)?,
        account_id: row.get(1)?,
        drive_kind: row.get(2)?,
        dir_id: row.get(3)?,
        dir_name: row.get(4)?,
        server_label: row.get(5)?,
        local_path: row.get(6)?,
        mode: if mode.trim().is_empty() {
            "download_only".into()
        } else {
            mode
        },
        conflict_policy: row.get(8)?,
        ignore_patterns: row.get(9)?,
        max_file_size_mb: row.get(10)?,
        status: row.get(11)?,
        last_sync_at: row.get(12)?,
        last_error: row.get(13)?,
        created_at: row.get(14)?,
    })
}

fn row_to_entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncEntry> {
    Ok(SyncEntry {
        task_id: row.get(0)?,
        remote_id: row.get(1)?,
        parent_remote_id: row.get(2)?,
        rel_path: row.get(3)?,
        item_type: row.get(4)?,
        size: row.get(5)?,
        remote_updated_at: row.get(6)?,
        synced_updated_at: row.get(7)?,
        local_mtime: row.get(8)?,
        local_size: row.get(9)?,
        local_hash: row.get(10)?,
        state: row.get(11)?,
        last_error: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

fn db_entry_error(error: rusqlite::Error, context: &str) -> String {
    let text = error.to_string();
    if text.contains("UNIQUE constraint failed") {
        format!("{context}：路径已被其他同步条目占用")
    } else {
        format!("{context}：{text}")
    }
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| format!("读取同步库结构失败：{e}"))?;
    let mut rows = stmt
        .query([])
        .map_err(|e| format!("读取同步库结构失败：{e}"))?;
    while let Some(row) = rows
        .next()
        .map_err(|e| format!("读取同步库结构失败：{e}"))?
    {
        let name: String = row
            .get(1)
            .map_err(|e| format!("读取同步库结构失败：{e}"))?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 迁移只增不改：新表/新列一律追加新版本号。
fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取同步库版本失败：{e}"))?;
    if version < 1 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE IF NOT EXISTS sync_tasks (
               id TEXT PRIMARY KEY,
               account_id TEXT NOT NULL,
               drive_kind TEXT NOT NULL,
               dir_id TEXT NOT NULL,
               dir_name TEXT NOT NULL,
               server_label TEXT NOT NULL,
               local_path TEXT NOT NULL,
               mode TEXT NOT NULL DEFAULT 'download_only',
               conflict_policy TEXT NOT NULL DEFAULT 'backup_and_overwrite',
               status TEXT NOT NULL DEFAULT 'idle',
               last_sync_at INTEGER,
               last_error TEXT,
               created_at INTEGER NOT NULL,
               UNIQUE(account_id, dir_id)
             );
             CREATE TABLE IF NOT EXISTS sync_entries (
               task_id TEXT NOT NULL,
               remote_id TEXT NOT NULL,
               parent_remote_id TEXT,
               rel_path TEXT NOT NULL,
               item_type TEXT NOT NULL,
               size INTEGER,
               remote_updated_at INTEGER,
               synced_updated_at INTEGER,
               local_mtime INTEGER,
               local_size INTEGER,
               local_hash TEXT,
               state TEXT NOT NULL DEFAULT 'synced',
               last_error TEXT,
               updated_at INTEGER NOT NULL,
               PRIMARY KEY (task_id, remote_id),
               UNIQUE (task_id, rel_path)
             );
             CREATE TABLE IF NOT EXISTS sync_runs (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               task_id TEXT NOT NULL,
               started_at INTEGER NOT NULL,
               finished_at INTEGER,
               total_files INTEGER DEFAULT 0,
               done_files INTEGER DEFAULT 0,
               failed_files INTEGER DEFAULT 0,
               error TEXT
             );
             CREATE INDEX IF NOT EXISTS sync_tasks_account ON sync_tasks(account_id);
             CREATE INDEX IF NOT EXISTS sync_entries_task_rel ON sync_entries(task_id, rel_path);
             CREATE INDEX IF NOT EXISTS sync_runs_task ON sync_runs(task_id);
             PRAGMA user_version = 1;
             COMMIT;",
        )
        .map_err(|e| format!("初始化同步库失败：{e}"))?;
    }
    // v2：同步任务增加忽略规则与文件大小上限。已发布版本只增不改，
    // 用 PRAGMA table_info 自愈「版本号已前进但列缺失」的库，旧任务保留并按默认规则补齐。
    let current: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取同步库版本失败：{e}"))?;
    let has_ignore = table_has_column(conn, "sync_tasks", "ignore_patterns")?;
    let has_max_size = table_has_column(conn, "sync_tasks", "max_file_size_mb")?;
    if !has_ignore {
        let default_patterns = DEFAULT_IGNORE_PATTERNS.replace('\'', "''");
        conn.execute(
            &format!(
                "ALTER TABLE sync_tasks ADD COLUMN ignore_patterns TEXT NOT NULL DEFAULT '{default_patterns}'"
            ),
            [],
        )
        .map_err(|e| format!("升级同步库失败（ignore_patterns）：{e}"))?;
    }
    if !has_max_size {
        conn.execute(
            "ALTER TABLE sync_tasks ADD COLUMN max_file_size_mb REAL",
            [],
        )
        .map_err(|e| format!("升级同步库失败（max_file_size_mb）：{e}"))?;
    }
    if current < 2 {
        conn.pragma_update(None, "user_version", 2)
            .map_err(|e| format!("更新同步库版本失败：{e}"))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 路径安全与本地文件辅助
// ---------------------------------------------------------------------------

/// 清洗单个文件/目录名（与 `store_download::safe_name` 规则一致）。
pub fn safe_name(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or("文件");
    let cleaned: String = leaf
        .chars()
        .filter(|c| !c.is_control() && ![':', '*', '?', '"', '<', '>', '|'].contains(c))
        .take(180)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.');
    if cleaned.is_empty() {
        "文件".into()
    } else {
        cleaned.into()
    }
}

fn validate_rel_path(rel: &str) -> Result<Vec<String>, String> {
    if rel.is_empty() {
        return Err("同步路径不能为空".into());
    }
    if rel.contains('\0') {
        return Err("同步路径包含非法字符".into());
    }
    if rel.starts_with('/') || rel.starts_with('\\') {
        return Err("同步路径不能是绝对路径".into());
    }
    let bytes = rel.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("同步路径不能是绝对路径".into());
    }
    if rel.contains('\\') {
        return Err("同步路径包含非法分隔符".into());
    }
    let segments: Vec<&str> = rel.split('/').collect();
    if segments.len() > MAX_REL_DEPTH {
        return Err("同步路径层级过深".into());
    }
    let mut out = Vec::with_capacity(segments.len());
    for segment in segments {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("同步路径无效".into());
        }
        if safe_name(segment) != segment {
            return Err(format!("同步路径包含非法文件名：{segment}"));
        }
        out.push(segment.to_string());
    }
    Ok(out)
}

fn ensure_root_dir(root: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(root) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("本地同步目录不能是符号链接".into());
            }
            if !meta.is_dir() {
                return Err("本地同步路径不是目录".into());
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(root).map_err(|e| format!("创建本地同步目录失败：{e}"))?;
            let meta = std::fs::symlink_metadata(root)
                .map_err(|_| "创建本地同步目录失败".to_string())?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("本地同步目录无效".into());
            }
            Ok(())
        }
        Err(_) => Err("读取本地同步目录失败".into()),
    }
}

fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let segments = validate_rel_path(rel)?;
    let mut current = root.to_path_buf();
    for segment in &segments {
        current.push(segment);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("同步路径包含符号链接，已拒绝访问".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("读取本地同步路径失败".into()),
        }
    }
    Ok(current)
}

fn ensure_dir_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let segments = validate_rel_path(rel)?;
    let mut current = root.to_path_buf();
    for segment in &segments {
        current.push(segment);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("同步路径包含符号链接，已拒绝访问".into());
                }
                if !meta.is_dir() {
                    return Err(format!("同名本地文件已存在：{segment}"));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current).map_err(|_| "无法创建本地同步目录")?;
            }
            Err(_) => return Err("读取本地同步目录失败".into()),
        }
    }
    Ok(current)
}

fn ensure_parent_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let segments = validate_rel_path(rel)?;
    if segments.len() > 1 {
        ensure_dir_inside(root, &segments[..segments.len() - 1].join("/"))?;
    }
    resolve_inside(root, rel)
}

fn normalize_local_path(path: &Path) -> String {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_string()
}

/// 规范化同步盘父目录：拒绝相对路径/`..`，折叠连续的 `同步盘`，保证以 `同步盘` 结尾。
fn normalize_sync_base(base: &Path) -> Result<PathBuf, String> {
    if !base.is_absolute() {
        return Err("同步目录必须是绝对路径".into());
    }
    if base
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("同步目录不能包含 ..".into());
    }
    let mut out = PathBuf::new();
    let mut last_normal: Option<std::ffi::OsString> = None;
    for component in base.components() {
        match component {
            Component::RootDir | Component::Prefix(_) => {
                out.push(component.as_os_str());
                last_normal = None;
            }
            Component::Normal(name) => {
                if name == "同步盘" && last_normal.as_deref() == Some(std::ffi::OsStr::new("同步盘")) {
                    continue;
                }
                out.push(name);
                last_normal = Some(name.to_os_string());
            }
            Component::CurDir => {}
            Component::ParentDir => return Err("同步目录不能包含 ..".into()),
        }
    }
    if out.file_name().and_then(|name| name.to_str()) != Some("同步盘") {
        out.push("同步盘");
    }
    Ok(out)
}

fn local_matches_meta(meta: &std::fs::Metadata, entry: &SyncEntry) -> bool {
    entry.local_size == Some(meta.len() as i64)
        && entry.local_mtime.is_some()
        && entry.local_mtime == mtime_millis(meta)
}

enum LocalFileState {
    Missing,
    Unchanged,
    Modified,
    Blocked(String),
}

fn local_file_state(root: &Path, rel: &str, entry: Option<&SyncEntry>) -> LocalFileState {
    let Ok(segments) = validate_rel_path(rel) else {
        return LocalFileState::Blocked("同步路径无效".into());
    };
    let mut current = root.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let last = index + 1 == segments.len();
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return LocalFileState::Blocked("本地路径包含符号链接".into());
                }
                if !last {
                    if !meta.is_dir() {
                        return LocalFileState::Blocked("本地路径的上级不是目录".into());
                    }
                } else {
                    if meta.is_dir() {
                        return LocalFileState::Blocked("本地同名目录已存在".into());
                    }
                    if !meta.is_file() {
                        return LocalFileState::Blocked("本地路径不是普通文件".into());
                    }
                    return match entry {
                        Some(item) if item.item_type == "F" && local_matches_meta(&meta, item) => {
                            LocalFileState::Unchanged
                        }
                        _ => LocalFileState::Modified,
                    };
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return LocalFileState::Missing;
            }
            Err(_) => return LocalFileState::Blocked("读取本地文件状态失败".into()),
        }
    }
    LocalFileState::Missing
}

fn ensure_dir_components(base: &Path, components: &[String]) -> Result<PathBuf, String> {
    let mut current = base.to_path_buf();
    for component in components {
        current.push(component);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("备份路径包含符号链接，已拒绝写入".into());
                }
                if !meta.is_dir() {
                    return Err("备份路径的上级不是目录".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current).map_err(|_| "创建冲突备份目录失败".to_string())?;
            }
            Err(_) => return Err("读取冲突备份目录失败".into()),
        }
    }
    Ok(current)
}

fn unique_backup_path(dir: &Path, filename: &str) -> PathBuf {
    let original = Path::new(filename);
    let stem = original
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(filename);
    let extension = original
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    for index in 0..10000 {
        let name = if index == 0 {
            filename.to_string()
        } else {
            format!("{stem} ({index}){extension}")
        };
        let candidate = dir.join(name);
        if std::fs::symlink_metadata(&candidate).is_err() {
            return candidate;
        }
    }
    dir.join(format!("{stem}-{}", now_millis()))
}

/// 把本地已修改文件复制到 `{任务根}/.yx-conflict/{taskId}/{yyyyMMdd-HHmmss}/{relPath}`。
fn backup_local_file(root: &Path, task_id: &str, rel_path: &str, source: &Path) -> Result<PathBuf, String> {
    let segments = validate_rel_path(rel_path)?;
    let safe_task = task_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect::<String>();
    if safe_task.is_empty() {
        return Err("同步任务标识无效".into());
    }
    let timestamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let mut dir_components = vec![CONFLICT_DIR.to_string(), safe_task, timestamp];
    dir_components.extend(segments[..segments.len() - 1].iter().cloned());
    let dir = ensure_dir_components(root, &dir_components)?;
    let filename = &segments[segments.len() - 1];
    let target = unique_backup_path(&dir, filename);
    std::fs::copy(source, &target).map_err(|_| "备份本地冲突文件失败".to_string())?;
    Ok(target)
}

fn is_cross_device(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        if error.raw_os_error() == Some(18) {
            return true;
        }
    }
    #[cfg(windows)]
    {
        if error.raw_os_error() == Some(17) {
            return true;
        }
    }
    false
}

/// 跨卷兜底：先把源复制到目标目录内的临时文件并落盘，再原子重命名覆盖目标。
fn replace_by_copy(temp: &Path, dest: &Path) -> Result<(), String> {
    let parent = dest.parent().ok_or("目标路径无效")?;
    let filename = dest
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("文件");
    let sibling = parent.join(format!(
        ".{}.{}.yx-sync-copy{}",
        filename,
        gen_id("c"),
        PART_SUFFIX
    ));
    let copy_result = (|| -> Result<(), String> {
        std::fs::copy(temp, &sibling).map_err(|_| "写入同步临时文件失败".to_string())?;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(&sibling)
            .map_err(|_| "打开同步临时文件失败".to_string())?;
        file.sync_all().map_err(|_| "刷新同步临时文件失败".to_string())?;
        drop(file);
        std::fs::rename(&sibling, dest).map_err(|_| "替换同步目标文件失败".to_string())?;
        Ok(())
    })();
    if copy_result.is_err() {
        let _ = std::fs::remove_file(&sibling);
    }
    copy_result?;
    let _ = std::fs::remove_file(temp);
    Ok(())
}

/// 原子替换目标文件；跨卷 `EXDEV` 回退到 `replace_by_copy`。
fn atomic_replace(temp: &Path, dest: &Path) -> Result<(), String> {
    match std::fs::rename(temp, dest) {
        Ok(()) => Ok(()),
        Err(error) if is_cross_device(&error) => replace_by_copy(temp, dest),
        Err(error) => {
            #[cfg(windows)]
            {
                if dest.exists() {
                    let _ = std::fs::remove_file(dest);
                    return std::fs::rename(temp, dest)
                        .map_err(|_| "替换同步目标文件失败".to_string());
                }
            }
            let _ = error;
            Err("替换同步目标文件失败".into())
        }
    }
}

fn copy_dir_recursive(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|_| "移动本地目录失败".to_string())?;
    let entries = std::fs::read_dir(from).map_err(|_| "读取本地目录失败".to_string())?;
    for entry in entries {
        let entry = entry.map_err(|_| "读取本地目录失败".to_string())?;
        let meta = std::fs::symlink_metadata(entry.path())
            .map_err(|_| "读取本地文件失败".to_string())?;
        if meta.file_type().is_symlink() {
            return Err("目录包含符号链接，已拒绝移动".into());
        }
        let target = to.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target).map_err(|_| "复制本地文件失败".to_string())?;
        }
    }
    Ok(())
}

fn move_path(from: &Path, to: &Path) -> Result<(), String> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(error) if is_cross_device(&error) => {
            let meta = std::fs::symlink_metadata(from).map_err(|_| "读取源路径失败".to_string())?;
            if meta.is_dir() {
                copy_dir_recursive(from, to)?;
                std::fs::remove_dir_all(from).map_err(|_| "移动本地目录失败".to_string())?;
            } else {
                std::fs::copy(from, to).map_err(|_| "移动本地文件失败".to_string())?;
                std::fs::remove_file(from).map_err(|_| "移动本地文件失败".to_string())?;
            }
            Ok(())
        }
        Err(_) => Err("重命名本地路径失败".into()),
    }
}

// ---------------------------------------------------------------------------
// 同步任务命令
// ---------------------------------------------------------------------------

fn normalize_ignore_patterns(raw: Option<String>) -> Result<String, String> {
    match raw {
        None => Ok(DEFAULT_IGNORE_PATTERNS.to_string()),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.chars().count() > 4000 {
                return Err("忽略规则过长（最多 4000 个字符）".into());
            }
            Ok(trimmed.to_string())
        }
    }
}

fn normalize_mode(raw: Option<String>) -> Result<String, String> {
    match raw {
        None => Ok("download_only".to_string()),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Ok("download_only".to_string());
            }
            if !VALID_MODES.contains(&trimmed) {
                return Err("同步模式无效".into());
            }
            Ok(trimmed.to_string())
        }
    }
}

fn normalize_max_file_size_mb(value: Option<f64>) -> Result<Option<f64>, String> {
    match value {
        None => Ok(None),
        Some(value) if !value.is_finite() || value < 0.0 => {
            Err("跳过文件大小上限无效（必须为不小于 0 的数字）".into())
        }
        Some(value) if value == 0.0 => Ok(None),
        Some(value) => Ok(Some(value)),
    }
}

#[allow(dead_code)]
fn create_task_core(
    db: &DiskSyncDb,
    account_id: &str,
    drive_kind: &str,
    dir_id: &str,
    dir_name: &str,
    server_label: &str,
    base_dir: &Path,
) -> Result<SyncTask, String> {
    create_task_core_with_options(
        db,
        account_id,
        drive_kind,
        dir_id,
        dir_name,
        server_label,
        base_dir,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments, dead_code)]
fn create_task_core_with_options(
    db: &DiskSyncDb,
    account_id: &str,
    drive_kind: &str,
    dir_id: &str,
    dir_name: &str,
    server_label: &str,
    base_dir: &Path,
    ignore_patterns: Option<String>,
    max_file_size_mb: Option<f64>,
) -> Result<SyncTask, String> {
    create_task_core_with_mode(
        db,
        account_id,
        drive_kind,
        dir_id,
        dir_name,
        server_label,
        base_dir,
        ignore_patterns,
        max_file_size_mb,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn create_task_core_with_mode(
    db: &DiskSyncDb,
    account_id: &str,
    drive_kind: &str,
    dir_id: &str,
    dir_name: &str,
    server_label: &str,
    base_dir: &Path,
    ignore_patterns: Option<String>,
    max_file_size_mb: Option<f64>,
    mode: Option<String>,
) -> Result<SyncTask, String> {
    let account_id = account_id.trim();
    if account_id.is_empty() {
        return Err("账号标识不能为空".into());
    }
    let dir_id = dir_id.trim();
    if dir_id.is_empty() {
        return Err("云端目录标识不能为空".into());
    }
    if !matches!(drive_kind, "private" | "team" | "org" | "public") {
        return Err("不支持的云盘类型".into());
    }
    if dir_name.trim().is_empty() {
        return Err("目录名称不能为空".into());
    }
    let cleaned_name = safe_name(dir_name);
    let base = normalize_sync_base(base_dir)?;
    let local_path = base.join(&cleaned_name);

    if let Ok(meta) = std::fs::symlink_metadata(&base) {
        if meta.file_type().is_symlink() {
            return Err("同步盘目录不能是符号链接".into());
        }
        if !meta.is_dir() {
            return Err("同步盘路径不是目录".into());
        }
    }
    if let Ok(meta) = std::fs::symlink_metadata(&local_path) {
        if meta.file_type().is_symlink() {
            return Err("本地同步目录不能是符号链接".into());
        }
        if !meta.is_dir() {
            return Err("本地同步路径已存在同名文件".into());
        }
    }
    if db.find_task_by_dir(account_id, dir_id)?.is_some() {
        return Err("该云盘目录已添加同步任务".into());
    }
    let local_key = normalize_local_path(&local_path);
    if db
        .list_all_tasks()?
        .iter()
        .any(|task| normalize_local_path(Path::new(&task.local_path)) == local_key)
    {
        return Err("本地同步路径已被其他同步任务占用".into());
    }

    std::fs::create_dir_all(&local_path).map_err(|e| format!("创建本地同步目录失败：{e}"))?;
    let meta = std::fs::symlink_metadata(&local_path).map_err(|_| "创建本地同步目录失败")?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("本地同步目录无效".into());
    }
    cleanup_stale_dir(&local_path);
    let ignore_patterns = normalize_ignore_patterns(ignore_patterns)?;
    let max_file_size_mb = normalize_max_file_size_mb(max_file_size_mb)?;
    let mode = normalize_mode(mode)?;
    let task = SyncTask {
        id: gen_id("ds"),
        account_id: account_id.to_string(),
        drive_kind: drive_kind.to_string(),
        dir_id: dir_id.to_string(),
        dir_name: cleaned_name,
        server_label: server_label.to_string(),
        local_path: local_path.to_string_lossy().into_owned(),
        mode,
        conflict_policy: "backup_and_overwrite".into(),
        ignore_patterns,
        max_file_size_mb,
        status: "idle".into(),
        last_sync_at: None,
        last_error: None,
        created_at: now_millis(),
    };
    db.insert_task(&task)?;
    Ok(task)
}

#[tauri::command]
pub fn disk_sync_list_tasks(
    db: State<'_, DiskSyncDb>,
    account_id: String,
) -> Result<Vec<SyncTask>, String> {
    let account_id = account_id.trim();
    if account_id.is_empty() {
        return Err("账号标识不能为空".into());
    }
    db.list_tasks(account_id)
}

#[tauri::command]
pub fn disk_sync_add_task(
    app: AppHandle,
    config: State<'_, crate::db::Db>,
    db: State<'_, DiskSyncDb>,
    account_id: String,
    drive_kind: String,
    dir_id: String,
    dir_name: String,
    server_label: String,
    base_dir: Option<String>,
    mode: Option<String>,
    ignore_patterns: Option<String>,
    max_file_size_mb: Option<f64>,
) -> Result<SyncTask, String> {
    let base = match base_dir
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => PathBuf::from(value),
        None => crate::store_download::download_dir(&app, config.inner()),
    };
    create_task_core_with_mode(
        db.inner(),
        &account_id,
        &drive_kind,
        &dir_id,
        &dir_name,
        &server_label,
        &base,
        ignore_patterns,
        max_file_size_mb,
        mode,
    )
}

fn update_task_core(
    db: &DiskSyncDb,
    task_id: &str,
    account_id: &str,
    patch: SyncTaskPatch,
) -> Result<SyncTask, String> {
    let task = db.get_task(task_id, account_id)?;
    let mut status = task.status.clone();
    if let Some(paused) = patch.paused {
        if task.status != "abandoned" {
            if paused {
                status = "paused".into();
            } else if task.status == "paused" {
                status = "idle".into();
            }
        }
    }
    let mut policy = task.conflict_policy.clone();
    if let Some(value) = patch.conflict_policy.as_deref() {
        if !VALID_POLICIES.contains(&value) {
            return Err("冲突策略无效".into());
        }
        policy = value.to_string();
    }
    let mut mode = task.mode.clone();
    if let Some(value) = patch.mode.as_deref() {
        let trimmed = value.trim();
        if !VALID_MODES.contains(&trimmed) {
            return Err("同步模式无效".into());
        }
        mode = trimmed.to_string();
    }
    let mut ignore_patterns = task.ignore_patterns.clone();
    if let Some(value) = patch.ignore_patterns {
        ignore_patterns = normalize_ignore_patterns(Some(value))?;
    }
    let mut max_file_size_mb = task.max_file_size_mb;
    if let Some(value) = patch.max_file_size_mb {
        max_file_size_mb = normalize_max_file_size_mb(value)?;
    }
    let mut local_path = task.local_path.clone();
    if let Some(name_raw) = patch.local_name.as_deref() {
        let name = name_raw.trim();
        if name.is_empty() {
            return Err("同步名称不能为空".into());
        }
        if name != safe_name(name)
            || name.contains('/')
            || name.contains('\\')
            || name == "."
            || name == ".."
        {
            return Err("同步名称包含非法字符".into());
        }
        let old_path = PathBuf::from(&task.local_path);
        let parent = old_path
            .parent()
            .ok_or_else(|| "本地同步路径无效".to_string())?
            .to_path_buf();
        let new_path = parent.join(name);
        if new_path != old_path {
            let key = normalize_local_path(&new_path);
            if db.list_all_tasks()?.iter().any(|item| {
                item.id != task.id
                    && normalize_local_path(Path::new(&item.local_path)) == key
            }) {
                return Err("本地同步路径已被其他同步任务占用".into());
            }
            if let Ok(meta) = std::fs::symlink_metadata(&new_path) {
                if meta.file_type().is_symlink() {
                    return Err("目标同步目录不能是符号链接".into());
                }
                return Err("目标本地目录已存在".into());
            }
            match std::fs::symlink_metadata(&old_path) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err("当前同步目录是符号链接，已拒绝重命名".into());
                }
                Ok(meta) if meta.is_dir() => {
                    std::fs::rename(&old_path, &new_path)
                        .map_err(|_| "重命名本地同步目录失败".to_string())?;
                }
                Ok(_) => return Err("当前同步路径不是目录".into()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir_all(&new_path)
                        .map_err(|_| "创建本地同步目录失败".to_string())?;
                }
                Err(_) => return Err("读取本地同步目录失败".into()),
            }
            local_path = new_path.to_string_lossy().into_owned();
        }
    }
    db.update_task_fields(
        &task.id,
        &status,
        &policy,
        &mode,
        &local_path,
        &ignore_patterns,
        max_file_size_mb,
    )?;
    db.get_task(&task.id, account_id)
}

#[tauri::command]
pub fn disk_sync_update_task(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
    patch: SyncTaskPatch,
) -> Result<SyncTask, String> {
    update_task_core(db.inner(), &task_id, &account_id, patch)
}

fn cancel_task_transfers(transfers: &SyncTransfers, task_id: &str) {
    let removed: Vec<Arc<SyncTransfer>> = match transfers.active.lock() {
        Ok(mut active) => {
            let ids: Vec<String> = active
                .iter()
                .filter(|(_, job)| job.task_id == task_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| active.remove(&id)).collect()
        }
        Err(_) => Vec::new(),
    };
    for job in removed {
        let _ = std::fs::remove_file(&job.temp);
    }
}

fn remove_task_core(
    db: &DiskSyncDb,
    transfers: Option<&SyncTransfers>,
    task_id: &str,
    account_id: &str,
    delete_local: bool,
) -> Result<(), String> {
    let task = db.get_task(task_id, account_id)?;
    if let Some(state) = transfers {
        cancel_task_transfers(state, &task.id);
    }
    if delete_local {
        let path = PathBuf::from(&task.local_path);
        if !path.is_absolute()
            || path.parent().is_none()
            || path
                .components()
                .filter(|component| matches!(component, Component::Normal(_)))
                .count()
                < 2
        {
            return Err("本地同步路径无效，已拒绝删除".into());
        }
        match std::fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("本地同步目录是符号链接，已拒绝删除".into());
                }
                if meta.is_dir() {
                    std::fs::remove_dir_all(&path)
                        .map_err(|e| format!("删除本地同步目录失败：{e}"))?;
                } else {
                    std::fs::remove_file(&path).map_err(|_| "删除本地同步路径失败")?;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("读取本地同步目录失败".into()),
        }
    }
    db.delete_task(&task.id)
}

#[tauri::command]
pub fn disk_sync_remove_task(
    db: State<'_, DiskSyncDb>,
    transfers: State<'_, SyncTransfers>,
    task_id: String,
    account_id: String,
    delete_local: bool,
) -> Result<(), String> {
    remove_task_core(
        db.inner(),
        Some(transfers.inner()),
        &task_id,
        &account_id,
        delete_local,
    )
}

#[tauri::command]
pub fn disk_sync_open_folder(
    app: AppHandle,
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let task = db.get_task(&task_id, &account_id)?;
    let path = PathBuf::from(&task.local_path);
    let meta = std::fs::symlink_metadata(&path).map_err(|_| "本地同步目录不存在".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("本地同步目录无效".into());
    }
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|_| "无法打开本地同步目录".into())
}

#[tauri::command]
pub fn disk_sync_reveal_file(
    app: AppHandle,
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
    rel_path: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let task = db.get_task(&task_id, &account_id)?;
    let root = PathBuf::from(&task.local_path);
    let path = resolve_inside(&root, &rel_path)?;
    let meta = std::fs::symlink_metadata(&path).map_err(|_| "本地文件不存在".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("本地文件不存在".into());
    }
    if app.opener().reveal_item_in_dir(&path).is_ok() {
        return Ok(());
    }
    let parent = path.parent().ok_or_else(|| "本地文件路径无效".to_string())?;
    app.opener()
        .open_path(parent.to_string_lossy(), None::<&str>)
        .map_err(|_| "无法打开本地文件所在目录".into())
}

// ---------------------------------------------------------------------------
// 同步计划与结构动作
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RemoteNode {
    id: String,
    parent_id: Option<String>,
    item_type: String,
    size: Option<i64>,
    updated_at: Option<i64>,
    rel_path: String,
    depth: usize,
}

struct RemoteTree {
    active: Vec<RemoteNode>,
    skipped_ids: HashSet<String>,
    present_ids: HashSet<String>,
    skipped_dir_rels: HashSet<String>,
    filtered: Vec<SyncFilteredItem>,
}

fn permissions_denied(item: &SyncRemoteItem) -> bool {
    let Some(permissions) = &item.permissions else {
        return false;
    };
    let flag = |key: &str| permissions.get(key).and_then(|value| value.as_bool());
    if flag("readable") == Some(false) {
        return true;
    }
    if item.item_type == "F" && flag("downloadable") == Some(false) {
        return true;
    }
    false
}

fn parse_ignore_patterns(raw: &str) -> Vec<String> {
    raw.split([';', ',', '；', '，', '\n', '\r'])
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut matched_after_star = 0usize;
    while ti < text.len() {
        if pi < pattern.len() && (pattern[pi] == '?' || pattern[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == '*' {
            star = Some(pi);
            pi += 1;
            matched_after_star = ti;
        } else if let Some(star_index) = star {
            pi = star_index + 1;
            matched_after_star += 1;
            ti = matched_after_star;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == '*' {
        pi += 1;
    }
    pi == pattern.len()
}

fn matched_ignore_pattern(patterns_raw: &str, file_name: &str) -> Option<String> {
    let name = file_name.to_lowercase();
    for pattern in parse_ignore_patterns(patterns_raw) {
        let lower = pattern.to_lowercase();
        let matched = if lower.contains('*') || lower.contains('?') {
            wildcard_match(&lower, &name)
        } else if lower.starts_with("~$") {
            // Office 临时锁文件前缀（如 ~$合同.docx）。
            name.starts_with(&lower)
        } else {
            // 扩展名/后缀匹配：.tmp、.DS_Store 等。
            name.ends_with(&lower)
        };
        if matched {
            return Some(pattern);
        }
    }
    None
}

/// 返回过滤跳过原因；None 表示不跳过。
fn filter_skip_reason(task: &SyncTask, file_name: &str, size: Option<i64>) -> Option<String> {
    if let Some(pattern) = matched_ignore_pattern(&task.ignore_patterns, file_name) {
        return Some(format!("匹配忽略规则：{pattern}"));
    }
    if let Some(limit_mb) = task.max_file_size_mb {
        if limit_mb > 0.0 {
            if let Some(bytes) = size {
                if bytes >= 0 && (bytes as f64) > limit_mb * 1024.0 * 1024.0 {
                    return Some(format!("文件大小超过上限 {limit_mb} MB"));
                }
            }
        }
    }
    None
}

fn build_remote_tree(task: &SyncTask, items: Vec<SyncRemoteItem>) -> Result<RemoteTree, String> {
    let mut by_id: HashMap<String, SyncRemoteItem> = HashMap::new();
    for mut item in items {
        item.id = item.id.trim().to_string();
        if item.id.is_empty() {
            return Err("远端条目缺少 id".into());
        }
        if item.id == task.dir_id {
            continue;
        }
        item.item_type = item.item_type.trim().to_ascii_uppercase();
        if item.item_type != "D" && item.item_type != "F" {
            return Err(format!("远端条目类型无效：{}", item.name));
        }
        if by_id.insert(item.id.clone(), item).is_some() {
            return Err("远端目录树中存在重复条目".into());
        }
    }
    let mut roots: Vec<String> = Vec::new();
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    for (id, item) in &by_id {
        let parent = item
            .parent_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        match parent {
            None => roots.push(id.clone()),
            Some(value) if value == task.dir_id => roots.push(id.clone()),
            Some(value) => {
                if by_id.contains_key(value) {
                    children
                        .entry(value.to_string())
                        .or_default()
                        .push(id.clone());
                }
            }
        }
    }
    roots.sort();
    for list in children.values_mut() {
        list.sort();
    }

    let mut visited: HashSet<String> = HashSet::new();
    let mut active: Vec<RemoteNode> = Vec::new();
    let mut skipped_ids: HashSet<String> = HashSet::new();
    let mut present_ids: HashSet<String> = HashSet::new();
    let mut skipped_dir_rels: HashSet<String> = HashSet::new();
    let mut filtered: Vec<SyncFilteredItem> = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();
    let mut stack: Vec<(String, String, usize, bool)> = roots
        .into_iter()
        .rev()
        .map(|id| (id, String::new(), 0, false))
        .collect();

    while let Some((id, parent_rel, depth, parent_skipped)) = stack.pop() {
        if !visited.insert(id.clone()) {
            return Err("远端目录树存在循环引用".into());
        }
        let item = by_id
            .get(&id)
            .ok_or_else(|| "远端目录树不完整".to_string())?;
        let depth = depth + 1;
        if depth > MAX_REL_DEPTH {
            return Err("远端目录层级过深".into());
        }
        let name = safe_name(&item.name);
        let rel_path = if parent_rel.is_empty() {
            name
        } else {
            format!("{parent_rel}/{name}")
        };
        let skipped = parent_skipped || permissions_denied(item);
        present_ids.insert(id.clone());
        let mut filtered_by_rule = false;
        if skipped {
            skipped_ids.insert(id.clone());
            if item.item_type == "D" {
                skipped_dir_rels.insert(rel_path.clone());
            }
        } else if item.item_type == "F" {
            // 过滤规则/大小上限只影响文件：条目仍算 present（绝不触发远端删除），
            // 但不产生下载/重命名动作，已有本地文件保留。
            if let Some(reason) = filter_skip_reason(task, &item.name, item.size) {
                filtered_by_rule = true;
                filtered.push(SyncFilteredItem {
                    remote_id: id.clone(),
                    rel_path: rel_path.clone(),
                    reason,
                });
            }
        }
        if !skipped {
            if !seen_paths.insert(rel_path.clone()) {
                return Err(format!("远端存在同名路径：{rel_path}"));
            }
            if !filtered_by_rule {
                active.push(RemoteNode {
                    id: id.clone(),
                    parent_id: item
                        .parent_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string),
                    item_type: item.item_type.clone(),
                    size: item.size,
                    updated_at: item.updated_at,
                    rel_path: rel_path.clone(),
                    depth,
                });
            }
        }
        if item.item_type == "D" {
            let mut kids = children.remove(&id).unwrap_or_default();
            kids.sort();
            for kid in kids.into_iter().rev() {
                stack.push((kid, rel_path.clone(), depth, skipped));
            }
        } else if children.contains_key(&id) {
            return Err("远端文件下不能包含子条目".into());
        }
    }
    if visited.len() != by_id.len() {
        return Err("远端目录树不完整：存在无法定位的条目".into());
    }
    filtered.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(RemoteTree {
        active,
        skipped_ids,
        present_ids,
        skipped_dir_rels,
        filtered,
    })
}

fn entry_under_skipped(
    entry: &SyncEntry,
    entries_by_id: &HashMap<String, SyncEntry>,
    skipped_ids: &HashSet<String>,
    skipped_dir_rels: &HashSet<String>,
) -> bool {
    if skipped_ids.contains(&entry.remote_id) {
        return true;
    }
    for dir in skipped_dir_rels {
        if entry.rel_path == *dir || entry.rel_path.starts_with(&format!("{dir}/")) {
            return true;
        }
    }
    let mut current = entry.parent_remote_id.as_ref();
    let mut hops = 0;
    while let Some(parent_id) = current {
        if skipped_ids.contains(parent_id) {
            return true;
        }
        current = entries_by_id
            .get(parent_id)
            .and_then(|item| item.parent_remote_id.as_ref());
        hops += 1;
        if hops > 128 {
            break;
        }
    }
    false
}

fn effective_path(rel: &str, renames: &[(String, String)]) -> String {
    let mut current = rel.to_string();
    for (from, to) in renames {
        if current == *from {
            current = to.clone();
        } else if let Some(rest) = current.strip_prefix(&format!("{from}/")) {
            current = format!("{to}/{rest}");
        }
    }
    current
}

fn rel_depth(rel: &str) -> usize {
    rel.split('/').count()
}

fn action_kind_and_path(action: &SyncAction) -> (&'static str, String) {
    match action {
        SyncAction::CreateDir { rel_path, .. } => ("create_dir", rel_path.clone()),
        SyncAction::DownloadFile { rel_path, .. } => ("download_file", rel_path.clone()),
        SyncAction::RenameLocal { to_rel, .. } => ("rename_local", to_rel.clone()),
        SyncAction::DeleteLocal { rel_path, .. } => ("delete_local", rel_path.clone()),
        SyncAction::RemoveLocalDir { rel_path, .. } => ("remove_local_dir", rel_path.clone()),
        SyncAction::UploadNewFile { rel_path, .. } => ("upload_new_file", rel_path.clone()),
        SyncAction::UploadReplaceFile { rel_path, .. } => {
            ("upload_replace_file", rel_path.clone())
        }
        SyncAction::DeleteRemote { rel_path, .. } => ("delete_remote", rel_path.clone()),
        SyncAction::DeleteRemoteDir { rel_path, .. } => {
            ("delete_remote_dir", rel_path.clone())
        }
        SyncAction::CreateRemoteDir { rel_path } => ("create_remote_dir", rel_path.clone()),
    }
}

fn action_path(action: &SyncAction) -> &str {
    match action {
        SyncAction::CreateDir { rel_path, .. } => rel_path,
        SyncAction::DownloadFile { rel_path, .. } => rel_path,
        SyncAction::RenameLocal { to_rel, .. } => to_rel,
        SyncAction::DeleteLocal { rel_path, .. } => rel_path,
        SyncAction::RemoveLocalDir { rel_path, .. } => rel_path,
        SyncAction::UploadNewFile { rel_path, .. } => rel_path,
        SyncAction::UploadReplaceFile { rel_path, .. } => rel_path,
        SyncAction::DeleteRemote { rel_path, .. } => rel_path,
        SyncAction::DeleteRemoteDir { rel_path, .. } => rel_path,
        SyncAction::CreateRemoteDir { rel_path } => rel_path,
    }
}

fn download_action(node: &RemoteNode, backup_existing: bool) -> SyncAction {
    SyncAction::DownloadFile {
        remote_id: node.id.clone(),
        rel_path: node.rel_path.clone(),
        size: node.size,
        updated_at: node.updated_at,
        backup_existing,
    }
}

#[derive(Debug, Clone)]
struct LocalFileMeta {
    size: i64,
    mtime: Option<i64>,
    filtered: Option<String>,
}

#[derive(Debug, Default)]
struct LocalTree {
    files: HashMap<String, LocalFileMeta>,
    dirs: HashMap<String, usize>,
}

fn scan_local_tree(task: &SyncTask, root: &Path) -> Result<LocalTree, String> {
    let mut out = LocalTree::default();
    match std::fs::symlink_metadata(root) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err("本地同步目录不能是符号链接".into());
        }
        Ok(meta) if meta.is_dir() => {
            walk_local_tree(task, root, "", 0, &mut out)?;
        }
        _ => {}
    }
    Ok(out)
}

fn walk_local_tree(
    task: &SyncTask,
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    out: &mut LocalTree,
) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("读取本地同步目录失败".into()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "读取本地同步目录失败".to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if rel_prefix.is_empty() && name == CONFLICT_DIR {
            continue;
        }
        if name.is_empty() || name == "." || name == ".." || name.ends_with(PART_SUFFIX) {
            continue;
        }
        // 本地文件名必须能通过路径安全校验（与远端 safe_name 规则一致）。
        if safe_name(&name) != name {
            continue;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let next_depth = depth + 1;
        if next_depth > MAX_REL_DEPTH {
            continue;
        }
        let meta = match std::fs::symlink_metadata(entry.path()) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            out.dirs.insert(rel.clone(), next_depth);
            walk_local_tree(task, &entry.path(), &rel, next_depth, out)?;
        } else if meta.is_file() {
            let size = meta.len() as i64;
            let filtered = filter_skip_reason(task, &name, Some(size));
            out.files.insert(
                rel,
                LocalFileMeta {
                    size,
                    mtime: mtime_millis(&meta),
                    filtered,
                },
            );
        }
    }
    Ok(())
}

enum LocalDirState {
    Missing,
    Present,
    Blocked(String),
}

fn local_dir_state(root: &Path, rel: &str) -> LocalDirState {
    let Ok(segments) = validate_rel_path(rel) else {
        return LocalDirState::Blocked("同步路径无效".into());
    };
    let mut current = root.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let last = index + 1 == segments.len();
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return LocalDirState::Blocked("本地路径包含符号链接".into());
                }
                if last {
                    if meta.is_dir() {
                        return LocalDirState::Present;
                    }
                    return LocalDirState::Blocked("本地同名文件已存在".into());
                }
                if !meta.is_dir() {
                    return LocalDirState::Blocked("本地路径的上级不是目录".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return LocalDirState::Missing;
            }
            Err(_) => return LocalDirState::Blocked("读取本地目录状态失败".into()),
        }
    }
    LocalDirState::Missing
}

fn rel_under_any(rel: &str, roots: &[String]) -> bool {
    roots
        .iter()
        .any(|root| rel == root || rel.starts_with(&format!("{root}/")))
}

fn rel_under_rel_set(rel: &str, dirs: &HashSet<String>) -> bool {
    dirs.iter()
        .any(|root| rel == root || rel.starts_with(&format!("{root}/")))
}

fn ancestor_dirs_of(rel: &str) -> Vec<String> {
    let segments: Vec<&str> = rel.split('/').collect();
    let mut out = Vec::new();
    let mut current = String::new();
    for (index, segment) in segments.iter().enumerate() {
        if index + 1 == segments.len() {
            break;
        }
        if index > 0 {
            current.push('/');
        }
        current.push_str(segment);
        out.push(current.clone());
    }
    out
}

/// 远端变更判断：文件比较 size + updatedAt；远端 updatedAt 缺失时保守只按 size 比较。
/// 目录多数无可靠元数据，仅在双方都有时间戳时比较时间戳，否则视为未变。
fn remote_changed(node: &RemoteNode, entry: &SyncEntry) -> bool {
    if entry.item_type == "D" {
        return match (node.updated_at, entry.synced_updated_at) {
            (Some(remote), Some(synced)) => remote != synced,
            _ => false,
        };
    }
    let size_differs = entry.size != node.size;
    match node.updated_at {
        None => size_differs,
        Some(remote) => match entry.synced_updated_at {
            Some(synced) => remote != synced || size_differs,
            None => true,
        },
    }
}

fn local_size_mtime(root: &Path, rel: &str, local: &LocalTree) -> (Option<i64>, Option<i64>) {
    if let Some(meta) = local.files.get(rel) {
        return (Some(meta.size), meta.mtime);
    }
    let path = root.join(rel);
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
            (Some(meta.len() as i64), mtime_millis(&meta))
        }
        _ => (None, None),
    }
}

fn local_file_filtered(local: &LocalTree, rel: &str) -> bool {
    local
        .files
        .get(rel)
        .is_some_and(|meta| meta.filtered.is_some())
}

#[allow(clippy::too_many_arguments)]
fn ensure_remote_dir_chain(
    rel_path: &str,
    include_self: bool,
    active_dir_by_rel: &HashMap<&str, &RemoteNode>,
    active_file_by_rel: &HashMap<&str, &RemoteNode>,
    filtered_rels: &HashSet<String>,
    skipped_dir_rels: &HashSet<String>,
    created: &mut HashSet<String>,
    out: &mut Vec<SyncAction>,
) -> bool {
    let segments: Vec<&str> = rel_path.split('/').collect();
    let count = if include_self {
        segments.len()
    } else {
        segments.len().saturating_sub(1)
    };
    let mut current = String::new();
    for (index, segment) in segments.iter().take(count).enumerate() {
        if index > 0 {
            current.push('/');
        }
        current.push_str(segment);
        if active_dir_by_rel.contains_key(current.as_str()) {
            continue;
        }
        if active_file_by_rel.contains_key(current.as_str())
            || filtered_rels.contains(&current)
            || skipped_dir_rels.contains(&current)
        {
            return false;
        }
        if created.insert(current.clone()) {
            out.push(SyncAction::CreateRemoteDir {
                rel_path: current.clone(),
            });
        }
    }
    true
}

#[allow(clippy::too_many_arguments)]
fn subtree_remote_changed(
    dir_node: &RemoteNode,
    dir_entry: &SyncEntry,
    tree: &RemoteTree,
    entries: &[SyncEntry],
    entries_by_id: &HashMap<String, SyncEntry>,
    old_dir_rel: &str,
) -> bool {
    // 远端目录自身被重命名/移动也视为远端变化。
    if dir_node.rel_path != old_dir_rel {
        return true;
    }
    let prefix = format!("{}/", dir_node.rel_path);
    for node in &tree.active {
        if node.id == dir_node.id || !node.rel_path.starts_with(&prefix) {
            continue;
        }
        match entries_by_id.get(&node.id) {
            Some(ent) => {
                if ent.rel_path != node.rel_path || remote_changed(node, ent) {
                    return true;
                }
            }
            None => return true,
        }
    }
    for ent in entries {
        if ent.remote_id == dir_entry.remote_id || !ent.rel_path.starts_with(&prefix) {
            continue;
        }
        if tree.present_ids.contains(&ent.remote_id) {
            continue;
        }
        if entry_under_skipped(
            ent,
            entries_by_id,
            &tree.skipped_ids,
            &tree.skipped_dir_rels,
        ) {
            continue;
        }
        return true;
    }
    false
}

fn prepare_plan_bidirectional(
    task: &SyncTask,
    entries: Vec<SyncEntry>,
    tree: RemoteTree,
) -> Result<SyncPlan, String> {
    let root = PathBuf::from(&task.local_path);
    let local = scan_local_tree(task, &root)?;
    let entries_by_id: HashMap<String, SyncEntry> = entries
        .iter()
        .cloned()
        .map(|entry| (entry.remote_id.clone(), entry))
        .collect();
    let entries_by_rel: HashMap<String, SyncEntry> = entries
        .iter()
        .cloned()
        .map(|entry| (entry.rel_path.clone(), entry))
        .collect();
    let policy = task.conflict_policy.as_str();
    let filtered = tree.filtered.clone();
    let filtered_count = filtered.len();
    let mut filtered_rels: HashSet<String> =
        filtered.iter().map(|item| item.rel_path.clone()).collect();
    for (rel, meta) in &local.files {
        if meta.filtered.is_some() {
            filtered_rels.insert(rel.clone());
        }
    }

    let mut active_files: Vec<&RemoteNode> = tree
        .active
        .iter()
        .filter(|node| node.item_type == "F")
        .collect();
    active_files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    let mut active_dirs: Vec<&RemoteNode> = tree
        .active
        .iter()
        .filter(|node| node.item_type == "D")
        .collect();
    active_dirs.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    let active_file_by_rel: HashMap<&str, &RemoteNode> = active_files
        .iter()
        .map(|node| (node.rel_path.as_str(), *node))
        .collect();
    let active_dir_by_rel: HashMap<&str, &RemoteNode> = active_dirs
        .iter()
        .map(|node| (node.rel_path.as_str(), *node))
        .collect();

    let mut local_early: Vec<SyncAction> = Vec::new();
    let mut local_dir_actions: Vec<SyncAction> = Vec::new();
    let mut local_file_renames: Vec<SyncAction> = Vec::new();
    let mut create_remote_dirs: Vec<SyncAction> = Vec::new();
    let mut created_remote_dirs: HashSet<String> = HashSet::new();
    let mut uploads: Vec<SyncAction> = Vec::new();
    let mut remote_delete_files: Vec<SyncAction> = Vec::new();
    let mut remote_delete_dirs: Vec<SyncAction> = Vec::new();
    let mut downloads: Vec<SyncAction> = Vec::new();
    let mut conflicts: Vec<SyncConflict> = Vec::new();
    let mut download_count = 0usize;
    let mut upload_count = 0usize;
    let mut remote_delete_count = 0usize;
    let mut unchanged_count = 0usize;
    let mut renames: Vec<(String, String)> = Vec::new();

    // 0. 预判「本地整个目录缺失 + 远端目录内也发生变化」的冲突根：
    //    - backup_and_overwrite：云端胜，恢复本地目录/文件，不删除远端；
    //    - skip：跳过，不删除远端也不恢复；
    //    - local_overwrite_cloud：本地胜，沿用远端删除传播。
    let mut restore_roots: Vec<String> = Vec::new();
    let mut skip_roots: Vec<String> = Vec::new();
    let mut conflict_roots: Vec<String> = Vec::new();
    for node in &active_dirs {
        let Some(entry) = entries_by_id.get(&node.id) else {
            continue;
        };
        if entry.item_type != "D" || rel_under_any(&node.rel_path, &conflict_roots) {
            continue;
        }
        if !matches!(local_dir_state(&root, &entry.rel_path), LocalDirState::Missing) {
            continue;
        }
        if !subtree_remote_changed(node, entry, &tree, &entries, &entries_by_id, &entry.rel_path) {
            continue;
        }
        conflict_roots.push(node.rel_path.clone());
        match policy {
            "local_overwrite_cloud" => conflicts.push(SyncConflict {
                remote_id: node.id.clone(),
                rel_path: node.rel_path.clone(),
                reason: "本地目录已删除但远端已变化，将删除远端目录".into(),
                policy: "local_overwrite_cloud".into(),
            }),
            "skip" => {
                conflicts.push(SyncConflict {
                    remote_id: node.id.clone(),
                    rel_path: node.rel_path.clone(),
                    reason: "本地目录已删除但远端已变化，已按策略跳过".into(),
                    policy: "skip".into(),
                });
                skip_roots.push(node.rel_path.clone());
            }
            _ => {
                conflicts.push(SyncConflict {
                    remote_id: node.id.clone(),
                    rel_path: node.rel_path.clone(),
                    reason: "本地目录已删除但远端已变化，将恢复本地目录".into(),
                    policy: "backup_and_overwrite".into(),
                });
                restore_roots.push(node.rel_path.clone());
            }
        }
    }

    // 1. 远端已不存在的条目（远端删除）：本地未修改 → 删除本地；
    //    本地修改时按策略处理（local_overwrite_cloud 重新上传为远端新文件）。
    let mut absent: Vec<&SyncEntry> = entries
        .iter()
        .filter(|entry| {
            !tree.present_ids.contains(&entry.remote_id)
                && !entry_under_skipped(
                    entry,
                    &entries_by_id,
                    &tree.skipped_ids,
                    &tree.skipped_dir_rels,
                )
        })
        .collect();
    absent.sort_by(|a, b| {
        rel_depth(&b.rel_path)
            .cmp(&rel_depth(&a.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    for entry in absent {
        if entry.item_type == "D" {
            // 沿用原逻辑：远端目录已删除时清理本地目录条目（非空目录不会被物理删除）。
            local_early.push(SyncAction::RemoveLocalDir {
                rel_path: entry.rel_path.clone(),
                remote_id: Some(entry.remote_id.clone()),
            });
            continue;
        }
        if local_file_filtered(&local, &entry.rel_path) {
            continue;
        }
        match local_file_state(&root, &entry.rel_path, Some(entry)) {
            LocalFileState::Missing | LocalFileState::Unchanged => {
                local_early.push(SyncAction::DeleteLocal {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(entry.remote_id.clone()),
                });
            }
            LocalFileState::Modified => match policy {
                "local_overwrite_cloud" => {
                    conflicts.push(SyncConflict {
                        remote_id: entry.remote_id.clone(),
                        rel_path: entry.rel_path.clone(),
                        reason: "远端已删除文件，本地已修改，将重新上传".into(),
                        policy: "local_overwrite_cloud".into(),
                    });
                    if ensure_remote_dir_chain(
                        &entry.rel_path,
                        false,
                        &active_dir_by_rel,
                        &active_file_by_rel,
                        &filtered_rels,
                        &tree.skipped_dir_rels,
                        &mut created_remote_dirs,
                        &mut create_remote_dirs,
                    ) {
                        let (size, local_mtime) =
                            local_size_mtime(&root, &entry.rel_path, &local);
                        uploads.push(SyncAction::UploadNewFile {
                            rel_path: entry.rel_path.clone(),
                            size,
                            local_mtime,
                        });
                        upload_count += 1;
                    }
                }
                "skip" => {
                    conflicts.push(SyncConflict {
                        remote_id: entry.remote_id.clone(),
                        rel_path: entry.rel_path.clone(),
                        reason: "本地文件已修改，已跳过远端删除".into(),
                        policy: "skip".into(),
                    });
                    // 沿用原逻辑：结构阶段执行 DeleteLocal，apply 按 skip 保留本地修改文件并移除条目。
                    local_early.push(SyncAction::DeleteLocal {
                        rel_path: entry.rel_path.clone(),
                        remote_id: Some(entry.remote_id.clone()),
                    });
                }
                _ => {
                    conflicts.push(SyncConflict {
                        remote_id: entry.remote_id.clone(),
                        rel_path: entry.rel_path.clone(),
                        reason: "本地文件已修改，将备份后删除".into(),
                        policy: "backup_and_overwrite".into(),
                    });
                    local_early.push(SyncAction::DeleteLocal {
                        rel_path: entry.rel_path.clone(),
                        remote_id: Some(entry.remote_id.clone()),
                    });
                }
            },
            LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                remote_id: entry.remote_id.clone(),
                rel_path: entry.rel_path.clone(),
                reason,
                policy: "blocked".into(),
            }),
        }
    }

    // 2. 远端目录（父目录优先）：跟随远端重命名/新建本地目录；本地目录缺失 → 删除远端目录（或冲突策略）。
    for node in &active_dirs {
        if rel_under_any(&node.rel_path, &skip_roots) {
            continue;
        }
        if rel_under_any(&node.rel_path, &restore_roots) {
            let need_create = match entries_by_id.get(&node.id) {
                Some(entry) if entry.item_type == "D" => !matches!(
                    local_dir_state(&root, &entry.rel_path),
                    LocalDirState::Present
                ),
                _ => true,
            };
            if need_create {
                local_dir_actions.push(SyncAction::CreateDir {
                    rel_path: node.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                    parent_remote_id: node.parent_id.clone(),
                });
            }
            continue;
        }
        match entries_by_id.get(&node.id) {
            Some(entry) if entry.item_type == "D" => {
                match local_dir_state(&root, &entry.rel_path) {
                    LocalDirState::Missing => {
                        remote_delete_dirs.push(SyncAction::DeleteRemoteDir {
                            rel_path: node.rel_path.clone(),
                            remote_id: node.id.clone(),
                        });
                        remote_delete_count += 1;
                    }
                    LocalDirState::Present => {
                        let old_effective = effective_path(&entry.rel_path, &renames);
                        if old_effective != node.rel_path {
                            local_dir_actions.push(SyncAction::RenameLocal {
                                from_rel: old_effective.clone(),
                                to_rel: node.rel_path.clone(),
                                remote_id: Some(node.id.clone()),
                                parent_remote_id: node.parent_id.clone(),
                            });
                            renames.push((old_effective, node.rel_path.clone()));
                        }
                    }
                    LocalDirState::Blocked(reason) => conflicts.push(SyncConflict {
                        remote_id: node.id.clone(),
                        rel_path: node.rel_path.clone(),
                        reason,
                        policy: "blocked".into(),
                    }),
                }
            }
            Some(entry) if entry.item_type == "F" => {
                local_early.push(SyncAction::DeleteLocal {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                });
                local_dir_actions.push(SyncAction::CreateDir {
                    rel_path: node.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                    parent_remote_id: node.parent_id.clone(),
                });
            }
            _ => {
                if local.files.contains_key(&node.rel_path) {
                    conflicts.push(SyncConflict {
                        remote_id: node.id.clone(),
                        rel_path: node.rel_path.clone(),
                        reason: "本地文件与远端目录同名".into(),
                        policy: "blocked".into(),
                    });
                } else {
                    local_dir_actions.push(SyncAction::CreateDir {
                        rel_path: node.rel_path.clone(),
                        remote_id: Some(node.id.clone()),
                        parent_remote_id: node.parent_id.clone(),
                    });
                }
            }
        }
    }

    // 3. 远端文件：新增/修改下载、重命名跟随、本地修改上传/冲突、本地删除传播到远端。
    for node in &active_files {
        if rel_under_any(&node.rel_path, &skip_roots) {
            continue;
        }
        let restore = rel_under_any(&node.rel_path, &restore_roots);
        match entries_by_id.get(&node.id) {
            Some(entry) if entry.item_type == "D" => {
                local_early.push(SyncAction::RemoveLocalDir {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                });
                match local_file_state(&root, &node.rel_path, None) {
                    LocalFileState::Missing | LocalFileState::Unchanged => {
                        downloads.push(download_action(node, false));
                        download_count += 1;
                    }
                    LocalFileState::Modified => match policy {
                        "local_overwrite_cloud" => conflicts.push(SyncConflict {
                            remote_id: node.id.clone(),
                            rel_path: node.rel_path.clone(),
                            reason: "本地路径已存在文件，本地优先策略不覆盖".into(),
                            policy: "local_overwrite_cloud".into(),
                        }),
                        "skip" => conflicts.push(SyncConflict {
                            remote_id: node.id.clone(),
                            rel_path: node.rel_path.clone(),
                            reason: "本地路径已存在文件，已按策略跳过".into(),
                            policy: "skip".into(),
                        }),
                        _ => {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地路径已存在文件，将备份后覆盖".into(),
                                policy: "backup_and_overwrite".into(),
                            });
                            downloads.push(download_action(node, true));
                            download_count += 1;
                        }
                    },
                    LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                        remote_id: node.id.clone(),
                        rel_path: node.rel_path.clone(),
                        reason,
                        policy: "blocked".into(),
                    }),
                }
            }
            Some(entry) if entry.item_type == "F" => {
                let physical_rel = entry.rel_path.clone();
                if local_file_filtered(&local, &physical_rel) {
                    continue;
                }
                let old_effective = effective_path(&entry.rel_path, &renames);
                let remote_renamed = old_effective != node.rel_path;
                let changed = remote_changed(node, entry);
                match local_file_state(&root, &physical_rel, Some(entry)) {
                    LocalFileState::Missing => {
                        if restore {
                            downloads.push(download_action(node, false));
                            download_count += 1;
                            continue;
                        }
                        if changed || remote_renamed {
                            match policy {
                                "local_overwrite_cloud" => {
                                    conflicts.push(SyncConflict {
                                        remote_id: node.id.clone(),
                                        rel_path: node.rel_path.clone(),
                                        reason: "本地文件已删除但远端已变化，将删除远端文件"
                                            .into(),
                                        policy: "local_overwrite_cloud".into(),
                                    });
                                    remote_delete_files.push(SyncAction::DeleteRemote {
                                        rel_path: node.rel_path.clone(),
                                        remote_id: node.id.clone(),
                                    });
                                    remote_delete_count += 1;
                                }
                                "skip" => conflicts.push(SyncConflict {
                                    remote_id: node.id.clone(),
                                    rel_path: node.rel_path.clone(),
                                    reason: "本地文件已删除但远端已变化，已按策略跳过".into(),
                                    policy: "skip".into(),
                                }),
                                _ => {
                                    conflicts.push(SyncConflict {
                                        remote_id: node.id.clone(),
                                        rel_path: node.rel_path.clone(),
                                        reason: "本地文件已删除但远端已变化，将重新下载恢复".into(),
                                        policy: "backup_and_overwrite".into(),
                                    });
                                    downloads.push(download_action(node, false));
                                    download_count += 1;
                                }
                            }
                        } else {
                            remote_delete_files.push(SyncAction::DeleteRemote {
                                rel_path: node.rel_path.clone(),
                                remote_id: node.id.clone(),
                            });
                            remote_delete_count += 1;
                        }
                    }
                    LocalFileState::Unchanged => {
                        if remote_renamed {
                            local_file_renames.push(SyncAction::RenameLocal {
                                from_rel: old_effective,
                                to_rel: node.rel_path.clone(),
                                remote_id: Some(node.id.clone()),
                                parent_remote_id: node.parent_id.clone(),
                            });
                        }
                        let needs_download = changed || entry.state != "synced";
                        if !needs_download {
                            unchanged_count += 1;
                            continue;
                        }
                        downloads.push(download_action(node, false));
                        download_count += 1;
                    }
                    LocalFileState::Modified => {
                        if restore {
                            downloads.push(download_action(node, true));
                            download_count += 1;
                            continue;
                        }
                        if changed {
                            match policy {
                                "local_overwrite_cloud" => {
                                    conflicts.push(SyncConflict {
                                        remote_id: node.id.clone(),
                                        rel_path: node.rel_path.clone(),
                                        reason: "本地文件已修改且远端已变化，将用本地覆盖云端"
                                            .into(),
                                        policy: "local_overwrite_cloud".into(),
                                    });
                                    if remote_renamed {
                                        local_file_renames.push(SyncAction::RenameLocal {
                                            from_rel: old_effective,
                                            to_rel: node.rel_path.clone(),
                                            remote_id: Some(node.id.clone()),
                                            parent_remote_id: node.parent_id.clone(),
                                        });
                                    }
                                    let (size, local_mtime) =
                                        local_size_mtime(&root, &physical_rel, &local);
                                    uploads.push(SyncAction::UploadReplaceFile {
                                        rel_path: node.rel_path.clone(),
                                        remote_id: entry.remote_id.clone(),
                                        size,
                                        local_mtime,
                                    });
                                    upload_count += 1;
                                }
                                "skip" => conflicts.push(SyncConflict {
                                    remote_id: node.id.clone(),
                                    rel_path: node.rel_path.clone(),
                                    reason: "本地文件已修改且远端已变化，已按策略跳过".into(),
                                    policy: "skip".into(),
                                }),
                                _ => {
                                    conflicts.push(SyncConflict {
                                        remote_id: node.id.clone(),
                                        rel_path: node.rel_path.clone(),
                                        reason: "本地文件已修改，将备份后覆盖".into(),
                                        policy: "backup_and_overwrite".into(),
                                    });
                                    if remote_renamed {
                                        local_file_renames.push(SyncAction::RenameLocal {
                                            from_rel: old_effective,
                                            to_rel: node.rel_path.clone(),
                                            remote_id: Some(node.id.clone()),
                                            parent_remote_id: node.parent_id.clone(),
                                        });
                                    }
                                    downloads.push(download_action(node, true));
                                    download_count += 1;
                                }
                            }
                        } else {
                            if remote_renamed {
                                local_file_renames.push(SyncAction::RenameLocal {
                                    from_rel: old_effective,
                                    to_rel: node.rel_path.clone(),
                                    remote_id: Some(node.id.clone()),
                                    parent_remote_id: node.parent_id.clone(),
                                });
                            }
                            let (size, local_mtime) =
                                local_size_mtime(&root, &physical_rel, &local);
                            uploads.push(SyncAction::UploadReplaceFile {
                                rel_path: node.rel_path.clone(),
                                remote_id: entry.remote_id.clone(),
                                size,
                                local_mtime,
                            });
                            upload_count += 1;
                        }
                    }
                    LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                        remote_id: node.id.clone(),
                        rel_path: node.rel_path.clone(),
                        reason,
                        policy: "blocked".into(),
                    }),
                }
            }
            _ => match local_file_state(&root, &node.rel_path, None) {
                LocalFileState::Missing | LocalFileState::Unchanged => {
                    downloads.push(download_action(node, false));
                    download_count += 1;
                }
                LocalFileState::Modified => {
                    if local_file_filtered(&local, &node.rel_path)
                        || filtered_rels.contains(&node.rel_path)
                    {
                        continue;
                    }
                    match policy {
                        "local_overwrite_cloud" => {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地新增文件与远端同名，将用本地覆盖云端".into(),
                                policy: "local_overwrite_cloud".into(),
                            });
                            let (size, local_mtime) =
                                local_size_mtime(&root, &node.rel_path, &local);
                            uploads.push(SyncAction::UploadReplaceFile {
                                rel_path: node.rel_path.clone(),
                                remote_id: node.id.clone(),
                                size,
                                local_mtime,
                            });
                            upload_count += 1;
                        }
                        "skip" => conflicts.push(SyncConflict {
                            remote_id: node.id.clone(),
                            rel_path: node.rel_path.clone(),
                            reason: "本地新增文件与远端同名，已按策略跳过".into(),
                            policy: "skip".into(),
                        }),
                        _ => {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地新增文件与远端同名，将备份后覆盖".into(),
                                policy: "backup_and_overwrite".into(),
                            });
                            downloads.push(download_action(node, true));
                            download_count += 1;
                        }
                    }
                }
                LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                    remote_id: node.id.clone(),
                    rel_path: node.rel_path.clone(),
                    reason,
                    policy: "blocked".into(),
                }),
            },
        }
    }

    // 4. 本地新增文件：无对应 entry、远端树也无同名条目 → 先补齐远端父目录链再上传。
    let mut local_files_sorted: Vec<(&String, &LocalFileMeta)> = local.files.iter().collect();
    local_files_sorted.sort_by(|a, b| a.0.cmp(b.0));
    for (rel, meta) in local_files_sorted {
        if meta.filtered.is_some()
            || entries_by_rel.contains_key(rel)
            || filtered_rels.contains(rel)
            || rel_under_rel_set(rel, &tree.skipped_dir_rels)
        {
            continue;
        }
        if let Some(dir_node) = active_dir_by_rel.get(rel.as_str()) {
            conflicts.push(SyncConflict {
                remote_id: dir_node.id.clone(),
                rel_path: rel.clone(),
                reason: "本地文件与远端目录同名".into(),
                policy: "blocked".into(),
            });
            continue;
        }
        if active_file_by_rel.contains_key(rel.as_str()) {
            // 远端新增同名文件的冲突已在远端文件分支处理；远端已有 entry 时由 entry 分支处理。
            continue;
        }
        let mut ancestor_conflict: Option<String> = None;
        for prefix in ancestor_dirs_of(rel) {
            if active_file_by_rel.contains_key(prefix.as_str())
                || filtered_rels.contains(&prefix)
            {
                ancestor_conflict = Some(prefix);
                break;
            }
        }
        if let Some(prefix) = ancestor_conflict {
            conflicts.push(SyncConflict {
                remote_id: active_file_by_rel
                    .get(prefix.as_str())
                    .map(|node| node.id.clone())
                    .unwrap_or_default(),
                rel_path: rel.clone(),
                reason: "本地文件的上级目录与远端文件同名".into(),
                policy: "blocked".into(),
            });
            continue;
        }
        if !ensure_remote_dir_chain(
            rel,
            false,
            &active_dir_by_rel,
            &active_file_by_rel,
            &filtered_rels,
            &tree.skipped_dir_rels,
            &mut created_remote_dirs,
            &mut create_remote_dirs,
        ) {
            continue;
        }
        uploads.push(SyncAction::UploadNewFile {
            rel_path: rel.clone(),
            size: Some(meta.size),
            local_mtime: meta.mtime,
        });
        upload_count += 1;
    }

    // 5. 本地新增目录（含空目录）：远端不存在时按父先子后创建。
    let mut local_dirs_sorted: Vec<(&String, &usize)> = local.dirs.iter().collect();
    local_dirs_sorted.sort_by(|a, b| a.1.cmp(b.1).then_with(|| a.0.cmp(b.0)));
    for (rel, _depth) in local_dirs_sorted {
        if entries_by_rel.contains_key(rel)
            || active_dir_by_rel.contains_key(rel.as_str())
            || active_file_by_rel.contains_key(rel.as_str())
            || filtered_rels.contains(rel)
            || rel_under_rel_set(rel, &tree.skipped_dir_rels)
        {
            continue;
        }
        let mut ancestor_blocked = false;
        for prefix in ancestor_dirs_of(rel) {
            if active_file_by_rel.contains_key(prefix.as_str())
                || filtered_rels.contains(&prefix)
            {
                ancestor_blocked = true;
                break;
            }
        }
        if ancestor_blocked {
            continue;
        }
        ensure_remote_dir_chain(
            rel,
            true,
            &active_dir_by_rel,
            &active_file_by_rel,
            &filtered_rels,
            &tree.skipped_dir_rels,
            &mut created_remote_dirs,
            &mut create_remote_dirs,
        );
    }

    // 动作顺序：本地结构（深路径优先）→ 本地重命名 → 创建远端目录（父先子后）
    // → 上传（新增/替换）→ 删除远端文件 → 删除远端目录（深路径优先）→ 下载。
    local_early.sort_by(|a, b| {
        rel_depth(action_path(b))
            .cmp(&rel_depth(action_path(a)))
            .then_with(|| action_path(a).cmp(action_path(b)))
    });
    local_file_renames.sort_by(|a, b| action_path(a).cmp(action_path(b)));
    create_remote_dirs.sort_by(|a, b| {
        rel_depth(action_path(a))
            .cmp(&rel_depth(action_path(b)))
            .then_with(|| action_path(a).cmp(action_path(b)))
    });
    uploads.sort_by(|a, b| action_path(a).cmp(action_path(b)));
    remote_delete_files.sort_by(|a, b| action_path(a).cmp(action_path(b)));
    remote_delete_dirs.sort_by(|a, b| {
        rel_depth(action_path(b))
            .cmp(&rel_depth(action_path(a)))
            .then_with(|| action_path(a).cmp(action_path(b)))
    });
    downloads.sort_by(|a, b| action_path(a).cmp(action_path(b)));

    let mut actions = local_early;
    actions.extend(local_dir_actions);
    actions.extend(local_file_renames);
    actions.extend(create_remote_dirs);
    actions.extend(uploads);
    actions.extend(remote_delete_files);
    actions.extend(remote_delete_dirs);
    actions.extend(downloads);
    Ok(SyncPlan {
        task_id: task.id.clone(),
        actions,
        conflicts,
        download_count,
        upload_count,
        remote_delete_count,
        unchanged_count,
        filtered_count,
        filtered,
    })
}

fn download_only_policy_wins_local(policy: &str) -> bool {
    // 单向下行模式只有 backup_and_overwrite 会覆盖本地；skip / local_overwrite_cloud 均保留本地。
    policy == "backup_and_overwrite"
}

fn prepare_plan_core(
    db: &DiskSyncDb,
    task_id: &str,
    account_id: &str,
    remote_items: Vec<SyncRemoteItem>,
) -> Result<SyncPlan, String> {
    let task = db.get_task(task_id, account_id)?;
    let entries = db.list_entries(&task.id)?;
    let tree = build_remote_tree(&task, remote_items)?;
    if task.mode == "bidirectional" {
        prepare_plan_bidirectional(&task, entries, tree)
    } else {
        prepare_plan_download_only(&task, entries, tree)
    }
}

fn prepare_plan_download_only(
    task: &SyncTask,
    entries: Vec<SyncEntry>,
    tree: RemoteTree,
) -> Result<SyncPlan, String> {
    let root = PathBuf::from(&task.local_path);
    let entries_by_id: HashMap<String, SyncEntry> = entries
        .iter()
        .cloned()
        .map(|entry| (entry.remote_id.clone(), entry))
        .collect();
    let filtered = tree.filtered.clone();
    let filtered_count = filtered.len();
    let policy = task.conflict_policy.as_str();
    let mut conflicts: Vec<SyncConflict> = Vec::new();
    let mut early: Vec<SyncAction> = Vec::new();
    let mut dir_actions: Vec<SyncAction> = Vec::new();
    let mut file_actions: Vec<SyncAction> = Vec::new();
    let mut download_count = 0usize;
    let mut unchanged_count = 0usize;

    // 1. 远端已不存在的条目：文件删除 / 空目录清理（深路径优先）。
    let mut absent: Vec<&SyncEntry> = entries
        .iter()
        .filter(|entry| {
            !tree.present_ids.contains(&entry.remote_id)
                && !entry_under_skipped(
                    entry,
                    &entries_by_id,
                    &tree.skipped_ids,
                    &tree.skipped_dir_rels,
                )
        })
        .collect();
    absent.sort_by(|a, b| {
        rel_depth(&b.rel_path)
            .cmp(&rel_depth(&a.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    for entry in absent {
        if entry.item_type == "D" {
            early.push(SyncAction::RemoveLocalDir {
                rel_path: entry.rel_path.clone(),
                remote_id: Some(entry.remote_id.clone()),
            });
            continue;
        }
        match local_file_state(&root, &entry.rel_path, Some(entry)) {
            LocalFileState::Missing | LocalFileState::Unchanged => {
                early.push(SyncAction::DeleteLocal {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(entry.remote_id.clone()),
                });
            }
            LocalFileState::Modified => {
                if !download_only_policy_wins_local(policy) {
                    conflicts.push(SyncConflict {
                        remote_id: entry.remote_id.clone(),
                        rel_path: entry.rel_path.clone(),
                        reason: "本地文件已修改，已跳过远端删除".into(),
                        policy: "skip".into(),
                    });
                } else {
                    conflicts.push(SyncConflict {
                        remote_id: entry.remote_id.clone(),
                        rel_path: entry.rel_path.clone(),
                        reason: "本地文件已修改，将备份后删除".into(),
                        policy: "backup_and_overwrite".into(),
                    });
                }
                early.push(SyncAction::DeleteLocal {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(entry.remote_id.clone()),
                });
            }
            LocalFileState::Blocked(reason) => {
                conflicts.push(SyncConflict {
                    remote_id: entry.remote_id.clone(),
                    rel_path: entry.rel_path.clone(),
                    reason,
                    policy: "blocked".into(),
                });
            }
        }
    }

    // 2. 目录（父目录优先）：重命名/移动跟随，新增目录创建。
    let mut renames: Vec<(String, String)> = Vec::new();
    let mut active_dirs: Vec<&RemoteNode> = tree
        .active
        .iter()
        .filter(|node| node.item_type == "D")
        .collect();
    active_dirs.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    for node in active_dirs {
        match entries_by_id.get(&node.id) {
            Some(entry) if entry.item_type == "D" => {
                let old_effective = effective_path(&entry.rel_path, &renames);
                if old_effective != node.rel_path {
                    dir_actions.push(SyncAction::RenameLocal {
                        from_rel: old_effective.clone(),
                        to_rel: node.rel_path.clone(),
                        remote_id: Some(node.id.clone()),
                        parent_remote_id: node.parent_id.clone(),
                    });
                    renames.push((old_effective, node.rel_path.clone()));
                }
            }
            Some(entry) if entry.item_type == "F" => {
                early.push(SyncAction::DeleteLocal {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                });
                dir_actions.push(SyncAction::CreateDir {
                    rel_path: node.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                    parent_remote_id: node.parent_id.clone(),
                });
            }
            _ => {
                dir_actions.push(SyncAction::CreateDir {
                    rel_path: node.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                    parent_remote_id: node.parent_id.clone(),
                });
            }
        }
    }

    // 3. 文件：按路径排序，先跟随重命名，再按需下载。
    let mut active_files: Vec<&RemoteNode> = tree
        .active
        .iter()
        .filter(|node| node.item_type == "F")
        .collect();
    active_files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    for node in active_files {
        match entries_by_id.get(&node.id) {
            Some(entry) if entry.item_type == "D" => {
                early.push(SyncAction::RemoveLocalDir {
                    rel_path: entry.rel_path.clone(),
                    remote_id: Some(node.id.clone()),
                });
                match local_file_state(&root, &node.rel_path, None) {
                    LocalFileState::Missing => {
                        file_actions.push(download_action(node, false));
                        download_count += 1;
                    }
                    LocalFileState::Modified => {
                        if !download_only_policy_wins_local(policy) {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地路径已存在文件，已按策略跳过".into(),
                                policy: "skip".into(),
                            });
                        } else {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地路径已存在文件，将备份后覆盖".into(),
                                policy: "backup_and_overwrite".into(),
                            });
                            file_actions.push(download_action(node, true));
                            download_count += 1;
                        }
                    }
                    LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                        remote_id: node.id.clone(),
                        rel_path: node.rel_path.clone(),
                        reason,
                        policy: "blocked".into(),
                    }),
                    LocalFileState::Unchanged => {}
                }
            }
            Some(entry) if entry.item_type == "F" => {
                let old_effective = effective_path(&entry.rel_path, &renames);
                if old_effective != node.rel_path {
                    file_actions.push(SyncAction::RenameLocal {
                        from_rel: old_effective,
                        to_rel: node.rel_path.clone(),
                        remote_id: Some(node.id.clone()),
                        parent_remote_id: node.parent_id.clone(),
                    });
                }
                let metadata_changed =
                    entry.synced_updated_at != node.updated_at || entry.size != node.size;
                let needs_download = metadata_changed || entry.state != "synced";
                if !needs_download {
                    unchanged_count += 1;
                    continue;
                }
                // 本地物理路径仍为 DB 中的旧相对路径（重命名动作尚未执行）。
                match local_file_state(&root, &entry.rel_path, Some(entry)) {
                    LocalFileState::Missing | LocalFileState::Unchanged => {
                        file_actions.push(download_action(node, false));
                        download_count += 1;
                    }
                    LocalFileState::Modified => {
                        if !download_only_policy_wins_local(policy) {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地文件已修改，已按策略跳过覆盖".into(),
                                policy: "skip".into(),
                            });
                        } else {
                            conflicts.push(SyncConflict {
                                remote_id: node.id.clone(),
                                rel_path: node.rel_path.clone(),
                                reason: "本地文件已修改，将备份后覆盖".into(),
                                policy: "backup_and_overwrite".into(),
                            });
                            file_actions.push(download_action(node, true));
                            download_count += 1;
                        }
                    }
                    LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                        remote_id: node.id.clone(),
                        rel_path: node.rel_path.clone(),
                        reason,
                        policy: "blocked".into(),
                    }),
                }
            }
            _ => match local_file_state(&root, &node.rel_path, None) {
                LocalFileState::Missing | LocalFileState::Unchanged => {
                    file_actions.push(download_action(node, false));
                    download_count += 1;
                }
                LocalFileState::Modified => {
                    if !download_only_policy_wins_local(policy) {
                        conflicts.push(SyncConflict {
                            remote_id: node.id.clone(),
                            rel_path: node.rel_path.clone(),
                            reason: "本地路径已存在文件，已按策略跳过".into(),
                            policy: "skip".into(),
                        });
                    } else {
                        conflicts.push(SyncConflict {
                            remote_id: node.id.clone(),
                            rel_path: node.rel_path.clone(),
                            reason: "本地路径已存在文件，将备份后覆盖".into(),
                            policy: "backup_and_overwrite".into(),
                        });
                        file_actions.push(download_action(node, true));
                        download_count += 1;
                    }
                }
                LocalFileState::Blocked(reason) => conflicts.push(SyncConflict {
                    remote_id: node.id.clone(),
                    rel_path: node.rel_path.clone(),
                    reason,
                    policy: "blocked".into(),
                }),
            },
        }
    }

    early.sort_by(|a, b| {
        rel_depth(action_path(b))
            .cmp(&rel_depth(action_path(a)))
            .then_with(|| action_path(a).cmp(action_path(b)))
    });
    let mut actions = early;
    actions.extend(dir_actions);
    actions.extend(file_actions);
    Ok(SyncPlan {
        task_id: task.id.clone(),
        actions,
        conflicts,
        download_count,
        upload_count: 0,
        remote_delete_count: 0,
        unchanged_count,
        filtered_count,
        filtered,
    })
}

#[tauri::command]
pub fn disk_sync_prepare_plan(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
    remote_items: Vec<SyncRemoteItem>,
) -> Result<SyncPlan, String> {
    prepare_plan_core(db.inner(), &task_id, &account_id, remote_items)
}

fn reconcile_entries_core(
    db: &DiskSyncDb,
    task_id: &str,
    account_id: &str,
    remote_items: Vec<SyncRemoteItem>,
) -> Result<ReconcileResult, String> {
    let task = db.get_task(task_id, account_id)?;
    let tree = build_remote_tree(&task, remote_items)?;
    let root = PathBuf::from(&task.local_path);
    let local = scan_local_tree(&task, &root)?;
    let mut desired: Vec<ReconcileEntry> = Vec::new();
    for node in &tree.active {
        let parent = node
            .parent_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if node.item_type == "F" {
            let Some(meta) = local.files.get(&node.rel_path) else {
                continue;
            };
            desired.push(ReconcileEntry {
                remote_id: node.id.clone(),
                parent_remote_id: parent,
                rel_path: node.rel_path.clone(),
                item_type: "F".into(),
                size: node.size,
                remote_updated_at: node.updated_at,
                synced_updated_at: node.updated_at,
                local_mtime: meta.mtime,
                local_size: Some(meta.size),
            });
        } else if node.item_type == "D" && local.dirs.contains_key(&node.rel_path) {
            desired.push(ReconcileEntry {
                remote_id: node.id.clone(),
                parent_remote_id: parent,
                rel_path: node.rel_path.clone(),
                item_type: "D".into(),
                size: None,
                remote_updated_at: None,
                synced_updated_at: None,
                local_mtime: None,
                local_size: None,
            });
        }
    }
    let (entry_count, removed_count) =
        db.apply_reconcile(&task.id, &desired, &tree.present_ids)?;
    Ok(ReconcileResult {
        task_id: task.id,
        entry_count,
        removed_count,
    })
}

#[tauri::command]
pub fn disk_sync_reconcile_entries(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
    remote_items: Vec<SyncRemoteItem>,
) -> Result<ReconcileResult, String> {
    reconcile_entries_core(db.inner(), &task_id, &account_id, remote_items)
}

fn apply_create_dir(
    db: &DiskSyncDb,
    task: &SyncTask,
    root: &Path,
    rel_path: &str,
    remote_id: Option<&str>,
    parent_remote_id: Option<&str>,
) -> Result<(), String> {
    ensure_dir_inside(root, rel_path)?;
    if let Some(remote_id) = remote_id {
        db.upsert_dir_entry(&task.id, remote_id, parent_remote_id, rel_path)?;
    }
    Ok(())
}

fn apply_rename_local(
    db: &DiskSyncDb,
    task: &SyncTask,
    root: &Path,
    from_rel: &str,
    to_rel: &str,
    remote_id: Option<&str>,
    parent_remote_id: Option<&str>,
) -> Result<(), String> {
    validate_rel_path(from_rel)?;
    let to_segments = validate_rel_path(to_rel)?;
    if to_segments.len() > 1 {
        ensure_dir_inside(root, &to_segments[..to_segments.len() - 1].join("/"))?;
    }
    let from_path = resolve_inside(root, from_rel)?;
    let to_path = resolve_inside(root, to_rel)?;
    if from_rel != to_rel {
        match std::fs::symlink_metadata(&from_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("源路径是符号链接，已拒绝移动".into());
                }
                if let Ok(to_meta) = std::fs::symlink_metadata(&to_path) {
                    if to_meta.file_type().is_symlink() {
                        return Err("目标路径是符号链接，已拒绝移动".into());
                    }
                    return Err("目标路径已存在，无法重命名".into());
                }
                move_path(&from_path, &to_path)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("读取源路径失败".into()),
        }
    }
    db.rename_entry_prefix(&task.id, from_rel, to_rel, remote_id, parent_remote_id)
}

fn apply_delete_local(
    db: &DiskSyncDb,
    task: &SyncTask,
    root: &Path,
    rel_path: &str,
    remote_id: Option<&str>,
) -> Result<(), String> {
    validate_rel_path(rel_path)?;
    let path = resolve_inside(root, rel_path)?;
    let entry = match remote_id {
        Some(id) => db.get_entry(&task.id, id)?,
        None => db.get_entry_by_rel(&task.id, rel_path)?,
    };
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("目标路径是符号链接，已拒绝删除".into());
            }
            if meta.is_dir() {
                return Err("目标是目录，不能按文件删除".into());
            }
            let modified = match &entry {
                Some(item) if item.item_type == "F" => !local_matches_meta(&meta, item),
                _ => true,
            };
            if modified {
                if task.conflict_policy == "backup_and_overwrite" {
                    backup_local_file(root, &task.id, rel_path, &path)?;
                    std::fs::remove_file(&path).map_err(|e| format!("删除本地文件失败：{e}"))?;
                }
                // skip / local_overwrite_cloud 策略：保留本地已修改文件，仅移除同步条目。
            } else {
                std::fs::remove_file(&path).map_err(|e| format!("删除本地文件失败：{e}"))?;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("读取本地文件失败".into()),
    }
    if let Some(item) = entry {
        db.delete_entry(&task.id, &item.remote_id)?;
    }
    Ok(())
}

fn apply_remove_local_dir(
    db: &DiskSyncDb,
    task: &SyncTask,
    root: &Path,
    rel_path: &str,
    remote_id: Option<&str>,
) -> Result<(), String> {
    validate_rel_path(rel_path)?;
    let path = resolve_inside(root, rel_path)?;
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("目标路径是符号链接，已拒绝删除".into());
            }
            if meta.is_dir() {
                // 只删空目录；目录内仍有未同步的本地文件时保留。
                let _ = std::fs::remove_dir(&path);
            } else {
                return Err("目标是文件，不能按目录删除".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("读取本地目录失败".into()),
    }
    if let Some(id) = remote_id {
        if db.get_entry(&task.id, id)?.is_some() {
            db.delete_entry(&task.id, id)?;
        } else {
            db.delete_entry_by_rel(&task.id, rel_path)?;
        }
    } else {
        db.delete_entry_by_rel(&task.id, rel_path)?;
    }
    Ok(())
}

fn apply_structural_core(
    db: &DiskSyncDb,
    task_id: &str,
    account_id: &str,
    actions: &[SyncAction],
) -> Result<Vec<ActionError>, String> {
    let task = db.get_task(task_id, account_id)?;
    let root = PathBuf::from(&task.local_path);
    ensure_root_dir(&root)?;
    let mut errors = Vec::new();
    for (index, action) in actions.iter().enumerate() {
        let result = match action {
            // 下载动作由文件通道执行，结构阶段忽略。
            SyncAction::DownloadFile { .. } => Ok(()),
            // 双向动作由前端上传/远端删除执行器处理，结构阶段忽略。
            SyncAction::UploadNewFile { .. }
            | SyncAction::UploadReplaceFile { .. }
            | SyncAction::DeleteRemote { .. }
            | SyncAction::DeleteRemoteDir { .. }
            | SyncAction::CreateRemoteDir { .. } => Ok(()),
            SyncAction::CreateDir {
                rel_path,
                remote_id,
                parent_remote_id,
            } => apply_create_dir(
                db,
                &task,
                &root,
                rel_path,
                remote_id.as_deref(),
                parent_remote_id.as_deref(),
            ),
            SyncAction::RenameLocal {
                from_rel,
                to_rel,
                remote_id,
                parent_remote_id,
            } => apply_rename_local(
                db,
                &task,
                &root,
                from_rel,
                to_rel,
                remote_id.as_deref(),
                parent_remote_id.as_deref(),
            ),
            SyncAction::DeleteLocal {
                rel_path,
                remote_id,
            } => apply_delete_local(db, &task, &root, rel_path, remote_id.as_deref()),
            SyncAction::RemoveLocalDir {
                rel_path,
                remote_id,
            } => apply_remove_local_dir(db, &task, &root, rel_path, remote_id.as_deref()),
        };
        if let Err(error) = result {
            let (kind, rel_path) = action_kind_and_path(action);
            errors.push(ActionError {
                action_index: index,
                kind: kind.to_string(),
                rel_path,
                error,
            });
        }
    }
    Ok(errors)
}

#[tauri::command]
pub fn disk_sync_apply_structural(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
    actions: Vec<SyncAction>,
) -> Result<Vec<ActionError>, String> {
    apply_structural_core(db.inner(), &task_id, &account_id, &actions)
}

fn walk_local_files(
    dir: &Path,
    rel_prefix: &str,
    out: &mut Vec<(String, std::fs::Metadata)>,
) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("读取本地同步目录失败".into()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "读取本地同步目录失败".to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if rel_prefix.is_empty() && name == CONFLICT_DIR {
            continue;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let meta = std::fs::symlink_metadata(entry.path())
            .map_err(|_| "读取本地文件状态失败".to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_local_files(&entry.path(), &rel, out)?;
        } else if meta.is_file() && !name.ends_with(PART_SUFFIX) {
            out.push((rel, meta));
        }
    }
    Ok(())
}

fn scan_local_core(
    db: &DiskSyncDb,
    task_id: &str,
    account_id: &str,
) -> Result<LocalScanReport, String> {
    let task = db.get_task(task_id, account_id)?;
    let root = PathBuf::from(&task.local_path);
    let entries = db.list_entries(&task.id)?;
    let file_entries: HashMap<String, SyncEntry> = entries
        .into_iter()
        .filter(|entry| entry.item_type == "F")
        .map(|entry| (entry.rel_path.clone(), entry))
        .collect();
    let mut files = Vec::new();
    if let Ok(meta) = std::fs::symlink_metadata(&root) {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            walk_local_files(&root, "", &mut files)?;
        }
    }
    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (rel, meta) in &files {
        seen.insert(rel.clone());
        match file_entries.get(rel) {
            Some(entry) if local_matches_meta(meta, entry) => {}
            Some(entry) => modified.push(LocalChange {
                rel_path: rel.clone(),
                remote_id: Some(entry.remote_id.clone()),
                reason: "本地文件大小或修改时间与上次同步记录不一致".into(),
            }),
            None => added.push(rel.clone()),
        }
    }
    let mut missing: Vec<String> = file_entries
        .iter()
        .filter(|(rel, _)| !seen.contains(*rel))
        .map(|(rel, _)| rel.clone())
        .collect();
    added.sort();
    missing.sort();
    modified.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(LocalScanReport {
        task_id: task.id,
        scanned_files: files.len(),
        added,
        modified,
        missing,
    })
}

#[tauri::command]
pub fn disk_sync_scan_local(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
) -> Result<LocalScanReport, String> {
    scan_local_core(db.inner(), &task_id, &account_id)
}

// ---------------------------------------------------------------------------
// 文件写盘通道（原始字节 IPC）
// ---------------------------------------------------------------------------

struct SyncTransfer {
    file: tokio::sync::Mutex<tokio::fs::File>,
    task_id: String,
    account_id: String,
    remote_id: String,
    root: PathBuf,
    rel_path: String,
    destination: PathBuf,
    temp: PathBuf,
    expected_size: Option<u64>,
    updated_at: Option<i64>,
    written: AtomicU64,
}

#[derive(Default)]
pub struct SyncTransfers {
    active: Mutex<HashMap<String, Arc<SyncTransfer>>>,
}

async fn begin_transfer(
    db: &DiskSyncDb,
    transfers: &SyncTransfers,
    task_id: &str,
    account_id: &str,
    remote_id: &str,
    rel_path: &str,
    expected_size: Option<u64>,
    updated_at: Option<i64>,
) -> Result<String, String> {
    let task = db.get_task(task_id, account_id)?;
    if remote_id.trim().is_empty() || remote_id.len() > 200 || remote_id.chars().any(|c| c.is_control()) {
        return Err("远端文件标识无效".into());
    }
    let root = PathBuf::from(&task.local_path);
    ensure_root_dir(&root)?;
    let segments = validate_rel_path(rel_path)?;
    ensure_parent_inside(&root, rel_path)?;
    let destination = resolve_inside(&root, rel_path)?;

    let entry = db.get_entry(&task.id, remote_id)?;
    match std::fs::symlink_metadata(&destination) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("目标路径是符号链接，已拒绝写入".into());
            }
            if meta.is_dir() {
                return Err("目标路径是目录，无法写入文件".into());
            }
            if !meta.is_file() {
                return Err("目标路径不是普通文件".into());
            }
            let modified = match &entry {
                Some(item) if item.item_type == "F" => !local_matches_meta(&meta, item),
                _ => true,
            };
            if modified {
                if task.conflict_policy == "skip" {
                    return Err("本地文件已修改，已按策略跳过覆盖".into());
                }
                if task.conflict_policy == "local_overwrite_cloud" {
                    return Err("本地文件已修改，本地优先策略不覆盖本地文件".into());
                }
                backup_local_file(&root, &task.id, rel_path, &destination)?;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("读取本地目标文件状态失败".into()),
    }

    let transfer_id = gen_id("t");
    let filename = &segments[segments.len() - 1];
    let temp = destination
        .parent()
        .ok_or_else(|| "目标路径无效".to_string())?
        .join(format!(".{transfer_id}.{filename}{PART_SUFFIX}"));
    let file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .await
        .map_err(|_| "无法创建同步临时文件".to_string())?;

    let job = Arc::new(SyncTransfer {
        file: tokio::sync::Mutex::new(file),
        task_id: task.id.clone(),
        account_id: account_id.to_string(),
        remote_id: remote_id.to_string(),
        root: root.clone(),
        rel_path: rel_path.to_string(),
        destination,
        temp,
        expected_size,
        updated_at,
        written: AtomicU64::new(0),
    });
    let mut active = transfers
        .active
        .lock()
        .map_err(|_| "同步传输状态不可用".to_string())?;
    if active.contains_key(&transfer_id) {
        return Err("同步传输标识冲突，请重试".into());
    }
    active.insert(transfer_id.clone(), job);
    Ok(transfer_id)
}

#[tauri::command]
pub async fn disk_sync_file_begin(
    db: State<'_, DiskSyncDb>,
    transfers: State<'_, SyncTransfers>,
    task_id: String,
    account_id: String,
    remote_id: String,
    rel_path: String,
    expected_size: Option<u64>,
    updated_at: Option<i64>,
) -> Result<String, String> {
    begin_transfer(
        db.inner(),
        transfers.inner(),
        &task_id,
        &account_id,
        &remote_id,
        &rel_path,
        expected_size,
        updated_at,
    )
    .await
}

async fn write_chunk(
    transfers: &SyncTransfers,
    id: &str,
    offset: u64,
    bytes: &[u8],
) -> Result<u64, String> {
    if bytes.len() > MAX_CHUNK {
        return Err("同步分片过大（单块上限 1 MiB）".into());
    }
    let job = transfers
        .active
        .lock()
        .map_err(|_| "同步传输状态不可用".to_string())?
        .get(id)
        .cloned()
        .ok_or_else(|| "同步传输已取消或不存在".to_string())?;
    let mut file = job.file.lock().await;
    let written = job.written.load(Ordering::Relaxed);
    if offset != written {
        return Err("同步分片顺序不一致".into());
    }
    if job
        .expected_size
        .is_some_and(|total| written + bytes.len() as u64 > total)
    {
        return Err("同步正文超过声明大小".into());
    }
    use tokio::io::AsyncWriteExt;
    file.write_all(bytes)
        .await
        .map_err(|_| "写入同步文件失败".to_string())?;
    let next = written + bytes.len() as u64;
    job.written.store(next, Ordering::Relaxed);
    Ok(next)
}

#[tauri::command]
pub async fn disk_sync_file_chunk(
    transfers: State<'_, SyncTransfers>,
    request: Request<'_>,
) -> Result<u64, String> {
    let id = request
        .headers()
        .get("x-sync-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .ok_or_else(|| "缺少同步传输标识".to_string())?;
    let offset = request
        .headers()
        .get("x-sync-offset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| "缺少同步分片偏移".to_string())?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("同步分片必须使用原始字节通道".into());
    };
    write_chunk(transfers.inner(), &id, offset, bytes).await
}

async fn commit_transfer(
    db: &DiskSyncDb,
    transfers: &SyncTransfers,
    id: &str,
    expected_size: Option<u64>,
) -> Result<(), String> {
    let job = transfers
        .active
        .lock()
        .map_err(|_| "同步传输状态不可用".to_string())?
        .get(id)
        .cloned()
        .ok_or_else(|| "同步传输已取消或不存在".to_string())?;
    let expected = match (job.expected_size, expected_size) {
        (Some(left), Some(right)) if left != right => {
            return Err("下载文件大小与声明不一致".into());
        }
        (stored, passed) => passed.or(stored),
    };
    let written = job.written.load(Ordering::Relaxed);
    if let Some(expected) = expected {
        if written != expected {
            return Err("下载文件大小与声明不一致".into());
        }
    }
    // 任务可能在传输期间被改名/移除：必须确认任务仍属于发起账号且根目录未变，
    // 否则会写到旧的本地路径（甚至重新创建已被移走的目录）。
    let current_task = db.get_task(&job.task_id, &job.account_id)?;
    if PathBuf::from(&current_task.local_path) != job.root {
        return Err("同步任务目录已变更，已取消写入".into());
    }
    {
        let mut file = job.file.lock().await;
        use tokio::io::AsyncWriteExt;
        file.flush()
            .await
            .map_err(|_| "保存同步文件失败".to_string())?;
        file.sync_all()
            .await
            .map_err(|_| "保存同步文件失败".to_string())?;
    }
    // 目标可能在传输期间被替换成符号链接，落盘前再次校验父目录与目标。
    let resolved = ensure_parent_inside(&job.root, &job.rel_path)?;
    if resolved != job.destination {
        return Err("同步目标路径已变化，已拒绝写入".into());
    }
    if let Ok(meta) = std::fs::symlink_metadata(&job.destination) {
        if meta.file_type().is_symlink() {
            return Err("目标路径是符号链接，已拒绝写入".into());
        }
    }
    atomic_replace(&job.temp, &job.destination)?;
    transfers
        .active
        .lock()
        .map_err(|_| "同步传输状态不可用".to_string())?
        .remove(id);
    let _ = std::fs::remove_file(&job.temp);

    let meta = std::fs::metadata(&job.destination).map_err(|_| "读取同步文件状态失败".to_string())?;
    let local_mtime = mtime_millis(&meta);
    let local_size = meta.len() as i64;
    let remote_size = expected.map(|value| value as i64).or(Some(local_size));
    db.upsert_file_entry(
        &job.task_id,
        &job.remote_id,
        &job.rel_path,
        remote_size,
        job.updated_at,
        job.updated_at,
        local_mtime,
        Some(local_size),
        "synced",
        None,
    )?;
    let _ = &job.account_id;
    Ok(())
}

#[tauri::command]
pub async fn disk_sync_file_commit(
    db: State<'_, DiskSyncDb>,
    transfers: State<'_, SyncTransfers>,
    transfer_id: String,
    expected_size: Option<u64>,
) -> Result<(), String> {
    commit_transfer(db.inner(), transfers.inner(), &transfer_id, expected_size).await
}

async fn cancel_transfer(transfers: &SyncTransfers, id: &str) -> Result<(), String> {
    let job = transfers
        .active
        .lock()
        .map_err(|_| "同步传输状态不可用".to_string())?
        .remove(id);
    if let Some(job) = job {
        let temp = job.temp.clone();
        {
            let _guard = job.file.lock().await;
        }
        drop(job);
        let _ = tokio::fs::remove_file(&temp).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn disk_sync_file_cancel(
    transfers: State<'_, SyncTransfers>,
    transfer_id: String,
) -> Result<(), String> {
    cancel_transfer(transfers.inner(), &transfer_id).await
}

// ---------------------------------------------------------------------------
// 状态与清理
// ---------------------------------------------------------------------------

fn set_status_core(
    db: &DiskSyncDb,
    task_id: &str,
    account_id: &str,
    status: &str,
    last_error: Option<&str>,
) -> Result<(), String> {
    if !VALID_STATUSES.contains(&status) {
        return Err("同步状态无效".into());
    }
    let task = db.get_task(task_id, account_id)?;
    let finished = status == "idle" || status == "error";
    db.update_task_status(
        &task.id,
        account_id,
        status,
        last_error,
        finished.then(now_millis),
    )
}

#[tauri::command]
pub fn disk_sync_set_status(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
    status: String,
    last_error: Option<String>,
) -> Result<(), String> {
    set_status_core(db.inner(), &task_id, &account_id, &status, last_error.as_deref())
}

#[tauri::command]
pub fn disk_sync_mark_abandoned(
    db: State<'_, DiskSyncDb>,
    task_id: String,
    account_id: String,
) -> Result<(), String> {
    let task = db.get_task(&task_id, &account_id)?;
    db.update_task_status(
        &task.id,
        &account_id,
        "abandoned",
        Some("远端目录不存在或无权访问"),
        None,
    )
}

fn cleanup_stale_dir(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            cleanup_stale_dir(&path);
            continue;
        }
        if file_type.is_file() {
            let name = entry.file_name();
            if name.to_string_lossy().ends_with(PART_SUFFIX) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// 启动时清理上次异常退出遗留的 `.yx-sync-part` 临时文件（不跟随符号链接）。
pub fn cleanup_stale(db: &DiskSyncDb) {
    let Ok(tasks) = db.list_all_tasks() else {
        return;
    };
    for task in tasks {
        let root = PathBuf::from(&task.local_path);
        match std::fs::symlink_metadata(&root) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
                cleanup_stale_dir(&root);
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// 单元测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let counter = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "yx-disk-sync-{}-{}-{}",
                label,
                std::process::id(),
                counter
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn make_task(
        db: &DiskSyncDb,
        account: &str,
        base: &Path,
        dir_id: &str,
        dir_name: &str,
    ) -> SyncTask {
        create_task_core(db, account, "private", dir_id, dir_name, "个人盘/目录", base).unwrap()
    }

    fn remote_item(
        id: &str,
        parent: Option<&str>,
        name: &str,
        kind: &str,
        size: Option<i64>,
        updated: Option<i64>,
    ) -> SyncRemoteItem {
        SyncRemoteItem {
            id: id.into(),
            parent_id: parent.map(str::to_string),
            name: name.into(),
            item_type: kind.into(),
            size,
            updated_at: updated,
            permissions: None,
        }
    }

    fn file_item(id: &str, parent: Option<&str>, name: &str, size: i64, updated: i64) -> SyncRemoteItem {
        remote_item(id, parent, name, "F", Some(size), Some(updated))
    }

    fn dir_item(id: &str, parent: Option<&str>, name: &str) -> SyncRemoteItem {
        remote_item(id, parent, name, "D", None, None)
    }

    async fn download(
        db: &DiskSyncDb,
        transfers: &SyncTransfers,
        task: &SyncTask,
        remote_id: &str,
        rel_path: &str,
        content: &[u8],
        updated_at: Option<i64>,
    ) {
        let id = begin_transfer(
            db,
            transfers,
            &task.id,
            &task.account_id,
            remote_id,
            rel_path,
            Some(content.len() as u64),
            updated_at,
        )
        .await
        .unwrap();
        let next = write_chunk(transfers, &id, 0, content).await.unwrap();
        assert_eq!(next, content.len() as u64);
        commit_transfer(db, transfers, &id, Some(content.len() as u64))
            .await
            .unwrap();
    }

    fn find_part_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                find_part_files(&path, out);
            } else if entry.file_name().to_string_lossy().ends_with(PART_SUFFIX) {
                out.push(path);
            }
        }
    }

    fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                collect_files(&path, out);
            } else if meta.is_file() {
                out.push(path);
            }
        }
    }

    #[test]
    fn path_safety_and_name_cleaning() {
        assert_eq!(safe_name("../../a.txt"), "a.txt");
        assert_eq!(safe_name("..\\..\\b.txt"), "b.txt");
        assert_eq!(safe_name("a:b*c?.txt"), "abc.txt");
        assert_eq!(safe_name("..."), "文件");
        assert_eq!(safe_name(" 名称 "), "名称");

        assert!(validate_rel_path("../escape").is_err());
        assert!(validate_rel_path("/abs/path").is_err());
        assert!(validate_rel_path("a/../../b").is_err());
        assert!(validate_rel_path("a\\b").is_err());
        assert!(validate_rel_path("a//b").is_err());
        assert!(validate_rel_path("").is_err());
        assert!(validate_rel_path("C:/Windows").is_err());
        assert!(validate_rel_path("a/b.txt").is_ok());

        let temp = TempDir::new("path");
        let root = temp.path().join("root");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"secret").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            assert!(resolve_inside(&root, "link/secret.txt").is_err());
            assert!(ensure_dir_inside(&root, "link/sub").is_err());
            assert!(matches!(
                local_file_state(&root, "link/secret.txt", None),
                LocalFileState::Blocked(_)
            ));
            std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("file-link")).unwrap();
            assert!(resolve_inside(&root, "file-link").is_err());
        }
        assert!(ensure_dir_inside(&root, "a/b").is_ok());
        assert!(root.join("a/b").is_dir());
        std::fs::write(root.join("a/b/note.txt"), b"ok").unwrap();
        assert!(validate_rel_path("a/b/note.txt").is_ok());
        assert!(resolve_inside(&root, "a/b/note.txt").unwrap().is_file());
    }

    #[test]
    fn add_task_dedupes_and_prevents_path_conflicts() {
        let temp = TempDir::new("add");
        let db = DiskSyncDb::open_memory().unwrap();
        let task = make_task(&db, "u1", temp.path(), "dir-1", "文档");
        let expected = temp.path().join("同步盘").join("文档");
        assert_eq!(PathBuf::from(&task.local_path), expected);
        assert!(expected.is_dir());

        assert!(create_task_core(&db, "u1", "private", "dir-1", "文档", "x", temp.path()).is_err());
        assert!(create_task_core(&db, "u1", "private", "dir-2", "文档", "x", temp.path()).is_err());

        // 不同账号同 dir_id 允许，但同本地路径仍冲突。
        let other = make_task(&db, "u2", temp.path(), "dir-1", "另一个");
        assert_eq!(other.account_id, "u2");
        assert!(create_task_core(&db, "u2", "private", "dir-2", "文档", "x", temp.path()).is_err());

        // base_dir 已以「同步盘」结尾时不再重复嵌套；连续的「同步盘」折叠。
        let nested = create_task_core(
            &db,
            "u1",
            "private",
            "dir-3",
            "二号",
            "x",
            &temp.path().join("同步盘").join("同步盘"),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(&nested.local_path),
            temp.path().join("同步盘").join("二号")
        );

        let tasks = db.list_tasks("u1").unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(db.list_tasks("u2").unwrap().len(), 1);
        assert_eq!(db.list_tasks("u3").unwrap().len(), 0);
    }

    #[tokio::test]
    async fn plan_handles_add_change_rename_unchanged_and_delete() {
        let temp = TempDir::new("plan");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
        let root = PathBuf::from(&task.local_path);

        let items = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1", Some("d1"), "a.txt", 5, 100),
            file_item("f2", Some("root-dir"), "b.txt", 5, 100),
        ];
        let plan = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        assert!(plan.actions.iter().any(|a| matches!(a, SyncAction::CreateDir { rel_path, .. } if rel_path == "资料")));
        assert_eq!(plan.download_count, 2);
        assert!(plan.actions.iter().any(|a| matches!(a, SyncAction::DownloadFile { remote_id, rel_path, .. } if remote_id == "f1" && rel_path == "资料/a.txt")));
        assert!(plan.actions.iter().any(|a| matches!(a, SyncAction::DownloadFile { remote_id, rel_path, .. } if remote_id == "f2" && rel_path == "b.txt")));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        download(&db, &transfers, &task, "f1", "资料/a.txt", b"hello", Some(100)).await;
        download(&db, &transfers, &task, "f2", "b.txt", b"world", Some(100)).await;
        assert_eq!(std::fs::read(root.join("资料/a.txt")).unwrap(), b"hello");

        // 未变化不产生任何动作。
        let plan2 = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        assert!(plan2.actions.is_empty(), "{:?}", plan2.actions);
        assert_eq!(plan2.download_count, 0);
        assert_eq!(plan2.unchanged_count, 2);

        // 远端修改 f1：只下载 f1。
        let mut changed = items.clone();
        changed[1] = file_item("f1", Some("d1"), "a.txt", 6, 200);
        let plan3 = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert_eq!(plan3.download_count, 1);
        assert_eq!(plan3.unchanged_count, 1);
        assert!(plan3.actions.iter().any(|a| matches!(a, SyncAction::DownloadFile { remote_id, .. } if remote_id == "f1")));
        assert!(!plan3.actions.iter().any(|a| matches!(a, SyncAction::DownloadFile { remote_id, .. } if remote_id == "f2")));
        download(&db, &transfers, &task, "f1", "资料/a.txt", b"hello2", Some(200)).await;

        // 远端改名 f2（remote_id 不变）：只改本地路径，不重下。
        let mut renamed = changed.clone();
        renamed[2] = file_item("f2", Some("root-dir"), "b-renamed.txt", 5, 100);
        let plan4 = prepare_plan_core(&db, &task.id, "u1", renamed.clone()).unwrap();
        assert_eq!(plan4.download_count, 0);
        assert!(plan4.actions.iter().any(|a| matches!(a, SyncAction::RenameLocal { from_rel, to_rel, .. } if from_rel == "b.txt" && to_rel == "b-renamed.txt")));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan4.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        assert!(!root.join("b.txt").exists());
        assert_eq!(std::fs::read(root.join("b-renamed.txt")).unwrap(), b"world");

        // 远端目录改名：整目录移动，子条目路径跟随，不重下子文件。
        let mut dir_renamed = renamed.clone();
        dir_renamed[0] = dir_item("d1", Some("root-dir"), "资料-新");
        let plan5 = prepare_plan_core(&db, &task.id, "u1", dir_renamed.clone()).unwrap();
        assert_eq!(plan5.download_count, 0);
        let dir_rename_actions: Vec<_> = plan5
            .actions
            .iter()
            .filter(|a| matches!(a, SyncAction::RenameLocal { .. }))
            .collect();
        assert_eq!(dir_rename_actions.len(), 1, "{:?}", plan5.actions);
        assert!(matches!(dir_rename_actions[0], SyncAction::RenameLocal { from_rel, to_rel, .. } if from_rel == "资料" && to_rel == "资料-新"));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan5.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        assert!(root.join("资料-新/a.txt").is_file());
        let entry_f1 = db.get_entry(&task.id, "f1").unwrap().unwrap();
        assert_eq!(entry_f1.rel_path, "资料-新/a.txt");

        // 远端删除 f2。
        let mut deleted = dir_renamed.clone();
        deleted.retain(|item| item.id != "f2");
        let plan6 = prepare_plan_core(&db, &task.id, "u1", deleted.clone()).unwrap();
        assert!(plan6.actions.iter().any(|a| matches!(a, SyncAction::DeleteLocal { rel_path, .. } if rel_path == "b-renamed.txt")));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan6.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        assert!(!root.join("b-renamed.txt").exists());
        assert!(db.get_entry(&task.id, "f2").unwrap().is_none());

        // 远端删除整个目录。
        let plan7 = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert!(plan7.actions.iter().any(|a| matches!(a, SyncAction::DeleteLocal { rel_path, .. } if rel_path == "资料-新/a.txt")));
        assert!(plan7.actions.iter().any(|a| matches!(a, SyncAction::RemoveLocalDir { rel_path, .. } if rel_path == "资料-新")));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan7.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        assert!(!root.join("资料-新").exists());
        assert!(db.list_entries(&task.id).unwrap().is_empty());
    }

    #[tokio::test]
    async fn local_modified_conflict_backup_and_skip() {
        let temp = TempDir::new("conflict");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
        let root = PathBuf::from(&task.local_path);
        let initial = vec![file_item("a", Some("root-dir"), "a.txt", 2, 1)];
        let plan = prepare_plan_core(&db, &task.id, "u1", initial).unwrap();
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty());
        download(&db, &transfers, &task, "a", "a.txt", b"v1", Some(1)).await;

        // 本地修改 + 远端变化：默认备份后覆盖。
        std::fs::write(root.join("a.txt"), b"local-change").unwrap();
        let changed = vec![file_item("a", Some("root-dir"), "a.txt", 9, 2)];
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert_eq!(plan.download_count, 1);
        assert!(plan.actions.iter().any(|a| matches!(a, SyncAction::DownloadFile { remote_id, backup_existing, .. } if remote_id == "a" && *backup_existing)));
        assert!(plan.conflicts.iter().any(|c| c.policy == "backup_and_overwrite"));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty());
        download(&db, &transfers, &task, "a", "a.txt", b"v2-remote", Some(2)).await;
        assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"v2-remote");
        let mut backups = Vec::new();
        collect_files(&root.join(CONFLICT_DIR), &mut backups);
        assert!(backups
            .iter()
            .any(|path| std::fs::read(path).unwrap() == b"local-change"));

        // 切换为跳过策略：计划不产生下载动作，file_begin 也拒绝覆盖。
        update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some("skip".into()),
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        std::fs::write(root.join("a.txt"), b"local-again").unwrap();
        let changed2 = vec![file_item("a", Some("root-dir"), "a.txt", 9, 3)];
        let plan = prepare_plan_core(&db, &task.id, "u1", changed2).unwrap();
        assert_eq!(plan.download_count, 0);
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip"));
        let begin = begin_transfer(&db, &transfers, &task.id, "u1", "a", "a.txt", Some(9), Some(3)).await;
        assert!(begin.is_err());
        assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"local-again");

        // 远端未变化时，本地修改不触发下载。
        let unchanged = vec![file_item("a", Some("root-dir"), "a.txt", 9, 2)];
        let plan = prepare_plan_core(&db, &task.id, "u1", unchanged).unwrap();
        assert!(plan.actions.is_empty());
        assert_eq!(plan.download_count, 0);

        // 远端删除已修改文件：backup 策略先备份再删除。
        update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some("backup_and_overwrite".into()),
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert!(plan.conflicts.iter().any(|c| c.reason.contains("备份后删除")));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty());
        assert!(!root.join("a.txt").exists());
        let mut backups = Vec::new();
        collect_files(&root.join(CONFLICT_DIR), &mut backups);
        assert!(backups
            .iter()
            .any(|path| std::fs::read(path).unwrap() == b"local-again"));

        // 远端删除已修改文件：skip 策略保留本地文件，仅移除条目。
        let items_b = vec![file_item("b", Some("root-dir"), "b.txt", 2, 10)];
        let plan = prepare_plan_core(&db, &task.id, "u1", items_b).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "b", "b.txt", b"b1", Some(10)).await;
        std::fs::write(root.join("b.txt"), b"b-local").unwrap();
        update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some("skip".into()),
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip" && c.reason.contains("跳过远端删除")));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty());
        assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"b-local");
        assert!(db.get_entry(&task.id, "b").unwrap().is_none());
    }

    #[tokio::test]
    async fn chunk_validation_commit_atomic_and_cancel_keep_old_file() {
        let temp = TempDir::new("chunks");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
        let root = PathBuf::from(&task.local_path);

        let id = begin_transfer(&db, &transfers, &task.id, "u1", "big", "big.bin", Some(6), Some(5))
            .await
            .unwrap();
        assert!(write_chunk(&transfers, &id, 1, b"wrong").await.is_err());
        assert!(write_chunk(&transfers, &id, 0, &vec![0u8; MAX_CHUNK + 1]).await.is_err());
        assert_eq!(write_chunk(&transfers, &id, 0, b"abc").await.unwrap(), 3);
        assert!(write_chunk(&transfers, &id, 3, b"defg").await.is_err());
        assert!(commit_transfer(&db, &transfers, &id, Some(6)).await.is_err());
        assert!(!root.join("big.bin").exists());
        assert_eq!(write_chunk(&transfers, &id, 3, b"def").await.unwrap(), 6);
        commit_transfer(&db, &transfers, &id, Some(6)).await.unwrap();
        assert_eq!(std::fs::read(root.join("big.bin")).unwrap(), b"abcdef");
        let mut parts = Vec::new();
        find_part_files(&root, &mut parts);
        assert!(parts.is_empty(), "{parts:?}");
        let entry = db.get_entry(&task.id, "big").unwrap().unwrap();
        assert_eq!(entry.state, "synced");
        assert_eq!(entry.rel_path, "big.bin");
        assert_eq!(entry.size, Some(6));
        assert_eq!(entry.remote_updated_at, Some(5));
        assert_eq!(entry.synced_updated_at, Some(5));
        assert_eq!(entry.local_size, Some(6));
        assert!(entry.local_mtime.is_some());

        // cancel 清理临时文件，不破坏已有目标。
        let id = begin_transfer(&db, &transfers, &task.id, "u1", "big", "big.bin", Some(3), Some(6))
            .await
            .unwrap();
        write_chunk(&transfers, &id, 0, b"X").await.unwrap();
        cancel_transfer(&transfers, &id).await.unwrap();
        assert!(write_chunk(&transfers, &id, 1, b"Y").await.is_err());
        assert_eq!(std::fs::read(root.join("big.bin")).unwrap(), b"abcdef");
        let mut parts = Vec::new();
        find_part_files(&root, &mut parts);
        assert!(parts.is_empty());

        // commit 失败不破坏旧文件；临时文件保留到 cancel。
        let id = begin_transfer(&db, &transfers, &task.id, "u1", "big", "big.bin", Some(5), Some(7))
            .await
            .unwrap();
        write_chunk(&transfers, &id, 0, b"xy").await.unwrap();
        assert!(commit_transfer(&db, &transfers, &id, Some(5)).await.is_err());
        assert_eq!(std::fs::read(root.join("big.bin")).unwrap(), b"abcdef");
        let mut parts = Vec::new();
        find_part_files(&root, &mut parts);
        assert_eq!(parts.len(), 1);
        cancel_transfer(&transfers, &id).await.unwrap();
        let mut parts = Vec::new();
        find_part_files(&root, &mut parts);
        assert!(parts.is_empty());
        assert_eq!(std::fs::read(root.join("big.bin")).unwrap(), b"abcdef");

        // 跨卷兜底复制替换。
        let source = temp.path().join("copy-src.tmp");
        let dest = temp.path().join("copy-dest.txt");
        std::fs::write(&source, b"new-content").unwrap();
        std::fs::write(&dest, b"old-content").unwrap();
        replace_by_copy(&source, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new-content");
        assert!(!source.exists());
        let mut parts = Vec::new();
        find_part_files(temp.path(), &mut parts);
        assert!(parts.is_empty());
    }

    #[tokio::test]
    async fn restart_persistence_and_stale_cleanup() {
        let temp = TempDir::new("restart");
        let db_path = temp.path().join("db").join("disk_sync.db");
        let transfers = SyncTransfers::default();
        let task = {
            let db = DiskSyncDb::open_at(&db_path).unwrap();
            let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
            let root = PathBuf::from(&task.local_path);
            let plan = prepare_plan_core(
                &db,
                &task.id,
                "u1",
                vec![file_item("a", Some("root-dir"), "a.txt", 2, 10)],
            )
            .unwrap();
            apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
            download(&db, &transfers, &task, "a", "a.txt", b"hi", Some(10)).await;
            // 账号隔离：别的账号查不到任务/条目，也不能操作。
            assert!(db.list_tasks("u2").unwrap().is_empty());
            assert!(db.get_task(&task.id, "u2").is_err());
            assert!(prepare_plan_core(&db, &task.id, "u2", vec![]).is_err());
            assert!(std::fs::write(root.join(format!(".stale.1.a.txt{PART_SUFFIX}")), b"x").is_ok());
            task
        };

        let reopened = DiskSyncDb::open_at(&db_path).unwrap();
        let tasks = reopened.list_tasks("u1").unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, task.id);
        assert_eq!(tasks[0].local_path, task.local_path);
        let entries = reopened.list_entries(&task.id).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].remote_id, "a");
        assert_eq!(entries[0].rel_path, "a.txt");
        assert_eq!(entries[0].state, "synced");

        let root = PathBuf::from(&task.local_path);
        std::fs::write(root.join("keep.txt"), b"keep").unwrap();
        let stale = root.join(format!(".stale.1.a.txt{PART_SUFFIX}"));
        assert!(stale.exists());
        cleanup_stale(&reopened);
        assert!(!stale.exists());
        assert!(root.join("keep.txt").is_file());
        assert!(root.join("a.txt").is_file());
        #[cfg(unix)]
        {
            let outside = temp.path().join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            let outside_part = outside.join(format!("outside{PART_SUFFIX}"));
            std::fs::write(&outside_part, b"x").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("link-dir")).unwrap();
            cleanup_stale(&reopened);
            assert!(outside_part.exists());
        }
    }

    #[tokio::test]
    async fn scan_local_and_task_controls() {
        let temp = TempDir::new("scan");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
        let root = PathBuf::from(&task.local_path);
        let items = vec![
            file_item("a", Some("root-dir"), "a.txt", 1, 10),
            file_item("m", Some("root-dir"), "missing.txt", 1, 10),
        ];
        let plan = prepare_plan_core(&db, &task.id, "u1", items).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "a", "a.txt", b"a", Some(10)).await;
        download(&db, &transfers, &task, "m", "missing.txt", b"m", Some(10)).await;

        std::fs::write(root.join("a.txt"), b"changed-longer").unwrap();
        std::fs::write(root.join("extra.txt"), b"extra").unwrap();
        std::fs::remove_file(root.join("missing.txt")).unwrap();
        let report = scan_local_core(&db, &task.id, "u1").unwrap();
        assert_eq!(report.scanned_files, 2);
        assert!(report.added.contains(&"extra.txt".to_string()));
        assert!(report.missing.contains(&"missing.txt".to_string()));
        assert!(report.modified.iter().any(|item| item.rel_path == "a.txt"));

        // update_task: 暂停/继续、冲突策略校验、重命名本地目录。
        let updated = update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: Some(true),
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        assert_eq!(updated.status, "paused");
        assert!(update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some("bad".into()),
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .is_err());
        assert!(update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: Some("../escape".into()),
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .is_err());
        let renamed = update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: Some(false),
                conflict_policy: Some("skip".into()),
                mode: None,
                local_name: Some("新名字".into()),
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        assert_eq!(renamed.status, "idle");
        assert_eq!(renamed.conflict_policy, "skip");
        let new_root = PathBuf::from(&renamed.local_path);
        assert_eq!(new_root.file_name().unwrap().to_string_lossy(), "新名字");
        assert!(new_root.is_dir());
        assert!(!root.exists());

        set_status_core(&db, &task.id, "u1", "syncing", Some("临时错误")).unwrap();
        let syncing = db.get_task(&task.id, "u1").unwrap();
        assert_eq!(syncing.status, "syncing");
        assert_eq!(syncing.last_error.as_deref(), Some("临时错误"));
        set_status_core(&db, &task.id, "u1", "idle", None).unwrap();
        let finished = db.get_task(&task.id, "u1").unwrap();
        assert_eq!(finished.status, "idle");
        assert!(finished.last_error.is_none());
        assert!(finished.last_sync_at.is_some());
        assert!(set_status_core(&db, &task.id, "u1", "weird", None).is_err());

        db.update_task_status(&task.id, "u1", "abandoned", Some("远端目录不存在或无权访问"), None)
            .unwrap();
        assert_eq!(db.get_task(&task.id, "u1").unwrap().status, "abandoned");

        // 移除任务并删除本地目录。
        remove_task_core(&db, Some(&transfers), &task.id, "u1", true).unwrap();
        assert!(!new_root.exists());
        assert!(db.list_tasks("u1").unwrap().is_empty());
        assert!(db.list_entries(&task.id).unwrap().is_empty());
    }

    #[tokio::test]
    async fn permission_limited_entries_keep_local_files_without_actions() {
        let temp = TempDir::new("perm");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
        let root = PathBuf::from(&task.local_path);

        let initial = vec![
            dir_item("d1", Some("root-dir"), "受限目录"),
            file_item("f1", Some("d1"), "a.txt", 5, 100),
            file_item("f2", Some("root-dir"), "b.txt", 5, 100),
        ];
        let plan = prepare_plan_core(&db, &task.id, "u1", initial).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "受限目录/a.txt", b"hello", Some(100)).await;
        download(&db, &transfers, &task, "f2", "b.txt", b"world", Some(100)).await;
        assert_eq!(std::fs::read(root.join("受限目录/a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"world");

        // 目录无读取权限时前端不递归子目录，条目本身仍带 permissions 返回；
        // 文件无下载权限时同样保留条目。Rust 必须保留本地已有文件且不产生删除/下载动作。
        let mut denied_dir = dir_item("d1", Some("root-dir"), "受限目录");
        denied_dir.permissions = Some(serde_json::json!({ "readable": false }));
        let mut denied_file = file_item("f2", Some("root-dir"), "b.txt", 5, 100);
        denied_file.permissions = Some(serde_json::json!({ "downloadable": false }));
        let plan = prepare_plan_core(&db, &task.id, "u1", vec![denied_dir.clone(), denied_file.clone()])
            .unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.download_count, 0);
        assert_eq!(std::fs::read(root.join("受限目录/a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"world");
        assert!(db.get_entry(&task.id, "d1").unwrap().is_some());
        assert!(db.get_entry(&task.id, "f1").unwrap().is_some());
        assert!(db.get_entry(&task.id, "f2").unwrap().is_some());

        // 即使调用方仍把受限目录的子条目/已变化文件传进来，也不下载、不删除本地文件。
        let mut child = file_item("f1", Some("d1"), "a.txt", 8, 200);
        child.permissions = Some(serde_json::json!({ "downloadable": true }));
        let mut changed_denied_file = file_item("f2", Some("root-dir"), "b.txt", 9, 200);
        changed_denied_file.permissions = Some(serde_json::json!({ "downloadable": false }));
        let plan = prepare_plan_core(
            &db,
            &task.id,
            "u1",
            vec![denied_dir, child, changed_denied_file],
        )
        .unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.download_count, 0);
        assert_eq!(std::fs::read(root.join("受限目录/a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(root.join("b.txt")).unwrap(), b"world");
        assert!(db.get_entry(&task.id, "f1").unwrap().is_some());
        assert!(db.get_entry(&task.id, "f2").unwrap().is_some());
    }

    #[tokio::test]
    async fn zero_byte_file_commit_and_task_path_change_guard() {
        let temp = TempDir::new("zero");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task(&db, "u1", temp.path(), "root-dir", "项目");
        let root = PathBuf::from(&task.local_path);

        // 0 字节文件：不写任何分片也能 commit 成功，并记录 size=0。
        let id = begin_transfer(&db, &transfers, &task.id, "u1", "empty", "空文件.txt", Some(0), Some(9))
            .await
            .unwrap();
        commit_transfer(&db, &transfers, &id, Some(0)).await.unwrap();
        let empty_path = root.join("空文件.txt");
        assert!(empty_path.is_file());
        assert_eq!(std::fs::metadata(&empty_path).unwrap().len(), 0);
        let entry = db.get_entry(&task.id, "empty").unwrap().unwrap();
        assert_eq!(entry.size, Some(0));
        assert_eq!(entry.local_size, Some(0));
        assert_eq!(entry.state, "synced");

        // 传输期间任务目录被改名：commit 拒绝写入旧路径，不留下旧目录/文件。
        let id = begin_transfer(&db, &transfers, &task.id, "u1", "late", "late.txt", Some(4), Some(10))
            .await
            .unwrap();
        write_chunk(&transfers, &id, 0, b"late").await.unwrap();
        update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: Some("改名后".into()),
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        assert!(commit_transfer(&db, &transfers, &id, Some(4)).await.is_err());
        assert!(!root.exists());
        assert!(!root.join("late.txt").exists());
        cancel_transfer(&transfers, &id).await.unwrap();
        assert!(db.get_entry(&task.id, "late").unwrap().is_none());
    }

    #[test]
    fn contract_json_roundtrip_matches_frontend() {
        // 前端 SyncRemoteItem 只发送 id/parentId/name/type/size/updatedAt/permissions。
        let item: SyncRemoteItem = serde_json::from_value(serde_json::json!({
            "id": "f1",
            "parentId": "root-dir",
            "name": "a.txt",
            "type": "F",
            "size": 5,
            "updatedAt": 100,
            "permissions": { "downloadable": false }
        }))
        .unwrap();
        assert_eq!(item.id, "f1");
        assert_eq!(item.parent_id.as_deref(), Some("root-dir"));
        assert_eq!(item.item_type, "F");
        assert_eq!(item.size, Some(5));
        assert_eq!(item.updated_at, Some(100));
        assert_eq!(
            item.permissions
                .as_ref()
                .and_then(|value| value.get("downloadable"))
                .and_then(|value| value.as_bool()),
            Some(false)
        );

        // SyncAction 序列化/反序列化往返一致（camelCase 字段，kind 为 snake_case）。
        let action = SyncAction::DownloadFile {
            remote_id: "f1".into(),
            rel_path: "目录/a.txt".into(),
            size: Some(5),
            updated_at: Some(100),
            backup_existing: true,
        };
        let json = serde_json::to_value(&action).unwrap();
        assert_eq!(json["kind"], "download_file");
        assert_eq!(json["remoteId"], "f1");
        assert_eq!(json["relPath"], "目录/a.txt");
        assert_eq!(json["updatedAt"], 100);
        assert_eq!(json["backupExisting"], true);
        let back: SyncAction = serde_json::from_value(json).unwrap();
        assert!(matches!(
            back,
            SyncAction::DownloadFile {
                ref remote_id,
                ref rel_path,
                size: Some(5),
                updated_at: Some(100),
                backup_existing: true
            } if remote_id == "f1" && rel_path == "目录/a.txt"
        ));

        let plan = SyncPlan {
            task_id: "ds-1".into(),
            actions: vec![action],
            conflicts: vec![SyncConflict {
                remote_id: "f1".into(),
                rel_path: "目录/a.txt".into(),
                reason: "本地文件已修改".into(),
                policy: "skip".into(),
            }],
            download_count: 1,
            upload_count: 0,
            remote_delete_count: 0,
            unchanged_count: 2,
            filtered_count: 1,
            filtered: vec![SyncFilteredItem {
                remote_id: "f2".into(),
                rel_path: "目录/big.bin".into(),
                reason: "文件大小超过上限 100 MB".into(),
            }],
        };
        let plan_json = serde_json::to_value(&plan).unwrap();
        assert_eq!(plan_json["taskId"], "ds-1");
        assert_eq!(plan_json["downloadCount"], 1);
        assert_eq!(plan_json["unchangedCount"], 2);
        assert_eq!(plan_json["filteredCount"], 1);
        assert_eq!(plan_json["filtered"][0]["remoteId"], "f2");
        assert_eq!(plan_json["filtered"][0]["relPath"], "目录/big.bin");
        assert_eq!(plan_json["conflicts"][0]["remoteId"], "f1");
        assert_eq!(plan_json["conflicts"][0]["relPath"], "目录/a.txt");

        // SyncTaskPatch：缺失字段保持原值；null 清空大小上限；数字设置上限。
        let absent: SyncTaskPatch = serde_json::from_value(serde_json::json!({
            "paused": true
        }))
        .unwrap();
        assert!(absent.max_file_size_mb.is_none());
        assert!(absent.ignore_patterns.is_none());
        let clear: SyncTaskPatch = serde_json::from_value(serde_json::json!({
            "maxFileSizeMb": null
        }))
        .unwrap();
        assert_eq!(clear.max_file_size_mb, Some(None));
        let set: SyncTaskPatch = serde_json::from_value(serde_json::json!({
            "ignorePatterns": ".tmp;*.bak",
            "maxFileSizeMb": 2.5
        }))
        .unwrap();
        assert_eq!(set.ignore_patterns.as_deref(), Some(".tmp;*.bak"));
        assert_eq!(set.max_file_size_mb, Some(Some(2.5)));
    }

    #[test]
    fn migrate_is_idempotent_and_sets_version() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 2);
    }

    #[test]
    fn migrate_v2_preserves_existing_tasks_and_adds_filter_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sync_tasks (
               id TEXT PRIMARY KEY,
               account_id TEXT NOT NULL,
               drive_kind TEXT NOT NULL,
               dir_id TEXT NOT NULL,
               dir_name TEXT NOT NULL,
               server_label TEXT NOT NULL,
               local_path TEXT NOT NULL,
               mode TEXT NOT NULL DEFAULT 'download_only',
               conflict_policy TEXT NOT NULL DEFAULT 'backup_and_overwrite',
               status TEXT NOT NULL DEFAULT 'idle',
               last_sync_at INTEGER,
               last_error TEXT,
               created_at INTEGER NOT NULL,
               UNIQUE(account_id, dir_id)
             );
             CREATE TABLE sync_entries (
               task_id TEXT NOT NULL,
               remote_id TEXT NOT NULL,
               parent_remote_id TEXT,
               rel_path TEXT NOT NULL,
               item_type TEXT NOT NULL,
               size INTEGER,
               remote_updated_at INTEGER,
               synced_updated_at INTEGER,
               local_mtime INTEGER,
               local_size INTEGER,
               local_hash TEXT,
               state TEXT NOT NULL DEFAULT 'synced',
               last_error TEXT,
               updated_at INTEGER NOT NULL,
               PRIMARY KEY (task_id, remote_id),
               UNIQUE (task_id, rel_path)
             );
             CREATE TABLE sync_runs (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               task_id TEXT NOT NULL,
               started_at INTEGER NOT NULL,
               finished_at INTEGER,
               total_files INTEGER DEFAULT 0,
               done_files INTEGER DEFAULT 0,
               failed_files INTEGER DEFAULT 0,
               error TEXT
             );
             INSERT INTO sync_tasks
               (id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                mode, conflict_policy, status, last_sync_at, last_error, created_at)
             VALUES
               ('old-task', 'u1', 'private', 'dir-1', '旧任务', '个人盘/旧任务',
                '/tmp/old-task', 'download_only', 'backup_and_overwrite', 'idle', NULL, NULL, 123);
             PRAGMA user_version = 1;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 2);
        let (id, ignore_patterns, max_size): (String, String, Option<f64>) = conn
            .query_row(
                "SELECT id, ignore_patterns, max_file_size_mb FROM sync_tasks WHERE id = 'old-task'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(id, "old-task");
        assert_eq!(ignore_patterns, DEFAULT_IGNORE_PATTERNS);
        assert!(max_size.is_none());

        // 版本号已前进但列缺失（异常中间态）也能自愈补列。
        let conn2 = Connection::open_in_memory().unwrap();
        conn2
            .execute_batch(
                "CREATE TABLE sync_tasks (
                   id TEXT PRIMARY KEY,
                   account_id TEXT NOT NULL,
                   drive_kind TEXT NOT NULL,
                   dir_id TEXT NOT NULL,
                   dir_name TEXT NOT NULL,
                   server_label TEXT NOT NULL,
                   local_path TEXT NOT NULL,
                   mode TEXT NOT NULL DEFAULT 'download_only',
                   conflict_policy TEXT NOT NULL DEFAULT 'backup_and_overwrite',
                   status TEXT NOT NULL DEFAULT 'idle',
                   last_sync_at INTEGER,
                   last_error TEXT,
                   created_at INTEGER NOT NULL,
                   UNIQUE(account_id, dir_id)
                 );
                 PRAGMA user_version = 2;",
            )
            .unwrap();
        migrate(&conn2).unwrap();
        assert!(table_has_column(&conn2, "sync_tasks", "ignore_patterns").unwrap());
        assert!(table_has_column(&conn2, "sync_tasks", "max_file_size_mb").unwrap());
    }

    #[test]
    fn ignore_patterns_match_extensions_prefixes_and_wildcards() {
        assert_eq!(DEFAULT_IGNORE_PATTERNS, ".DS_Store;.saving;.partial;.download;.tmp;~$");
        assert_eq!(
            matched_ignore_pattern(DEFAULT_IGNORE_PATTERNS, ".DS_Store").as_deref(),
            Some(".DS_Store")
        );
        assert_eq!(
            matched_ignore_pattern(DEFAULT_IGNORE_PATTERNS, "report.TMP").as_deref(),
            Some(".tmp")
        );
        assert_eq!(
            matched_ignore_pattern(DEFAULT_IGNORE_PATTERNS, "~$合同.docx").as_deref(),
            Some("~$")
        );
        assert_eq!(
            matched_ignore_pattern("*.bak;  ；cache/*", "old.BAK").as_deref(),
            Some("*.bak")
        );
        assert!(matched_ignore_pattern("*.bak", "normal.txt").is_none());
        assert!(matched_ignore_pattern("", "anything.tmp").is_none());
    }

    #[tokio::test]
    async fn filters_skip_ignored_and_oversized_files_without_deleting_local() {
        let temp = TempDir::new("filter");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = create_task_core_with_options(
            &db,
            "u1",
            "private",
            "root-dir",
            "项目",
            "个人盘/项目",
            temp.path(),
            Some(".DS_Store;.tmp;~$;*.bak".into()),
            Some(1.0),
        )
        .unwrap();
        assert_eq!(task.ignore_patterns, ".DS_Store;.tmp;~$;*.bak");
        assert_eq!(task.max_file_size_mb, Some(1.0));
        let root = PathBuf::from(&task.local_path);

        let items = vec![
            file_item("keep", Some("root-dir"), "keep.txt", 5, 100),
            file_item("tmp", Some("root-dir"), "temp.tmp", 5, 100),
            file_item("big", Some("root-dir"), "big.bin", 2 * 1024 * 1024, 100),
            file_item("lock", Some("root-dir"), "~$doc.docx", 5, 100),
            file_item("bak", Some("root-dir"), "old.bak", 5, 100),
        ];
        let plan = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        assert_eq!(plan.download_count, 1);
        assert_eq!(plan.filtered_count, 4);
        assert_eq!(plan.filtered.len(), 4);
        assert!(plan
            .filtered
            .iter()
            .any(|item| item.remote_id == "big" && item.reason.contains("超过上限")));
        assert!(plan
            .filtered
            .iter()
            .any(|item| item.remote_id == "tmp" && item.reason.contains(".tmp")));
        assert_eq!(plan.actions.len(), 1, "{:?}", plan.actions);
        assert!(matches!(
            &plan.actions[0],
            SyncAction::DownloadFile { remote_id, rel_path, .. }
                if remote_id == "keep" && rel_path == "keep.txt"
        ));
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        download(&db, &transfers, &task, "keep", "keep.txt", b"hello", Some(100)).await;
        assert_eq!(std::fs::read(root.join("keep.txt")).unwrap(), b"hello");
        assert!(!root.join("temp.tmp").exists());
        assert!(!root.join("big.bin").exists());

        // 过滤条目在远端树中仍算 present：已有本地文件保留，不产生删除/下载动作。
        std::fs::write(root.join("temp.tmp"), b"local-tmp").unwrap();
        std::fs::write(root.join("big.bin"), b"local-big").unwrap();
        let plan = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.download_count, 0);
        assert_eq!(plan.filtered_count, 4);
        assert_eq!(std::fs::read(root.join("temp.tmp")).unwrap(), b"local-tmp");
        assert_eq!(std::fs::read(root.join("big.bin")).unwrap(), b"local-big");

        // 把已同步的 keep.txt 也过滤掉：不下载、不误删本地已有文件。
        let updated = update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: Some(".DS_Store;.tmp;~$;*.bak;keep.txt".into()),
                max_file_size_mb: Some(Some(0.000001)),
            },
        )
        .unwrap();
        assert_eq!(updated.max_file_size_mb, Some(0.000001));
        let plan = prepare_plan_core(&db, &task.id, "u1", items).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.filtered_count, 5);
        assert_eq!(std::fs::read(root.join("keep.txt")).unwrap(), b"hello");

        // 配置往返：更新忽略规则/上限、0 或 null 清空上限。
        let cleared = update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: Some(".tmp;*.bak".into()),
                max_file_size_mb: Some(None),
            },
        )
        .unwrap();
        assert_eq!(cleared.ignore_patterns, ".tmp;*.bak");
        assert!(cleared.max_file_size_mb.is_none());
        let zero = update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: Some(Some(0.0)),
            },
        )
        .unwrap();
        assert!(zero.max_file_size_mb.is_none());
        let kept = update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        assert_eq!(kept.ignore_patterns, ".tmp;*.bak");
        assert!(kept.max_file_size_mb.is_none());
        assert!(update_task_core(
            &db,
            &task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: Some(Some(-1.0)),
            },
        )
        .is_err());
    }

    fn make_task_with_mode(
        db: &DiskSyncDb,
        account: &str,
        base: &Path,
        dir_id: &str,
        dir_name: &str,
        mode: &str,
    ) -> SyncTask {
        create_task_core_with_mode(
            db,
            account,
            "private",
            dir_id,
            dir_name,
            "个人盘/目录",
            base,
            None,
            None,
            Some(mode.to_string()),
        )
        .unwrap()
    }

    fn set_policy(db: &DiskSyncDb, task: &SyncTask, policy: &str) -> SyncTask {
        update_task_core(
            db,
            &task.id,
            &task.account_id,
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some(policy.to_string()),
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap()
    }

    #[tokio::test]
    async fn bidirectional_plan_uploads_new_files_and_empty_dirs() {
        let temp = TempDir::new("bi-new");
        let db = DiskSyncDb::open_memory().unwrap();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        assert_eq!(task.mode, "bidirectional");
        let root = PathBuf::from(&task.local_path);

        std::fs::create_dir_all(root.join("新建/子")).unwrap();
        std::fs::create_dir_all(root.join("空目录")).unwrap();
        std::fs::write(root.join("新建/子/报告.txt"), b"hello").unwrap();
        std::fs::write(root.join("readme.md"), b"abc").unwrap();

        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert_eq!(plan.upload_count, 2);
        assert_eq!(plan.remote_delete_count, 0);
        assert_eq!(plan.download_count, 0);
        assert!(plan.conflicts.is_empty(), "{:?}", plan.conflicts);

        let kinds: Vec<(&str, String)> = plan
            .actions
            .iter()
            .map(|action| {
                let (kind, path) = action_kind_and_path(action);
                (kind, path)
            })
            .collect();
        assert!(kinds.contains(&("create_remote_dir", "新建".to_string())));
        assert!(kinds.contains(&("create_remote_dir", "新建/子".to_string())));
        assert!(kinds.contains(&("create_remote_dir", "空目录".to_string())));
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadNewFile { rel_path, size, local_mtime }
                if rel_path == "新建/子/报告.txt" && *size == Some(5) && local_mtime.is_some()
        )));
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadNewFile { rel_path, size, .. }
                if rel_path == "readme.md" && *size == Some(3)
        )));

        // 顺序：先创建远端父目录（父先子后），再上传文件。
        let index_of = |kind: &str, path: &str| {
            plan.actions
                .iter()
                .position(|a| action_kind_and_path(a) == (kind, path.to_string()))
                .unwrap()
        };
        assert!(index_of("create_remote_dir", "新建") < index_of("create_remote_dir", "新建/子"));
        assert!(
            index_of("create_remote_dir", "新建/子")
                < index_of("upload_new_file", "新建/子/报告.txt")
        );
        // 只有一个 CreateRemoteDir 对应一个目录，不重复。
        let keys: Vec<_> = kinds.iter().map(|(k, p)| (*k, p.clone())).collect();
        let unique: HashSet<_> = keys.iter().cloned().collect();
        assert_eq!(keys.len(), unique.len(), "{kinds:?}");

        // 结构阶段忽略双向新动作，不报错。
        let errors = apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(std::fs::read(root.join("新建/子/报告.txt")).unwrap(), b"hello");
    }

    #[tokio::test]
    async fn bidirectional_local_modified_remote_unchanged_uploads_replace() {
        let temp = TempDir::new("bi-replace");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        let items = vec![file_item("f1", Some("root-dir"), "a.txt", 2, 10)];
        let plan = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        assert_eq!(plan.download_count, 1);
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "a.txt", b"v1", Some(10)).await;

        // 未变化：无动作，计入 unchangedCount。
        let plan = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.unchanged_count, 1);

        std::fs::write(root.join("a.txt"), b"local-v2").unwrap();
        let plan = prepare_plan_core(&db, &task.id, "u1", items).unwrap();
        assert_eq!(plan.upload_count, 1);
        assert_eq!(plan.download_count, 0);
        assert!(plan.conflicts.is_empty(), "{:?}", plan.conflicts);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadReplaceFile { rel_path, remote_id, size, local_mtime }
                if rel_path == "a.txt"
                    && remote_id == "f1"
                    && *size == Some(8)
                    && local_mtime.is_some()
        )));
        assert!(!plan
            .actions
            .iter()
            .any(|a| matches!(a, SyncAction::DownloadFile { .. })));
    }

    #[tokio::test]
    async fn bidirectional_both_modified_policies() {
        let temp = TempDir::new("bi-both");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        let initial = vec![file_item("f1", Some("root-dir"), "a.txt", 2, 10)];
        let plan = prepare_plan_core(&db, &task.id, "u1", initial).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "a.txt", b"v1", Some(10)).await;
        std::fs::write(root.join("a.txt"), b"local-change").unwrap();
        let changed = vec![file_item("f1", Some("root-dir"), "a.txt", 9, 20)];

        // local_overwrite_cloud：本地覆盖云端。
        set_policy(&db, &task, "local_overwrite_cloud");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert_eq!(plan.upload_count, 1);
        assert_eq!(plan.download_count, 0);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadReplaceFile { rel_path, remote_id, size, .. }
                if rel_path == "a.txt" && remote_id == "f1" && *size == Some(12)
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "local_overwrite_cloud"));
        assert!(!plan
            .actions
            .iter()
            .any(|a| matches!(a, SyncAction::DownloadFile { .. })));

        // backup_and_overwrite：备份本地后下载云端版本。
        set_policy(&db, &task, "backup_and_overwrite");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert_eq!(plan.download_count, 1);
        assert_eq!(plan.upload_count, 0);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DownloadFile { remote_id, backup_existing, .. }
                if remote_id == "f1" && *backup_existing
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "backup_and_overwrite"));

        // skip：不产生任何动作，只记冲突。
        set_policy(&db, &task, "skip");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.upload_count, 0);
        assert_eq!(plan.download_count, 0);
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip"));
        assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"local-change");
    }

    #[tokio::test]
    async fn bidirectional_local_deleted_remote_unchanged_deletes_remote() {
        let temp = TempDir::new("bi-del");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        let items = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1", Some("d1"), "a.txt", 5, 100),
            file_item("f0", Some("root-dir"), "top.txt", 3, 100),
        ];
        let plan = prepare_plan_core(&db, &task.id, "u1", items.clone()).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "资料/a.txt", b"hello", Some(100)).await;
        download(&db, &transfers, &task, "f0", "top.txt", b"top", Some(100)).await;

        std::fs::remove_file(root.join("top.txt")).unwrap();
        std::fs::remove_dir_all(root.join("资料")).unwrap();

        let plan = prepare_plan_core(&db, &task.id, "u1", items).unwrap();
        assert_eq!(plan.remote_delete_count, 3);
        assert!(!plan
            .actions
            .iter()
            .any(|a| matches!(a, SyncAction::DownloadFile { .. })));
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteRemote { rel_path, remote_id }
                if rel_path == "top.txt" && remote_id == "f0"
        )));
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteRemote { rel_path, remote_id }
                if rel_path == "资料/a.txt" && remote_id == "f1"
        )));
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteRemoteDir { rel_path, remote_id }
                if rel_path == "资料" && remote_id == "d1"
        )));
        let file_index = plan
            .actions
            .iter()
            .position(|a| matches!(a, SyncAction::DeleteRemote { rel_path, .. } if rel_path == "资料/a.txt"))
            .unwrap();
        let dir_index = plan
            .actions
            .iter()
            .position(|a| matches!(a, SyncAction::DeleteRemoteDir { rel_path, .. } if rel_path == "资料"))
            .unwrap();
        assert!(file_index < dir_index, "文件应先于空目录删除: {:?}", plan.actions);
    }

    #[tokio::test]
    async fn bidirectional_local_deleted_remote_changed_conflicts() {
        let temp = TempDir::new("bi-del-conflict");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        let initial = vec![file_item("f1", Some("root-dir"), "a.txt", 2, 10)];
        let plan = prepare_plan_core(&db, &task.id, "u1", initial).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "a.txt", b"v1", Some(10)).await;
        std::fs::remove_file(root.join("a.txt")).unwrap();
        let changed = vec![file_item("f1", Some("root-dir"), "a.txt", 9, 20)];

        set_policy(&db, &task, "local_overwrite_cloud");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert_eq!(plan.remote_delete_count, 1);
        assert_eq!(plan.download_count, 0);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteRemote { rel_path, remote_id }
                if rel_path == "a.txt" && remote_id == "f1"
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "local_overwrite_cloud"));

        set_policy(&db, &task, "skip");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.remote_delete_count, 0);
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip"));

        set_policy(&db, &task, "backup_and_overwrite");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed).unwrap();
        assert_eq!(plan.remote_delete_count, 0);
        assert_eq!(plan.download_count, 1);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DownloadFile { remote_id, .. } if remote_id == "f1"
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "backup_and_overwrite"));
    }

    #[tokio::test]
    async fn bidirectional_local_deleted_dir_remote_changed_conflicts() {
        let temp = TempDir::new("bi-del-dir-conflict");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        let items = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1", Some("d1"), "a.txt", 2, 10),
        ];
        let plan = prepare_plan_core(&db, &task.id, "u1", items).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "资料/a.txt", b"v1", Some(10)).await;
        std::fs::remove_dir_all(root.join("资料")).unwrap();
        let changed = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1", Some("d1"), "a.txt", 9, 20),
        ];

        set_policy(&db, &task, "local_overwrite_cloud");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert_eq!(plan.remote_delete_count, 2);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteRemoteDir { rel_path, remote_id }
                if rel_path == "资料" && remote_id == "d1"
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "local_overwrite_cloud"));

        set_policy(&db, &task, "skip");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed.clone()).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.remote_delete_count, 0);
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip"));

        set_policy(&db, &task, "backup_and_overwrite");
        let plan = prepare_plan_core(&db, &task.id, "u1", changed).unwrap();
        assert_eq!(plan.remote_delete_count, 0);
        assert_eq!(plan.download_count, 1);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DownloadFile { remote_id, .. } if remote_id == "f1"
        )));
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::CreateDir { rel_path, .. } if rel_path == "资料"
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "backup_and_overwrite"));
    }

    #[tokio::test]
    async fn bidirectional_new_local_same_name_as_new_remote_policies() {
        let temp = TempDir::new("bi-same-name");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        std::fs::write(root.join("same.txt"), b"local-new").unwrap();
        let remote = vec![file_item("r1", Some("root-dir"), "same.txt", 8, 100)];

        set_policy(&db, &task, "local_overwrite_cloud");
        let plan = prepare_plan_core(&db, &task.id, "u1", remote.clone()).unwrap();
        assert_eq!(plan.upload_count, 1);
        assert_eq!(plan.download_count, 0);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadReplaceFile { rel_path, remote_id, size, .. }
                if rel_path == "same.txt" && remote_id == "r1" && *size == Some(9)
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "local_overwrite_cloud"));

        set_policy(&db, &task, "skip");
        let plan = prepare_plan_core(&db, &task.id, "u1", remote.clone()).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip"));

        set_policy(&db, &task, "backup_and_overwrite");
        let plan = prepare_plan_core(&db, &task.id, "u1", remote).unwrap();
        assert_eq!(plan.download_count, 1);
        assert_eq!(plan.upload_count, 0);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DownloadFile { remote_id, backup_existing, .. }
                if remote_id == "r1" && *backup_existing
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "backup_and_overwrite"));
        // 无 entry 时下载也会先备份本地同名新文件。
        download(&db, &transfers, &task, "r1", "same.txt", b"remote1", Some(100)).await;
        assert_eq!(std::fs::read(root.join("same.txt")).unwrap(), b"remote1");
        let mut backups = Vec::new();
        collect_files(&root.join(CONFLICT_DIR), &mut backups);
        assert!(backups
            .iter()
            .any(|path| std::fs::read(path).unwrap() == b"local-new"));
    }

    #[tokio::test]
    async fn bidirectional_filters_local_new_and_keeps_existing() {
        let temp = TempDir::new("bi-filter");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = create_task_core_with_mode(
            &db,
            "u1",
            "private",
            "root-dir",
            "项目",
            "个人盘/项目",
            temp.path(),
            Some(".tmp".into()),
            Some(1.0),
            Some("bidirectional".into()),
        )
        .unwrap();
        let root = PathBuf::from(&task.local_path);
        std::fs::write(root.join("temp.tmp"), b"ignored").unwrap();
        std::fs::write(root.join("big.bin"), vec![0u8; 1_200_000]).unwrap();
        std::fs::write(root.join("small.md"), b"ok").unwrap();

        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert_eq!(plan.upload_count, 1);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadNewFile { rel_path, .. } if rel_path == "small.md"
        )));
        assert!(!plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadNewFile { rel_path, .. }
                if rel_path == "temp.tmp" || rel_path == "big.bin"
        )));
        assert!(plan.conflicts.is_empty(), "{:?}", plan.conflicts);

        // 已同步文件后来被忽略规则/大小上限覆盖：保留本地，不删除、不上传、不冲突。
        let task2 = make_task_with_mode(&db, "u2", temp.path(), "root-dir", "项目2", "bidirectional");
        let root2 = PathBuf::from(&task2.local_path);
        let item = vec![file_item("f1", Some("root-dir"), "keep.txt", 2, 10)];
        let plan = prepare_plan_core(&db, &task2.id, "u2", item.clone()).unwrap();
        apply_structural_core(&db, &task2.id, "u2", &plan.actions).unwrap();
        download(&db, &transfers, &task2, "f1", "keep.txt", b"v1", Some(10)).await;
        let updated = update_task_core(
            &db,
            &task2.id,
            "u2",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: None,
                local_name: None,
                ignore_patterns: Some(".txt".into()),
                max_file_size_mb: None,
            },
        )
        .unwrap();
        assert_eq!(updated.ignore_patterns, ".txt");
        let plan = prepare_plan_core(&db, &task2.id, "u2", item).unwrap();
        assert!(plan.actions.is_empty(), "{:?}", plan.actions);
        assert_eq!(plan.filtered_count, 1);
        assert!(plan.conflicts.is_empty(), "{:?}", plan.conflicts);
        assert_eq!(std::fs::read(root2.join("keep.txt")).unwrap(), b"v1");
    }

    #[tokio::test]
    async fn bidirectional_remote_deleted_local_modified_policies() {
        let temp = TempDir::new("bi-remote-deleted");
        let db = DiskSyncDb::open_memory().unwrap();
        let transfers = SyncTransfers::default();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        let initial = vec![file_item("f1", Some("root-dir"), "a.txt", 2, 10)];
        let plan = prepare_plan_core(&db, &task.id, "u1", initial).unwrap();
        apply_structural_core(&db, &task.id, "u1", &plan.actions).unwrap();
        download(&db, &transfers, &task, "f1", "a.txt", b"v1", Some(10)).await;
        std::fs::write(root.join("a.txt"), b"local-mod").unwrap();

        set_policy(&db, &task, "local_overwrite_cloud");
        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert_eq!(plan.upload_count, 1);
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::UploadNewFile { rel_path, size, .. }
                if rel_path == "a.txt" && *size == Some(9)
        )));
        assert!(!plan
            .actions
            .iter()
            .any(|a| matches!(a, SyncAction::DeleteLocal { .. })));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "local_overwrite_cloud"));

        set_policy(&db, &task, "skip");
        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteLocal { rel_path, .. } if rel_path == "a.txt"
        )));
        assert!(plan.conflicts.iter().any(|c| c.policy == "skip"));
        assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"local-mod");

        set_policy(&db, &task, "backup_and_overwrite");
        let plan = prepare_plan_core(&db, &task.id, "u1", vec![]).unwrap();
        assert!(plan.actions.iter().any(|a| matches!(
            a,
            SyncAction::DeleteLocal { rel_path, .. } if rel_path == "a.txt"
        )));
        assert!(plan
            .conflicts
            .iter()
            .any(|c| c.policy == "backup_and_overwrite"));
    }

    #[test]
    fn reconcile_entries_updates_cleans_and_preserves_skipped() {
        let temp = TempDir::new("reconcile");
        let db = DiskSyncDb::open_memory().unwrap();
        let task = make_task_with_mode(&db, "u1", temp.path(), "root-dir", "项目", "bidirectional");
        let root = PathBuf::from(&task.local_path);
        std::fs::create_dir_all(root.join("资料")).unwrap();
        std::fs::write(root.join("资料/a.txt"), b"a-v1").unwrap();
        std::fs::write(root.join("old.txt"), b"old").unwrap();
        std::fs::write(root.join("secret.txt"), b"secret").unwrap();

        let initial_remote = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1", Some("d1"), "a.txt", 4, 100),
            file_item("f0", Some("root-dir"), "old.txt", 3, 100),
            file_item("s1", Some("root-dir"), "secret.txt", 6, 100),
            file_item("missing", Some("root-dir"), "不存在.txt", 1, 100),
        ];
        let result = reconcile_entries_core(&db, &task.id, "u1", initial_remote).unwrap();
        assert_eq!(result.task_id, task.id);
        assert_eq!(result.entry_count, 4);
        assert_eq!(result.removed_count, 0);
        let f1 = db.get_entry(&task.id, "f1").unwrap().unwrap();
        assert_eq!(f1.item_type, "F");
        assert_eq!(f1.rel_path, "资料/a.txt");
        assert_eq!(f1.parent_remote_id.as_deref(), Some("d1"));
        assert_eq!(f1.size, Some(4));
        assert_eq!(f1.remote_updated_at, Some(100));
        assert_eq!(f1.synced_updated_at, Some(100));
        assert_eq!(f1.local_size, Some(4));
        assert!(f1.local_mtime.is_some());
        assert_eq!(f1.state, "synced");
        let d1 = db.get_entry(&task.id, "d1").unwrap().unwrap();
        assert_eq!(d1.item_type, "D");
        assert_eq!(d1.rel_path, "资料");
        assert!(d1.size.is_none());
        assert!(d1.local_size.is_none());
        // 本地缺失不记录。
        assert!(db.get_entry(&task.id, "missing").unwrap().is_none());

        // 替换上传产生新 remote id：旧条目移除，新条目写入，旧远端 id 也清理。
        std::fs::write(root.join("资料/a.txt"), b"a-v2-longer").unwrap();
        let replaced_remote = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1b", Some("d1"), "a.txt", 11, 200),
            file_item("s1", Some("root-dir"), "secret.txt", 6, 100),
            file_item("new", Some("root-dir"), "new.txt", 2, 300),
        ];
        std::fs::write(root.join("new.txt"), b"nn").unwrap();
        let result = reconcile_entries_core(&db, &task.id, "u1", replaced_remote).unwrap();
        // f1 被同路径替换删除、f0 远端已不存在被清理。
        assert_eq!(result.removed_count, 2);
        assert_eq!(result.entry_count, 4); // d1, f1b, s1, new
        assert!(db.get_entry(&task.id, "f1").unwrap().is_none());
        assert!(db.get_entry(&task.id, "f0").unwrap().is_none());
        let f1b = db.get_entry(&task.id, "f1b").unwrap().unwrap();
        assert_eq!(f1b.rel_path, "资料/a.txt");
        assert_eq!(f1b.size, Some(11));
        assert_eq!(f1b.synced_updated_at, Some(200));
        assert_eq!(f1b.local_size, Some(11));
        let new_entry = db.get_entry(&task.id, "new").unwrap().unwrap();
        assert_eq!(new_entry.rel_path, "new.txt");
        // reconcile 不删除本地文件。
        assert_eq!(std::fs::read(root.join("old.txt")).unwrap(), b"old");

        // skipped 节点的已有 entry 保留（不受本地/远端过滤影响）。
        let mut skipped_secret = file_item("s1", Some("root-dir"), "secret.txt", 6, 100);
        skipped_secret.permissions = Some(serde_json::json!({ "downloadable": false }));
        let skipped_remote = vec![
            dir_item("d1", Some("root-dir"), "资料"),
            file_item("f1b", Some("d1"), "a.txt", 11, 200),
            skipped_secret,
            file_item("new", Some("root-dir"), "new.txt", 2, 300),
        ];
        let result = reconcile_entries_core(&db, &task.id, "u1", skipped_remote).unwrap();
        assert_eq!(result.removed_count, 0);
        assert_eq!(result.entry_count, 4);
        assert!(db.get_entry(&task.id, "s1").unwrap().is_some());

        // 任务归属校验。
        assert!(reconcile_entries_core(&db, &task.id, "u2", vec![]).is_err());
    }

    #[test]
    fn task_mode_patch_and_new_action_json_contract() {
        // SyncTaskPatch: mode 缺省/为 null 保持原值，显式值更新。
        let absent: SyncTaskPatch = serde_json::from_value(serde_json::json!({
            "paused": true
        }))
        .unwrap();
        assert!(absent.mode.is_none());
        let null_mode: SyncTaskPatch = serde_json::from_value(serde_json::json!({
            "mode": null
        }))
        .unwrap();
        assert!(null_mode.mode.is_none());
        let set_mode: SyncTaskPatch = serde_json::from_value(serde_json::json!({
            "mode": "bidirectional",
            "conflictPolicy": "local_overwrite_cloud"
        }))
        .unwrap();
        assert_eq!(set_mode.mode.as_deref(), Some("bidirectional"));
        assert_eq!(
            set_mode.conflict_policy.as_deref(),
            Some("local_overwrite_cloud")
        );

        // 任务创建/更新：mode 与冲突策略持久化，非法值拒绝。
        let temp = TempDir::new("mode");
        let db = DiskSyncDb::open_memory().unwrap();
        let default_task = make_task(&db, "u1", temp.path(), "dir-default", "默认");
        assert_eq!(default_task.mode, "download_only");
        assert_eq!(default_task.conflict_policy, "backup_and_overwrite");

        let bi = make_task_with_mode(&db, "u1", temp.path(), "dir-bi", "双向", "bidirectional");
        assert_eq!(bi.mode, "bidirectional");
        assert!(create_task_core_with_mode(
            &db,
            "u1",
            "private",
            "dir-bad",
            "坏模式",
            "x",
            temp.path(),
            None,
            None,
            Some("upload_only".into()),
        )
        .is_err());

        let patched = update_task_core(
            &db,
            &default_task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some("local_overwrite_cloud".into()),
                mode: Some("bidirectional".into()),
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .unwrap();
        assert_eq!(patched.mode, "bidirectional");
        assert_eq!(patched.conflict_policy, "local_overwrite_cloud");
        assert!(update_task_core(
            &db,
            &default_task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: None,
                mode: Some("bad".into()),
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .is_err());
        assert!(update_task_core(
            &db,
            &default_task.id,
            "u1",
            SyncTaskPatch {
                paused: None,
                conflict_policy: Some("bad".into()),
                mode: None,
                local_name: None,
                ignore_patterns: None,
                max_file_size_mb: None,
            },
        )
        .is_err());

        // 旧任务迁移后 mode 默认 download_only，现有 policy 不变。
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sync_tasks (
               id TEXT PRIMARY KEY,
               account_id TEXT NOT NULL,
               drive_kind TEXT NOT NULL,
               dir_id TEXT NOT NULL,
               dir_name TEXT NOT NULL,
               server_label TEXT NOT NULL,
               local_path TEXT NOT NULL,
               mode TEXT NOT NULL DEFAULT 'download_only',
               conflict_policy TEXT NOT NULL DEFAULT 'backup_and_overwrite',
               status TEXT NOT NULL DEFAULT 'idle',
               last_sync_at INTEGER,
               last_error TEXT,
               created_at INTEGER NOT NULL,
               UNIQUE(account_id, dir_id)
             );
             INSERT INTO sync_tasks
               (id, account_id, drive_kind, dir_id, dir_name, server_label, local_path,
                mode, conflict_policy, status, last_sync_at, last_error, created_at)
             VALUES
               ('legacy', 'u1', 'private', 'dir-1', '旧任务', '个人盘/旧任务',
                '/tmp/legacy', 'download_only', 'skip', 'idle', NULL, NULL, 1);
             PRAGMA user_version = 1;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        let (mode, policy): (String, String) = conn
            .query_row(
                "SELECT mode, conflict_policy FROM sync_tasks WHERE id = 'legacy'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(mode, "download_only");
        assert_eq!(policy, "skip");

        // 新 SyncAction / SyncPlan / ReconcileResult JSON 字段（camelCase，kind snake_case）。
        let new_file = SyncAction::UploadNewFile {
            rel_path: "目录/new.txt".into(),
            size: Some(5),
            local_mtime: Some(123),
        };
        let json = serde_json::to_value(&new_file).unwrap();
        assert_eq!(json["kind"], "upload_new_file");
        assert_eq!(json["relPath"], "目录/new.txt");
        assert_eq!(json["size"], 5);
        assert_eq!(json["localMtime"], 123);
        let back: SyncAction = serde_json::from_value(serde_json::json!({
            "kind": "upload_new_file",
            "rel_path": "目录/new.txt",
            "size": 5,
            "local_mtime": 123
        }))
        .unwrap();
        assert!(matches!(back, SyncAction::UploadNewFile { ref rel_path, .. } if rel_path == "目录/new.txt"));

        let replace = SyncAction::UploadReplaceFile {
            rel_path: "目录/a.txt".into(),
            remote_id: "r1".into(),
            size: Some(9),
            local_mtime: Some(456),
        };
        let json = serde_json::to_value(&replace).unwrap();
        assert_eq!(json["kind"], "upload_replace_file");
        assert_eq!(json["relPath"], "目录/a.txt");
        assert_eq!(json["remoteId"], "r1");
        assert_eq!(json["localMtime"], 456);

        for (action, kind) in [
            (
                SyncAction::DeleteRemote {
                    rel_path: "目录/a.txt".into(),
                    remote_id: "r1".into(),
                },
                "delete_remote",
            ),
            (
                SyncAction::DeleteRemoteDir {
                    rel_path: "目录".into(),
                    remote_id: "d1".into(),
                },
                "delete_remote_dir",
            ),
            (
                SyncAction::CreateRemoteDir {
                    rel_path: "目录/新".into(),
                },
                "create_remote_dir",
            ),
        ] {
            let json = serde_json::to_value(&action).unwrap();
            assert_eq!(json["kind"], kind);
            assert_eq!(json["relPath"], action_path(&action));
            if !matches!(action, SyncAction::CreateRemoteDir { .. }) {
                assert!(json.get("remoteId").is_some());
            }
        }

        let plan = SyncPlan {
            task_id: "ds-1".into(),
            actions: vec![],
            conflicts: vec![],
            download_count: 0,
            upload_count: 2,
            remote_delete_count: 1,
            unchanged_count: 0,
            filtered_count: 0,
            filtered: vec![],
        };
        let plan_json = serde_json::to_value(&plan).unwrap();
        assert_eq!(plan_json["uploadCount"], 2);
        assert_eq!(plan_json["remoteDeleteCount"], 1);

        let result = ReconcileResult {
            task_id: "ds-1".into(),
            entry_count: 3,
            removed_count: 1,
        };
        let result_json = serde_json::to_value(&result).unwrap();
        assert_eq!(result_json["taskId"], "ds-1");
        assert_eq!(result_json["entryCount"], 3);
        assert_eq!(result_json["removedCount"], 1);
    }
}
