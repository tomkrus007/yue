//! AI 助手本地存储（独立 `ai.db`）。
//!
//! API Key 只在本模块与 `ai.rs` 中使用，对前端暴露的视图永远只有 `hasKey/keyTail`。
//! 会话、消息与待确认动作全部按账号隔离；JSON 字段入库时是字符串，返回前恢复成 JSON 值。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

static ID_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
pub struct AiDb {
    conn: Arc<Mutex<Connection>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderView {
    pub account_id: String,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub enabled: bool,
    pub has_key: bool,
    pub key_tail: String,
    pub temperature: Option<f64>,
    pub max_tokens: Option<i64>,
    /// 最近一次「测试连接」探测的工具调用能力；NULL 表示未探测。
    pub supports_tools: Option<bool>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderInput {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub enabled: bool,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<i64>,
}

/// 仅供 Rust 侧模型代理读取，绝不直接作为命令返回值。
#[derive(Debug, Clone)]
pub(crate) struct ProviderConfig {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    pub temperature: Option<f64>,
    pub max_tokens: Option<i64>,
    pub supports_tools: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConversation {
    pub id: String,
    pub account_id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMessageInput {
    pub id: String,
    pub role: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub tool_calls: Option<Value>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default = "default_message_status")]
    pub status: String,
    #[serde(default)]
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStoredMessage {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub content: String,
    pub tool_calls: Option<Value>,
    pub tool_call_id: Option<String>,
    pub tool_name: Option<String>,
    pub status: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMessagePatch {
    #[serde(default)]
    pub content: Option<String>,
    /// 双层 Option 区分「未传」与「显式传 null 清空」。
    #[serde(default)]
    pub tool_calls: Option<Option<Value>>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<Option<String>>,
    #[serde(default)]
    pub tool_name: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingActionInput {
    #[serde(default)]
    pub id: Option<String>,
    pub conversation_id: String,
    pub tool: String,
    pub args: Value,
    pub preview: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAction {
    pub id: String,
    pub account_id: String,
    pub conversation_id: String,
    pub tool: String,
    pub args: Value,
    pub preview: Value,
    pub status: String,
    pub result: Option<String>,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
}

fn default_message_status() -> String {
    "done".into()
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

fn new_id(prefix: &str) -> String {
    let sequence = ID_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}{:x}{sequence:x}", now_millis())
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    Ok(dir.join("ai.db"))
}

impl AiDb {
    pub fn open(app: &AppHandle) -> Result<Self, String> {
        let path = database_path(app)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&path)
                .map_err(|e| format!("打开 AI 数据库失败：{e}"))?;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("限制 AI 数据库访问权限失败：{e}"))?;
        }
        let conn = Connection::open(&path).map_err(|e| format!("打开 AI 数据库失败：{e}"))?;
        Self::initialize(conn)
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开 AI 内存库失败：{e}"))?;
        Self::initialize(conn)
    }

    fn initialize(conn: Connection) -> Result<Self, String> {
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("初始化 AI 数据库失败：{e}"))?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| format!("初始化 AI 数据库外键失败：{e}"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn.lock().map_err(|_| "AI 数据库不可用".to_string())
    }

    pub fn provider_get(&self, account_id: &str) -> Result<AiProviderView, String> {
        let conn = self.conn()?;
        let row = read_provider(&conn, account_id)?;
        Ok(row
            .map(|(config, enabled, updated_at)| {
                let key_tail = config
                    .api_key
                    .chars()
                    .rev()
                    .take(4)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect::<String>();
                AiProviderView {
                    account_id: account_id.to_string(),
                    has_key: !config.api_key.is_empty(),
                    key_tail,
                    provider: config.provider,
                    base_url: config.base_url,
                    model: config.model,
                    enabled,
                    temperature: config.temperature,
                    max_tokens: config.max_tokens,
                    supports_tools: config.supports_tools,
                    updated_at,
                }
            })
            .unwrap_or_else(|| default_provider_view(account_id)))
    }

    pub fn provider_save(
        &self,
        account_id: &str,
        input: &AiProviderInput,
        api_key: Option<&str>,
        clear_key: bool,
    ) -> Result<AiProviderView, String> {
        let conn = self.conn()?;
        let previous_key = read_provider(&conn, account_id)?
            .map(|(config, _, _)| config.api_key)
            .unwrap_or_default();
        let key = if clear_key {
            String::new()
        } else {
            api_key
                .map(str::trim)
                .filter(|key| !key.is_empty())
                .map(str::to_string)
                .unwrap_or(previous_key)
        };
        conn.execute(
            "INSERT INTO ai_provider
               (account_id, provider, base_url, model, api_key, enabled, temperature, max_tokens, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(account_id) DO UPDATE SET
               provider = excluded.provider,
               base_url = excluded.base_url,
               model = excluded.model,
               api_key = excluded.api_key,
               enabled = excluded.enabled,
               temperature = excluded.temperature,
               max_tokens = excluded.max_tokens,
               updated_at = excluded.updated_at",
            params![
                account_id,
                input.provider.trim(),
                input.base_url.trim(),
                input.model.trim(),
                key,
                if input.enabled { 1i64 } else { 0i64 },
                input.temperature,
                input.max_tokens,
                now_millis(),
            ],
        )
        .map_err(|e| format!("保存 AI Provider 配置失败：{e}"))?;
        drop(conn);
        self.provider_get(account_id)
    }

    /// 记录「测试连接」探测到的工具调用能力；NULL 表示暂未探测/探测失败。
    pub fn set_supports_tools(
        &self,
        account_id: &str,
        supports_tools: Option<bool>,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE ai_provider SET supports_tools = ?2 WHERE account_id = ?1",
            params![
                account_id,
                supports_tools.map(|supported| if supported { 1i64 } else { 0i64 })
            ],
        )
        .map_err(|e| format!("保存 AI 工具调用能力失败：{e}"))?;
        Ok(())
    }

    pub(crate) fn provider_config(&self, account_id: &str) -> Result<ProviderConfig, String> {
        let conn = self.conn()?;
        Ok(read_provider(&conn, account_id)?
            .map(|(config, _, _)| config)
            .unwrap_or_else(|| ProviderConfig {
                provider: "deepseek".into(),
                base_url: "https://api.deepseek.com".into(),
                model: "deepseek-chat".into(),
                api_key: String::new(),
                temperature: None,
                max_tokens: None,
                supports_tools: None,
            }))
    }

    pub fn conversation_list(&self, account_id: &str) -> Result<Vec<AiConversation>, String> {
        let conn = self.conn()?;
        let mut statement = conn
            .prepare(
                "SELECT id, account_id, title, created_at, updated_at
                   FROM ai_conversations WHERE account_id = ?1
                  ORDER BY updated_at DESC, rowid DESC LIMIT 100",
            )
            .map_err(|e| format!("准备读取 AI 会话失败：{e}"))?;
        statement
            .query_map(params![account_id], conversation_from_row)
            .map_err(|e| format!("读取 AI 会话失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取 AI 会话失败：{e}"))
    }

    pub fn conversation_create(
        &self,
        account_id: &str,
        title: &str,
    ) -> Result<AiConversation, String> {
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始创建 AI 会话事务失败：{e}"))?;
        let stamp = now_millis();
        let conversation = AiConversation {
            id: new_id("c"),
            account_id: account_id.to_string(),
            title: title.to_string(),
            created_at: stamp,
            updated_at: stamp,
        };
        tx.execute(
            "INSERT INTO ai_conversations (id, account_id, title, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                conversation.id,
                conversation.account_id,
                conversation.title,
                conversation.created_at,
                conversation.updated_at,
            ],
        )
        .map_err(|e| format!("创建 AI 会话失败：{e}"))?;
        prune_conversations(&tx, account_id)?;
        tx.commit().map_err(|e| format!("提交 AI 会话失败：{e}"))?;
        Ok(conversation)
    }

    pub fn conversation_rename(
        &self,
        account_id: &str,
        id: &str,
        title: &str,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        let changed = conn
            .execute(
                "UPDATE ai_conversations SET title = ?3, updated_at = ?4
                  WHERE account_id = ?1 AND id = ?2",
                params![account_id, id, title, now_millis()],
            )
            .map_err(|e| format!("重命名 AI 会话失败：{e}"))?;
        if changed == 1 {
            Ok(())
        } else {
            Err("AI 会话不存在或不属于当前账号".into())
        }
    }

    pub fn conversation_delete(&self, account_id: &str, id: &str) -> Result<(), String> {
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始删除 AI 会话事务失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_messages WHERE conversation_id = ?2
               AND EXISTS (SELECT 1 FROM ai_conversations c
                            WHERE c.id = ?2 AND c.account_id = ?1)",
            params![account_id, id],
        )
        .map_err(|e| format!("删除 AI 消息失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_pending_actions WHERE account_id = ?1 AND conversation_id = ?2",
            params![account_id, id],
        )
        .map_err(|e| format!("删除 AI 待确认动作失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_conversations WHERE account_id = ?1 AND id = ?2",
            params![account_id, id],
        )
        .map_err(|e| format!("删除 AI 会话失败：{e}"))?;
        tx.commit().map_err(|e| format!("提交删除 AI 会话失败：{e}"))
    }

    pub fn conversation_clear(&self, account_id: &str) -> Result<(), String> {
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始清空 AI 会话事务失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_messages WHERE conversation_id IN
               (SELECT id FROM ai_conversations WHERE account_id = ?1)",
            params![account_id],
        )
        .map_err(|e| format!("清空 AI 消息失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_pending_actions WHERE account_id = ?1",
            params![account_id],
        )
        .map_err(|e| format!("清空 AI 待确认动作失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_conversations WHERE account_id = ?1",
            params![account_id],
        )
        .map_err(|e| format!("清空 AI 会话失败：{e}"))?;
        // 刻意不碰 ai_provider：清空会话不应删除模型配置与 Key。
        tx.commit().map_err(|e| format!("提交清空 AI 会话失败：{e}"))
    }

    pub fn message_list(
        &self,
        account_id: &str,
        conversation_id: &str,
    ) -> Result<Vec<AiStoredMessage>, String> {
        let conn = self.conn()?;
        ensure_conversation(&conn, account_id, conversation_id)?;
        let mut statement = conn
            .prepare(
                "SELECT id, conversation_id, role, content, tool_calls,
                        tool_call_id, tool_name, status, created_at
                   FROM ai_messages WHERE conversation_id = ?1
                  ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| format!("准备读取 AI 消息失败：{e}"))?;
        statement
            .query_map(params![conversation_id], message_from_row)
            .map_err(|e| format!("读取 AI 消息失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取 AI 消息失败：{e}"))
    }

    pub fn message_append(
        &self,
        account_id: &str,
        conversation_id: &str,
        message: &AiMessageInput,
    ) -> Result<AiStoredMessage, String> {
        if message.id.trim().is_empty() {
            return Err("AI 消息 id 不能为空".into());
        }
        let tool_calls = message
            .tool_calls
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| format!("序列化 AI 工具调用失败：{e}"))?;
        let stored = AiStoredMessage {
            id: message.id.clone(),
            conversation_id: conversation_id.to_string(),
            role: message.role.clone(),
            content: message.content.clone(),
            tool_calls: message.tool_calls.clone(),
            tool_call_id: message.tool_call_id.clone(),
            tool_name: message.tool_name.clone(),
            status: message.status.clone(),
            created_at: message.created_at.unwrap_or_else(now_millis),
        };
        let mut conn = self.conn()?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开始写入 AI 消息事务失败：{e}"))?;
        ensure_conversation(&tx, account_id, conversation_id)?;
        tx.execute(
            "INSERT INTO ai_messages
               (id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                stored.id,
                stored.conversation_id,
                stored.role,
                stored.content,
                tool_calls,
                stored.tool_call_id,
                stored.tool_name,
                stored.status,
                stored.created_at,
            ],
        )
        .map_err(|e| format!("写入 AI 消息失败：{e}"))?;
        tx.execute(
            "UPDATE ai_conversations SET updated_at = ?3 WHERE account_id = ?1 AND id = ?2",
            params![account_id, conversation_id, now_millis()],
        )
        .map_err(|e| format!("刷新 AI 会话时间失败：{e}"))?;
        tx.execute(
            "DELETE FROM ai_messages WHERE conversation_id = ?1 AND rowid IN
               (SELECT rowid FROM ai_messages WHERE conversation_id = ?1
                 ORDER BY created_at ASC, rowid ASC LIMIT -1 OFFSET 500)",
            params![conversation_id],
        )
        .map_err(|e| format!("淘汰旧 AI 消息失败：{e}"))?;
        tx.commit().map_err(|e| format!("提交 AI 消息失败：{e}"))?;
        Ok(stored)
    }

    pub fn message_update(
        &self,
        account_id: &str,
        id: &str,
        patch: &AiMessagePatch,
    ) -> Result<(), String> {
        let conn = self.conn()?;
        let current = read_message_for_account(&conn, account_id, id)?
            .ok_or_else(|| "AI 消息不存在或不属于当前账号".to_string())?;
        let content = patch.content.as_ref().unwrap_or(&current.content);
        let status = patch.status.as_ref().unwrap_or(&current.status);
        let tool_calls = match &patch.tool_calls {
            Some(value) => value.as_ref(),
            None => current.tool_calls.as_ref(),
        };
        let tool_calls_json = tool_calls
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| format!("序列化 AI 工具调用失败：{e}"))?;
        let tool_call_id = match &patch.tool_call_id {
            Some(value) => value.as_ref(),
            None => current.tool_call_id.as_ref(),
        };
        let tool_name = match &patch.tool_name {
            Some(value) => value.as_ref(),
            None => current.tool_name.as_ref(),
        };
        conn.execute(
            "UPDATE ai_messages SET content = ?2, tool_calls = ?3, status = ?4,
                    tool_call_id = ?5, tool_name = ?6 WHERE id = ?1",
            params![id, content, tool_calls_json, status, tool_call_id, tool_name],
        )
        .map_err(|e| format!("更新 AI 消息失败：{e}"))?;
        conn.execute(
            "UPDATE ai_conversations SET updated_at = ?3 WHERE account_id = ?1 AND id = ?2",
            params![account_id, current.conversation_id, now_millis()],
        )
        .map_err(|e| format!("刷新 AI 会话时间失败：{e}"))?;
        Ok(())
    }

    pub fn pending_create(
        &self,
        account_id: &str,
        action: &PendingActionInput,
    ) -> Result<PendingAction, String> {
        let conn = self.conn()?;
        ensure_conversation(&conn, account_id, &action.conversation_id)?;
        let args = serde_json::to_string(&action.args)
            .map_err(|e| format!("序列化待确认动作参数失败：{e}"))?;
        let preview = serde_json::to_string(&action.preview)
            .map_err(|e| format!("序列化待确认动作预览失败：{e}"))?;
        let id = action
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| new_id("p"));
        conn.execute(
            "INSERT INTO ai_pending_actions
               (id, account_id, conversation_id, tool, args, preview, status, result, created_at, resolved_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', NULL, ?7, NULL)",
            params![
                id,
                account_id,
                action.conversation_id,
                action.tool,
                args,
                preview,
                now_millis(),
            ],
        )
        .map_err(|e| format!("创建 AI 待确认动作失败：{e}"))?;
        read_pending(&conn, account_id, &id)?
            .ok_or_else(|| "读取新建 AI 待确认动作失败".to_string())
    }

    pub fn pending_list(
        &self,
        account_id: &str,
        conversation_id: &str,
    ) -> Result<Vec<PendingAction>, String> {
        let conn = self.conn()?;
        ensure_conversation(&conn, account_id, conversation_id)?;
        let mut statement = conn
            .prepare(
                "SELECT id, account_id, conversation_id, tool, args, preview,
                        status, result, created_at, resolved_at
                   FROM ai_pending_actions
                  WHERE account_id = ?1 AND conversation_id = ?2
                  ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| format!("准备读取 AI 待确认动作失败：{e}"))?;
        statement
            .query_map(params![account_id, conversation_id], pending_from_row)
            .map_err(|e| format!("读取 AI 待确认动作失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取 AI 待确认动作失败：{e}"))
    }

    pub fn pending_claim(
        &self,
        account_id: &str,
        id: &str,
    ) -> Result<Option<PendingAction>, String> {
        let conn = self.conn()?;
        // 这条原子 UPDATE 是防双击重复执行的唯一领取点。
        let changed = conn
            .execute(
                "UPDATE ai_pending_actions SET status = 'executing'
                  WHERE id = ?1 AND account_id = ?2 AND status = 'pending'",
                params![id, account_id],
            )
            .map_err(|e| format!("领取 AI 待确认动作失败：{e}"))?;
        if changed != 1 {
            return Ok(None);
        }
        read_pending(&conn, account_id, id)
    }

    pub fn pending_resolve(
        &self,
        account_id: &str,
        id: &str,
        status: &str,
        result: Option<&str>,
    ) -> Result<Option<PendingAction>, String> {
        if !matches!(status, "done" | "failed" | "cancelled") {
            return Err("AI 待确认动作终态只允许 done/failed/cancelled".into());
        }
        let conn = self.conn()?;
        // 非法迁移与不存在统一返回 None：调用方据此停止，不覆盖已完成的实际结果。
        let changed = conn
            .execute(
                "UPDATE ai_pending_actions SET status = ?3, result = ?4, resolved_at = ?5
                  WHERE id = ?1 AND account_id = ?2
                    AND ((status = 'executing' AND ?3 IN ('done', 'failed'))
                      OR (status = 'pending' AND ?3 = 'cancelled'))",
                params![id, account_id, status, result, now_millis()],
            )
            .map_err(|e| format!("结束 AI 待确认动作失败：{e}"))?;
        if changed != 1 {
            return Ok(None);
        }
        read_pending(&conn, account_id, id)
    }
}

fn default_provider_view(account_id: &str) -> AiProviderView {
    AiProviderView {
        account_id: account_id.to_string(),
        provider: "deepseek".into(),
        base_url: "https://api.deepseek.com".into(),
        model: "deepseek-chat".into(),
        enabled: false,
        has_key: false,
        key_tail: String::new(),
        temperature: None,
        max_tokens: None,
        supports_tools: None,
        updated_at: 0,
    }
}

fn read_provider(
    conn: &Connection,
    account_id: &str,
) -> Result<Option<(ProviderConfig, bool, i64)>, String> {
    conn.query_row(
        "SELECT provider, base_url, model, api_key, temperature, max_tokens, enabled,
                updated_at, supports_tools
           FROM ai_provider WHERE account_id = ?1",
        params![account_id],
        |row| {
            Ok((
                ProviderConfig {
                    provider: row.get(0)?,
                    base_url: row.get(1)?,
                    model: row.get(2)?,
                    api_key: row.get(3)?,
                    temperature: row.get(4)?,
                    max_tokens: row.get(5)?,
                    supports_tools: row.get::<_, Option<i64>>(8)?.map(|value| value != 0),
                },
                row.get::<_, i64>(6)? != 0,
                row.get(7)?,
            ))
        },
    )
    .optional()
    .map_err(|e| format!("读取 AI Provider 配置失败：{e}"))
}

fn ensure_conversation(
    conn: &Connection,
    account_id: &str,
    conversation_id: &str,
) -> Result<(), String> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM ai_conversations WHERE account_id = ?1 AND id = ?2",
            params![account_id, conversation_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(|e| format!("校验 AI 会话归属失败：{e}"))?
        .is_some();
    if exists {
        Ok(())
    } else {
        Err("AI 会话不存在或不属于当前账号".into())
    }
}

fn conversation_from_row(row: &Row<'_>) -> rusqlite::Result<AiConversation> {
    Ok(AiConversation {
        id: row.get(0)?,
        account_id: row.get(1)?,
        title: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

fn json_column(text: &str, column: usize) -> rusqlite::Result<Value> {
    serde_json::from_str(text).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn message_from_row(row: &Row<'_>) -> rusqlite::Result<AiStoredMessage> {
    let tool_calls: Option<String> = row.get(4)?;
    Ok(AiStoredMessage {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        role: row.get(2)?,
        content: row.get(3)?,
        tool_calls: tool_calls
            .as_deref()
            .map(|text| json_column(text, 4))
            .transpose()?,
        tool_call_id: row.get(5)?,
        tool_name: row.get(6)?,
        status: row.get(7)?,
        created_at: row.get(8)?,
    })
}

fn pending_from_row(row: &Row<'_>) -> rusqlite::Result<PendingAction> {
    let args: String = row.get(4)?;
    let preview: String = row.get(5)?;
    Ok(PendingAction {
        id: row.get(0)?,
        account_id: row.get(1)?,
        conversation_id: row.get(2)?,
        tool: row.get(3)?,
        args: json_column(&args, 4)?,
        preview: json_column(&preview, 5)?,
        status: row.get(6)?,
        result: row.get(7)?,
        created_at: row.get(8)?,
        resolved_at: row.get(9)?,
    })
}

fn read_message_for_account(
    conn: &Connection,
    account_id: &str,
    id: &str,
) -> Result<Option<AiStoredMessage>, String> {
    conn.query_row(
        "SELECT m.id, m.conversation_id, m.role, m.content, m.tool_calls,
                m.tool_call_id, m.tool_name, m.status, m.created_at
           FROM ai_messages m
           JOIN ai_conversations c ON c.id = m.conversation_id
          WHERE m.id = ?1 AND c.account_id = ?2",
        params![id, account_id],
        message_from_row,
    )
    .optional()
    .map_err(|e| format!("读取 AI 消息失败：{e}"))
}

fn read_pending(
    conn: &Connection,
    account_id: &str,
    id: &str,
) -> Result<Option<PendingAction>, String> {
    conn.query_row(
        "SELECT id, account_id, conversation_id, tool, args, preview,
                status, result, created_at, resolved_at
           FROM ai_pending_actions WHERE account_id = ?1 AND id = ?2",
        params![account_id, id],
        pending_from_row,
    )
    .optional()
    .map_err(|e| format!("读取 AI 待确认动作失败：{e}"))
}

fn prune_conversations(conn: &Connection, account_id: &str) -> Result<(), String> {
    const OLD: &str = "SELECT id FROM ai_conversations WHERE account_id = ?1
                        ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET 100";
    conn.execute(
        &format!("DELETE FROM ai_messages WHERE conversation_id IN ({OLD})"),
        params![account_id],
    )
    .map_err(|e| format!("淘汰旧 AI 消息失败：{e}"))?;
    conn.execute(
        &format!("DELETE FROM ai_pending_actions WHERE conversation_id IN ({OLD})"),
        params![account_id],
    )
    .map_err(|e| format!("淘汰旧 AI 待确认动作失败：{e}"))?;
    conn.execute(
        &format!("DELETE FROM ai_conversations WHERE id IN ({OLD})"),
        params![account_id],
    )
    .map_err(|e| format!("淘汰旧 AI 会话失败：{e}"))?;
    Ok(())
}

fn migrate(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "BEGIN;
         CREATE TABLE IF NOT EXISTS ai_conversations (
           id TEXT PRIMARY KEY,
           account_id TEXT NOT NULL,
           title TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_ai_conv_account
           ON ai_conversations(account_id, updated_at DESC);
         CREATE TABLE IF NOT EXISTS ai_messages (
           id TEXT PRIMARY KEY,
           conversation_id TEXT NOT NULL,
           role TEXT NOT NULL,
           content TEXT NOT NULL DEFAULT '',
           tool_calls TEXT,
           tool_call_id TEXT,
           tool_name TEXT,
           status TEXT NOT NULL DEFAULT 'done',
           created_at INTEGER NOT NULL,
           FOREIGN KEY(conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE
         );
         CREATE INDEX IF NOT EXISTS idx_ai_msg_conv
           ON ai_messages(conversation_id, created_at);
         CREATE TABLE IF NOT EXISTS ai_pending_actions (
           id TEXT PRIMARY KEY,
           account_id TEXT NOT NULL,
           conversation_id TEXT NOT NULL,
           tool TEXT NOT NULL,
           args TEXT NOT NULL,
           preview TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'pending',
           result TEXT,
           created_at INTEGER NOT NULL,
           resolved_at INTEGER,
           FOREIGN KEY(conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE
         );
         CREATE INDEX IF NOT EXISTS idx_ai_pending_conv
           ON ai_pending_actions(account_id, conversation_id, created_at);
         CREATE TABLE IF NOT EXISTS ai_provider (
           account_id TEXT PRIMARY KEY,
           provider TEXT NOT NULL,
           base_url TEXT NOT NULL,
           model TEXT NOT NULL,
           api_key TEXT NOT NULL DEFAULT '',
           enabled INTEGER NOT NULL DEFAULT 0,
           temperature REAL,
           max_tokens INTEGER,
           supports_tools INTEGER,
           updated_at INTEGER NOT NULL
         );
         PRAGMA user_version = 1;
         COMMIT;",
    )
    .map_err(|e| format!("迁移 AI 数据库失败：{e}"))?;
    // 老库没有 supports_tools：CREATE TABLE IF NOT EXISTS 不会补列，这里幂等迁移。
    let mut has_supports_tools = false;
    {
        let mut statement = conn
            .prepare("PRAGMA table_info(ai_provider)")
            .map_err(|e| format!("读取 AI Provider 表结构失败：{e}"))?;
        let columns = statement
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| format!("读取 AI Provider 列失败：{e}"))?;
        for column in columns {
            if column.map_err(|e| format!("读取 AI Provider 列失败：{e}"))? == "supports_tools" {
                has_supports_tools = true;
                break;
            }
        }
    }
    if !has_supports_tools {
        conn.execute("ALTER TABLE ai_provider ADD COLUMN supports_tools INTEGER", [])
            .map_err(|e| format!("补充 AI Provider 工具调用字段失败：{e}"))?;
    }
    Ok(())
}

/* ---------------- Tauri commands ---------------- */

#[tauri::command]
pub fn ai_provider_get(
    db: State<'_, AiDb>,
    account_id: String,
) -> Result<AiProviderView, String> {
    db.provider_get(&account_id)
}

#[tauri::command]
pub fn ai_provider_save(
    db: State<'_, AiDb>,
    account_id: String,
    input: AiProviderInput,
    api_key: Option<String>,
    clear_key: Option<bool>,
) -> Result<AiProviderView, String> {
    db.provider_save(
        &account_id,
        &input,
        api_key.as_deref(),
        clear_key.unwrap_or(false),
    )
}

#[tauri::command]
pub fn ai_conv_list(
    db: State<'_, AiDb>,
    account_id: String,
) -> Result<Vec<AiConversation>, String> {
    db.conversation_list(&account_id)
}

#[tauri::command]
pub fn ai_conv_create(
    db: State<'_, AiDb>,
    account_id: String,
    title: String,
) -> Result<AiConversation, String> {
    db.conversation_create(&account_id, &title)
}

#[tauri::command]
pub fn ai_conv_rename(
    db: State<'_, AiDb>,
    account_id: String,
    id: String,
    title: String,
) -> Result<(), String> {
    db.conversation_rename(&account_id, &id, &title)
}

#[tauri::command]
pub fn ai_conv_delete(
    db: State<'_, AiDb>,
    account_id: String,
    id: String,
) -> Result<(), String> {
    db.conversation_delete(&account_id, &id)
}

#[tauri::command]
pub fn ai_conv_clear(db: State<'_, AiDb>, account_id: String) -> Result<(), String> {
    db.conversation_clear(&account_id)
}

#[tauri::command]
pub fn ai_msg_list(
    db: State<'_, AiDb>,
    account_id: String,
    conversation_id: String,
) -> Result<Vec<AiStoredMessage>, String> {
    db.message_list(&account_id, &conversation_id)
}

#[tauri::command]
pub fn ai_msg_append(
    db: State<'_, AiDb>,
    account_id: String,
    conversation_id: String,
    message: AiMessageInput,
) -> Result<AiStoredMessage, String> {
    db.message_append(&account_id, &conversation_id, &message)
}

#[tauri::command]
pub fn ai_msg_update(
    db: State<'_, AiDb>,
    account_id: String,
    id: String,
    patch: AiMessagePatch,
) -> Result<(), String> {
    db.message_update(&account_id, &id, &patch)
}

#[tauri::command]
pub fn ai_pending_create(
    db: State<'_, AiDb>,
    account_id: String,
    action: PendingActionInput,
) -> Result<PendingAction, String> {
    db.pending_create(&account_id, &action)
}

#[tauri::command]
pub fn ai_pending_list(
    db: State<'_, AiDb>,
    account_id: String,
    conversation_id: String,
) -> Result<Vec<PendingAction>, String> {
    db.pending_list(&account_id, &conversation_id)
}

#[tauri::command]
pub fn ai_pending_claim(
    db: State<'_, AiDb>,
    account_id: String,
    id: String,
) -> Result<Option<PendingAction>, String> {
    db.pending_claim(&account_id, &id)
}

#[tauri::command]
pub fn ai_pending_resolve(
    db: State<'_, AiDb>,
    account_id: String,
    id: String,
    status: String,
    result: Option<String>,
) -> Result<Option<PendingAction>, String> {
    db.pending_resolve(&account_id, &id, &status, result.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message(id: &str, content: &str, created_at: i64) -> AiMessageInput {
        AiMessageInput {
            id: id.into(),
            role: "user".into(),
            content: content.into(),
            tool_calls: Some(json!([{"id": "call-1", "type": "function"}])),
            tool_call_id: None,
            tool_name: None,
            status: "done".into(),
            created_at: Some(created_at),
        }
    }

    #[test]
    fn provider_key_is_never_exposed_and_save_semantics_work() {
        let db = AiDb::in_memory().unwrap();
        let input = AiProviderInput {
            provider: "custom".into(),
            base_url: "https://example.test".into(),
            model: "m".into(),
            enabled: true,
            temperature: Some(0.2),
            max_tokens: Some(100),
        };
        let view = db.provider_save("a", &input, Some("secret-1234"), false).unwrap();
        assert!(view.has_key);
        assert_eq!(view.key_tail, "1234");
        let json = serde_json::to_string(&view).unwrap();
        assert!(!json.contains("secret-1234"));
        let view = db.provider_save("a", &input, Some("  "), false).unwrap();
        assert_eq!(view.key_tail, "1234");
        let view = db.provider_save("a", &input, None, true).unwrap();
        assert!(!view.has_key);
        assert_eq!(view.key_tail, "");
    }

    #[test]
    fn tools_support_flag_roundtrips_and_survives_provider_save() {
        let db = AiDb::in_memory().unwrap();
        let input = AiProviderInput {
            provider: "deepseek".into(),
            base_url: "https://api.deepseek.com".into(),
            model: "deepseek-chat".into(),
            enabled: true,
            temperature: None,
            max_tokens: None,
        };
        db.provider_save("a", &input, Some("secret-1234"), false)
            .unwrap();
        assert_eq!(db.provider_get("a").unwrap().supports_tools, None);
        db.set_supports_tools("a", Some(false)).unwrap();
        assert_eq!(db.provider_get("a").unwrap().supports_tools, Some(false));
        // 保存普通字段不能把测试探测结果覆盖掉。
        db.provider_save("a", &input, None, false).unwrap();
        assert_eq!(db.provider_get("a").unwrap().supports_tools, Some(false));
        db.set_supports_tools("a", Some(true)).unwrap();
        assert_eq!(db.provider_get("a").unwrap().supports_tools, Some(true));
    }

    #[test]
    fn messages_round_trip_json_and_enforce_account_ownership() {
        let db = AiDb::in_memory().unwrap();
        let conversation = db.conversation_create("a", "测试").unwrap();
        db.message_append("a", &conversation.id, &message("m1", "你好", 1))
            .unwrap();
        let messages = db.message_list("a", &conversation.id).unwrap();
        assert_eq!(messages[0].tool_calls, Some(json!([{"id": "call-1", "type": "function"}])));
        assert!(db.message_list("b", &conversation.id).is_err());
        assert!(db
            .message_append("b", &conversation.id, &message("m2", "越权", 2))
            .is_err());
        db.message_update(
            "a",
            "m1",
            &AiMessagePatch {
                content: Some("更新".into()),
                tool_calls: Some(None),
                status: Some("cancelled".into()),
                tool_call_id: None,
                tool_name: None,
            },
        )
        .unwrap();
        let messages = db.message_list("a", &conversation.id).unwrap();
        assert_eq!(messages[0].content, "更新");
        assert_eq!(messages[0].tool_calls, None);
        assert_eq!(messages[0].status, "cancelled");
    }

    #[test]
    fn pending_claim_is_idempotent_and_transitions_are_strict() {
        let db = AiDb::in_memory().unwrap();
        let conversation = db.conversation_create("a", "测试").unwrap();
        let input = PendingActionInput {
            id: Some("p1".into()),
            conversation_id: conversation.id.clone(),
            tool: "send_message".into(),
            args: json!({"text": "你好"}),
            preview: json!({"title": "发送消息", "fields": [], "risk": "normal"}),
        };
        let action = db.pending_create("a", &input).unwrap();
        assert_eq!(action.args, json!({"text": "你好"}));
        assert_eq!(action.status, "pending");
        assert!(db.pending_resolve("a", "p1", "done", None).unwrap().is_none());
        assert_eq!(db.pending_claim("a", "p1").unwrap().unwrap().status, "executing");
        assert!(db.pending_claim("a", "p1").unwrap().is_none());
        assert!(db.pending_claim("b", "p1").unwrap().is_none());
        let done = db.pending_resolve("a", "p1", "done", Some("成功")).unwrap().unwrap();
        assert_eq!(done.status, "done");
        assert_eq!(done.result.as_deref(), Some("成功"));
        assert!(done.resolved_at.is_some());
        assert!(db.pending_resolve("a", "p1", "failed", None).unwrap().is_none());
    }

    #[test]
    fn clear_keeps_provider_and_cascade_delete_removes_children() {
        let db = AiDb::in_memory().unwrap();
        let input = AiProviderInput {
            provider: "deepseek".into(),
            base_url: "https://api.deepseek.com".into(),
            model: "deepseek-chat".into(),
            enabled: true,
            temperature: None,
            max_tokens: None,
        };
        db.provider_save("a", &input, Some("key"), false).unwrap();
        let conversation = db.conversation_create("a", "测试").unwrap();
        db.message_append("a", &conversation.id, &message("m1", "你好", 1))
            .unwrap();
        db.pending_create(
            "a",
            &PendingActionInput {
                id: None,
                conversation_id: conversation.id.clone(),
                tool: "send_message".into(),
                args: json!({}),
                preview: json!({}),
            },
        )
        .unwrap();
        db.conversation_clear("a").unwrap();
        assert!(db.conversation_list("a").unwrap().is_empty());
        assert!(db.provider_get("a").unwrap().has_key);
    }
}
