//! 独立写信窗口。
//!
//! 写信原来是主窗口里的模态弹窗，收发信期间主窗口被挡住，IM 也没法操作。
//! 现在每次写信都开一个独立窗口：WebView 上下文独立，主窗口完全不受影响，
//! 还能同时写几封。
//!
//! 预填内容（回复/转发的引用正文可能很长）不塞进 URL，而是先存进本模块的
//! `HashMap<窗口标签, ComposeSeed>`，窗口加载后按自己的标签取回；这样不依赖
//! 各平台 WebView 之间是否共享 localStorage。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::mail::MailAccount;

/// 写信窗口的预填内容。
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposeSeed {
    /// 窗口标题：写信 / 编辑草稿 / 回复 / 转发。
    pub title: String,
    pub account: MailAccount,
    /// 当前账号签名（HTML，可带内嵌图片）；写信窗口用它判断正文是不是「只剩签名」。
    pub signature_html: String,
    pub draft_id: String,
    pub to: String,
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    pub subject: String,
    /// HTML 源码；`html` 为 false 时按纯文本处理（旧草稿）。
    pub body: String,
    #[serde(default)]
    pub html: bool,
    pub attachments: Vec<String>,
    pub in_reply_to: String,
    pub references: Vec<String>,
    /// 草稿更新时间等提示文案。
    pub saved_hint: String,
}

/// 各写信窗口的预填内容，窗口加载后取走；窗口销毁时清掉。
#[derive(Default)]
pub struct ComposeWindows {
    seeds: Mutex<HashMap<String, ComposeSeed>>,
    /// 窗口标签 → 正在编辑的草稿 id。新写信窗口第一次自动保存才有草稿 id，
    /// 之后主窗口再点这封草稿时要能认出「已经有窗口在编」，不能开出第二个。
    drafts: Mutex<HashMap<String, String>>,
    next_id: AtomicU64,
}

impl ComposeWindows {
    pub fn forget(&self, label: &str) {
        if let Ok(mut seeds) = self.seeds.lock() {
            seeds.remove(label);
        }
        if let Ok(mut drafts) = self.drafts.lock() {
            drafts.remove(label);
        }
    }

    /// 某封草稿当前在哪个窗口里编（没有就是 None）。
    fn window_of_draft(&self, draft_id: &str) -> Option<String> {
        let drafts = self.drafts.lock().ok()?;
        drafts
            .iter()
            .find(|(_, id)| id.as_str() == draft_id)
            .map(|(label, _)| label.clone())
    }
}


/// 窗口标签只允许 Tauri 认可的字符；编辑同一封草稿时前端会传同一个标签。
fn sanitize_label(raw: &str) -> String {
    let label: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '/'))
        .take(64)
        .collect();
    if label.is_empty() {
        "mail-compose".to_string()
    } else {
        label
    }
}

/// 打开写信窗口。标签已存在时只聚焦：同一封草稿不会开出两个编辑窗口。
///
/// 必须 async：Tauri 的同步命令在主线程执行，而建窗要投递到事件循环再等结果，
/// 在主线程上等会死锁（同 `app_window` / `oab` 的开窗命令）。
#[tauri::command]
pub async fn mail_compose_open(
    app: AppHandle,
    state: State<'_, ComposeWindows>,
    label: Option<String>,
    seed: ComposeSeed,
) -> Result<String, String> {
    let label = match label.filter(|value| !value.trim().is_empty()) {
        Some(value) => sanitize_label(&value),
        None => format!("mail-compose-{}", state.next_id.fetch_add(1, Ordering::Relaxed)),
    };
    // 同一封草稿可能已经在某个窗口里编（比如新写信窗口自动保存后才拿到草稿 id），
    // 这时只聚焦，不再开第二个窗口覆盖同一份草稿。
    if !seed.draft_id.is_empty() {
        if let Some(existing) = state.window_of_draft(&seed.draft_id) {
            if let Some(window) = app.get_webview_window(&existing) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                return Ok(existing);
            }
        }
    }
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        // 已有窗口里的编辑内容是准的，不能再被 seed 覆盖
        return Ok(label);
    }

    if let Ok(mut seeds) = state.seeds.lock() {
        seeds.insert(label.clone(), seed.clone());
    }
    if !seed.draft_id.is_empty() {
        if let Ok(mut drafts) = state.drafts.lock() {
            drafts.insert(label.clone(), seed.draft_id.clone());
        }
    }

    let built = WebviewWindowBuilder::new(
        &app,
        &label,
        // 复用主前端的 hash 路由：dev 与安装包下都能解析到同一份 SPA
        WebviewUrl::App("index.html#/compose".into()),
    )
    .title(seed.title)
    .inner_size(760.0, 680.0)
    .min_inner_size(560.0, 420.0)
    .center()
    .build();

    match built {
        Ok(window) => {
            let _ = window.set_focus();
            Ok(label)
        }
        Err(error) => {
            state.forget(&label);
            Err(format!("打开写信窗口失败：{error}"))
        }
    }
}

/// 写信窗口加载后取自己的预填内容（窗口重载也能取到）。
#[tauri::command]
pub fn mail_compose_seed(
    window: WebviewWindow,
    state: State<'_, ComposeWindows>,
) -> Option<ComposeSeed> {
    state.seeds.lock().ok()?.get(window.label()).cloned()
}

/// 窗口第一次自动保存拿到草稿 id（或草稿 id 变了）后登记，供主窗口复用窗口用。
#[tauri::command]
pub fn mail_compose_bind_draft(
    window: WebviewWindow,
    state: State<'_, ComposeWindows>,
    draft_id: String,
) -> Result<(), String> {
    let mut drafts = state.drafts.lock().map_err(|_| "写信窗口状态异常".to_string())?;
    if draft_id.is_empty() {
        drafts.remove(window.label());
    } else {
        drafts.insert(window.label().to_string(), draft_id);
    }
    Ok(())
}

/// 关窗走 Rust：前端先落草稿，再让这里销毁窗口，省掉 window 插件的 destroy 权限。
/// 同样用 async，避免在主线程上等销毁消息。
#[tauri::command]
pub async fn mail_compose_close(window: WebviewWindow) -> Result<(), String> {
    window
        .destroy()
        .map_err(|error| format!("关闭写信窗口失败：{error}"))
}
