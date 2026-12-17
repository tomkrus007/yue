//! 独立日程提醒窗口。
//!
//! 每个到点的日程实例都会打开一个独立 Tauri 窗口（不同日程窗口不同），窗口内容与
//! 操作按钮由前端渲染；提醒数据不塞进 URL，先暂存在本模块，窗口按自己的标签取回。
//! 窗口里的「取消提醒 / 推迟提醒」通过前端事件通知主窗口，主窗口负责更新提醒状态。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// 一个提醒窗口要展示的内容。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderSeed {
    /// 主窗口用来定位本次提醒记录（账号 + href + 开始时间）。
    pub id: String,
    pub summary: String,
    pub when_text: String,
    pub range_text: String,
    #[serde(default)]
    pub location: String,
    /// 可选的推迟分钟数（已按设置里的提前时间过滤）。
    #[serde(default)]
    pub snooze_options: Vec<u32>,
    #[serde(default)]
    pub lead_minutes: u32,
    #[serde(default)]
    pub href: String,
    #[serde(default)]
    pub start_at: i64,
    #[serde(default)]
    pub collection: String,
}

/// 各提醒窗口的展示内容，窗口加载后取走；窗口销毁时清掉。
#[derive(Default)]
pub struct CalendarReminderWindows {
    seeds: Mutex<HashMap<String, ReminderSeed>>,
    next_id: AtomicU64,
}

impl CalendarReminderWindows {
    pub fn forget(&self, label: &str) {
        if let Ok(mut seeds) = self.seeds.lock() {
            seeds.remove(label);
        }
    }
}

fn short_title(summary: &str) -> String {
    let trimmed = summary.trim();
    if trimmed.is_empty() {
        return "日程提醒".to_string();
    }
    let mut chars = trimmed.chars();
    let short: String = chars.by_ref().take(24).collect();
    if chars.next().is_some() {
        format!("日程提醒：{short}…")
    } else {
        format!("日程提醒：{short}")
    }
}

/// 打开一个独立的日程提醒窗口。每次调用生成独立标签，不同日程互不覆盖。
///
/// 必须 async：Tauri 的同步命令在主线程执行，而建窗要投递到事件循环再等结果，
/// 在主线程上等会死锁（同 `mail_compose_open` / `image_preview_open`）。
#[tauri::command]
pub async fn calendar_reminder_open(
    app: AppHandle,
    state: State<'_, CalendarReminderWindows>,
    seed: ReminderSeed,
) -> Result<String, String> {
    let label = format!(
        "calendar-reminder-{}",
        state.next_id.fetch_add(1, Ordering::Relaxed)
    );
    {
        let mut seeds = state
            .seeds
            .lock()
            .map_err(|_| "日程提醒状态异常".to_string())?;
        seeds.insert(label.clone(), seed.clone());
    }

    let builder = WebviewWindowBuilder::new(
        &app,
        &label,
        // 复用主前端的 hash 路由：dev 与安装包下都能解析到同一份 SPA
        WebviewUrl::App("index.html#/reminder".into()),
    )
    .title(short_title(&seed.summary))
    .inner_size(420.0, 340.0)
    .min_inner_size(360.0, 280.0)
    .resizable(false)
    .center();

    match builder.build() {
        Ok(window) => {
            // 主窗口可能被隐藏或整个应用被 ⌘H：把应用和提醒窗口带到前台。
            #[cfg(target_os = "macos")]
            let _ = app.show();
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            Ok(label)
        }
        Err(error) => {
            state.forget(&label);
            Err(format!("打开日程提醒窗口失败：{error}"))
        }
    }
}

/// 提醒窗口加载后取自己的展示内容（窗口重载也能取到）。
#[tauri::command]
pub fn calendar_reminder_seed(
    window: WebviewWindow,
    state: State<'_, CalendarReminderWindows>,
) -> Option<ReminderSeed> {
    state.seeds.lock().ok()?.get(window.label()).cloned()
}

/// 提醒窗口操作完/点关闭时销毁窗口，省掉 window 插件的 destroy 权限。
#[tauri::command]
pub async fn calendar_reminder_close(window: WebviewWindow) -> Result<(), String> {
    window
        .destroy()
        .map_err(|error| format!("关闭日程提醒窗口失败：{error}"))
}
