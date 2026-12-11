//! 独立图片预览窗口。
//!
//! 图片原来在主窗口里全屏模态预览，看大图时 IM 完全没法操作。现在点图片开一个
//! 独立窗口：WebView 上下文独立，主窗口照常聊天。预览窗口只保留一个，重复点图
//! 时更新暂存内容并通知窗口重新取，不会开出一堆窗口。
//!
//! 图片元数据（可能来自合并转发的多张图）不塞进 URL，先存进本模块的 `seed`，
//! 窗口加载后按自己取回；这样不依赖各平台 WebView 之间是否共享 localStorage。

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

/// 预览窗口标签固定：同一个预览窗口重复使用。
const LABEL: &str = "image-preview";
/// 复用窗口时通知前端重新取 `seed`（前端见 `src/services/previewWindow.ts`）。
const REFRESH_EVENT: &str = "image-preview:refresh";

/// 当前预览窗口要显示的内容，由前端组装后原样存在这里。
#[derive(Default)]
pub struct PreviewWindows {
    seed: Mutex<Option<serde_json::Value>>,
}

impl PreviewWindows {
    pub fn forget(&self) {
        if let Ok(mut seed) = self.seed.lock() {
            *seed = None;
        }
    }
}

/// 打开（或复用）图片预览窗口。
///
/// 必须 async：Tauri 的同步命令在主线程执行，而建窗要投递到事件循环再等结果，
/// 在主线程上等会死锁（同 `app_window` / `oab` / `mail_compose_open` 的开窗命令）。
#[tauri::command]
pub async fn image_preview_open(
    app: AppHandle,
    state: State<'_, PreviewWindows>,
    title: String,
    seed: serde_json::Value,
) -> Result<(), String> {
    let changed = match state.seed.lock() {
        Ok(mut slot) => {
            let changed = slot.as_ref() != Some(&seed);
            *slot = Some(seed);
            changed
        }
        Err(_) => return Err("图片预览状态异常".to_string()),
    };

    // 已有窗口：更新标题与暂存内容后让它自己重新取，避免重复建窗。
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.set_title(&title);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        // 内容没变（比如再点同一张图）就不要重置窗口里的缩放与旋转
        if changed {
            let _ = app.emit_to(LABEL, REFRESH_EVENT, ());
        }
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(
        &app,
        LABEL,
        // 复用主前端的 hash 路由：dev 与安装包下都能解析到同一份 SPA
        WebviewUrl::App("index.html#/preview".into()),
    )
    .title(title)
    .inner_size(1080.0, 760.0)
    .min_inner_size(360.0, 300.0)
    .center();

    // 工具栏自己画在顶部，标题栏并进去（与主窗口一致）；其它平台保留系统标题栏。
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(14.0, 18.0));

    match builder.build() {
        Ok(window) => {
            let _ = window.set_focus();
            Ok(())
        }
        Err(error) => {
            // 连点图片时另一次调用可能已经把窗口建好，别把它的内容清掉。
            if app.get_webview_window(LABEL).is_some() {
                return Ok(());
            }
            state.forget();
            Err(format!("打开图片预览窗口失败：{error}"))
        }
    }
}

/// 预览窗口加载后取要显示的内容（窗口重载也能取到）。
#[tauri::command]
pub fn image_preview_seed(state: State<'_, PreviewWindows>) -> Option<serde_json::Value> {
    state.seed.lock().ok()?.clone()
}

/// 保存图片预览里的 data URL（头像等只有主窗口 blob 地址的图片）。
/// 走系统另存为对话框，用户取消返回 `None`；网络图片不在这里走，统一落下载目录。
#[tauri::command]
pub async fn save_data_url(
    app: tauri::AppHandle,
    data_url: String,
    name: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    // 只认 base64 的 data URL：`data:image/png;base64,xxxx`
    let (meta, payload) = data_url
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(','))
        .ok_or("图片数据格式无效")?;
    if !meta.contains(";base64") {
        return Err("图片数据格式无效".into());
    }
    let bytes = base64_decode(payload).ok_or("图片数据解码失败")?;
    if bytes.is_empty() {
        return Err("图片内容为空".into());
    }
    let extension = meta
        .strip_suffix(";base64")
        .and_then(|mime| mime.rsplit('/').next())
        .filter(|ext| ext.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("png");
    let suggested = if name.trim().is_empty() {
        format!("图片.{extension}")
    } else {
        name
    };
    let picked = app
        .dialog()
        .file()
        .set_file_name(&suggested)
        .blocking_save_file();
    let Some(target) = picked else { return Ok(None) };
    let path = target.into_path().map_err(|error| format!("保存路径无效：{error}"))?;
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|_| "无法写入文件".to_string())?;
    Ok(Some(path.to_string_lossy().to_string()))
}

/// 标准字母表 base64 解码（不引入新依赖；data URL 不会带 url-safe 字符）。
fn base64_decode(input: &str) -> Option<Vec<u8>> {
    fn value(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|c| !c.is_ascii_whitespace() && *c != b'=')
        .collect();
    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for chunk in cleaned.chunks(4) {
        let mut buffer = 0u32;
        for (i, byte) in chunk.iter().enumerate() {
            buffer |= u32::from(value(*byte)?) << (18 - 6 * i);
        }
        let decoded = [(buffer >> 16) as u8, (buffer >> 8) as u8, buffer as u8];
        out.extend_from_slice(&decoded[..chunk.len() - 1]);
    }
    Some(out)
}

/// 关窗走 Rust：省掉 window 插件的 destroy 权限。同样用 async，避免在主线程上等销毁消息。
#[tauri::command]
pub async fn image_preview_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .destroy()
        .map_err(|error| format!("关闭图片预览窗口失败：{error}"))
}
