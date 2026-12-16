//! 腾讯会议原生桥。
//!
//! 前端通过 `invoke` 调用这些命令；所有原生调用都投递到主线程（TMSDK 的 Qt/AppKit
//! 窗口需要主 run loop）。SDK 的回调用 C 函数指针回到 Rust，再 emit 为
//! `wemeet-event`。
//!
//! 覆盖：初始化 / 登录 / 会前主页 / 入会 / 快速会议 / 置顶 / 登出 / 释放 /
//! 响铃邀请开关，以及退出登录时清理当前账号的会议缓存。

use std::ffi::{c_char, CStr, CString};
use std::sync::OnceLock;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

type EventCb = extern "C" fn(*const c_char);

unsafe extern "C" {
    fn yx_wemeet_set_event_callback(cb: Option<EventCb>);
    fn yx_wemeet_init(
        sdk_id: *const c_char,
        sdk_token: *const c_char,
        data_path: *const c_char,
        app_name: *const c_char,
        server_host: *const c_char,
    ) -> i32;
    fn yx_wemeet_is_initialized() -> i32;
    fn yx_wemeet_is_logged_in() -> i32;
    fn yx_wemeet_refresh_token(sdk_token: *const c_char) -> i32;
    fn yx_wemeet_login(sso_url: *const c_char) -> i32;
    fn yx_wemeet_join(
        meeting_code: *const c_char,
        display_name: *const c_char,
        password: *const c_char,
        mic_on: bool,
        camera_on: bool,
        face_beauty_on: bool,
    ) -> i32;
    fn yx_wemeet_quick(window_title: *const c_char) -> i32;
    fn yx_wemeet_show_home() -> i32;
    fn yx_wemeet_bring_top() -> i32;
    fn yx_wemeet_enable_ring(enable: i32) -> i32;
    fn yx_wemeet_logout() -> i32;
    fn yx_wemeet_release();
}

static APP: OnceLock<AppHandle> = OnceLock::new();

extern "C" fn on_wemeet_event(json: *const c_char) {
    if json.is_null() {
        return;
    }
    let Ok(text) = (unsafe { CStr::from_ptr(json) }).to_str() else {
        return;
    };
    if let Some(app) = APP.get() {
        let _ = app.emit("wemeet-event", text.to_string());
    }
}

fn ensure_app(app: &AppHandle) {
    if APP.get().is_none() {
        let _ = APP.set(app.clone());
    }
}

fn cstring(value: &str) -> CString {
    CString::new(value).unwrap_or_else(|_| CString::new("").unwrap())
}

/// 会议缓存目录：`{app_cache_dir}/{uid}/wemeet_cache`，与官方
/// `cacheDataPath + Uid + "/wemeet_cache"` 一致；uid 只保留安全字符。
fn cache_dir(app: &AppHandle, user_id: &str) -> Result<std::path::PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("取应用缓存目录失败：{e}"))?;
    let safe: String = user_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    Ok(if safe.is_empty() {
        base.join("wemeet_cache")
    } else {
        base.join(safe).join("wemeet_cache")
    })
}

/// 在 Tauri 主线程执行并取回结果。
///
/// TMSDK 的窗口依赖 AppKit run loop，不能在命令线程直接调；而 `run_on_main_thread`
/// 本身不返回结果，所以用一次性 channel 把返回值带回来。
pub(crate) fn call_main<T, F>(app: &AppHandle, timeout: Duration, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(timeout)
        .map_err(|_| "等待主线程执行超时".to_string())
}

/// SDK 的同步接口用 0 表示成功；其余是 `wemeet_sdk_def.h` 里的负错误码。
fn check(rc: i32, action: &str) -> Result<(), String> {
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("{action}失败（code={rc}）"))
    }
}

/// 原生侧兜底：TMSDK 的 `meeting_code` 只接受纯数字会议号（8–15 位）。
/// 即使前端漏清洗也在这里拦住，避免把中文/多行文本传进 C++ 导致闪退。
fn normalize_meeting_code(raw: &str) -> Result<String, String> {
    let mut digits = String::new();
    for ch in raw.chars() {
        let ch = match ch {
            '\u{FF10}'..='\u{FF19}' => {
                char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch)
            }
            _ => ch,
        };
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else if ch.is_whitespace()
            || matches!(
                ch,
                '-' | '\u{FF0D}' | '\u{FE63}' | '\u{2212}' | '\u{2010}'..='\u{2015}' | '\u{200B}'..='\u{200D}' | '\u{FEFF}'
            )
        {
            continue;
        } else {
            return Err("会议号格式无效：只能包含数字、空格或短横线".to_string());
        }
    }
    if !(8..=15).contains(&digits.len()) {
        return Err("会议号格式无效：应为 8–15 位数字".to_string());
    }
    Ok(digits)
}

/// 初始化并（由调用方随后）登录。缓存目录按账号隔离。
#[tauri::command]
pub async fn wemeet_init(
    app: AppHandle,
    sdk_id: String,
    sdk_token: String,
    user_id: Option<String>,
    app_name: Option<String>,
    server_host: Option<String>,
) -> Result<(), String> {
    ensure_app(&app);
    unsafe { yx_wemeet_set_event_callback(Some(on_wemeet_event)) };

    // 组件化后框架不在链接期依赖，首次使用前显式加载；未安装时给出可操作提示。
    match crate::component::ensure_loaded(&app) {
        Ok(Some(_)) => {}
        Ok(None) => {
            return Err("会议组件未安装：请在「会议」页安装 TMSDK 组件后重试。".into());
        }
        Err(e) => return Err(format!("加载会议组件失败：{e}")),
    }

    // TMSDK 依赖 CFBundleIdentifier 与 .app 内的资源目录：裸二进制（tauri dev 的
    // target/debug/YX）调用 Initialize 会直接 SIGSEGV。这里提前挡住并给出可读提示。
    // 只对 macOS 检查：其它平台本来就没有组件，走下面的「未安装」分支。
    if cfg!(target_os = "macos") {
        let exe = std::env::current_exe().unwrap_or_default();
        if !exe.to_string_lossy().contains(".app/Contents/MacOS/") {
            return Err(
                "TMSDK 只能在 .app 包内初始化（需要 CFBundleIdentifier）。\
                 请改用 `pnpm tauri build --debug` 生成并运行 YX.app，不要用 `pnpm tauri dev`。"
                    .into(),
            );
        }
    }

    let dir = cache_dir(&app, user_id.as_deref().unwrap_or(""))?
        .to_string_lossy()
        .to_string();

    let sdk_id = cstring(&sdk_id);
    let sdk_token = cstring(&sdk_token);
    let dir = cstring(&dir);
    let name = cstring(app_name.as_deref().unwrap_or("网络会议"));
    let host = cstring(server_host.as_deref().unwrap_or(""));

    let rc = call_main(&app, Duration::from_secs(10), move || unsafe {
        yx_wemeet_init(
            sdk_id.as_ptr(),
            sdk_token.as_ptr(),
            dir.as_ptr(),
            name.as_ptr(),
            host.as_ptr(),
        )
    })?;
    check(rc, "初始化")
}

#[tauri::command]
pub async fn wemeet_status(app: AppHandle) -> Result<bool, String> {
    let initialized = call_main(&app, Duration::from_secs(2), || unsafe {
        yx_wemeet_is_initialized() == 1
    })?;
    Ok(initialized)
}

#[tauri::command]
pub async fn wemeet_is_logged_in(app: AppHandle) -> Result<bool, String> {
    let logged_in = call_main(&app, Duration::from_secs(2), || unsafe {
        yx_wemeet_is_logged_in() == 1
    })?;
    Ok(logged_in)
}

#[tauri::command]
pub async fn wemeet_refresh_token(app: AppHandle, sdk_token: String) -> Result<(), String> {
    let token = cstring(&sdk_token);
    let rc = call_main(&app, Duration::from_secs(5), move || unsafe {
        yx_wemeet_refresh_token(token.as_ptr())
    })?;
    check(rc, "刷新 SDK Token")
}

#[tauri::command]
pub async fn wemeet_login(app: AppHandle, sso_url: String) -> Result<(), String> {
    let sso_url = cstring(&sso_url);
    let rc = call_main(&app, Duration::from_secs(5), move || unsafe {
        yx_wemeet_login(sso_url.as_ptr())
    })?;
    check(rc, "登录")
}

#[tauri::command]
pub async fn wemeet_join(
    app: AppHandle,
    meeting_code: String,
    display_name: Option<String>,
    password: Option<String>,
    mic_on: Option<bool>,
    camera_on: Option<bool>,
    face_beauty_on: Option<bool>,
) -> Result<(), String> {
    let normalized = normalize_meeting_code(&meeting_code)?;
    let code = cstring(&normalized);
    let name = cstring(display_name.as_deref().unwrap_or(""));
    let pwd = cstring(password.as_deref().unwrap_or(""));
    let mic = mic_on.unwrap_or(false);
    let cam = camera_on.unwrap_or(false);
    let beauty = face_beauty_on.unwrap_or(false);
    let rc = call_main(&app, Duration::from_secs(5), move || unsafe {
        yx_wemeet_join(code.as_ptr(), name.as_ptr(), pwd.as_ptr(), mic, cam, beauty)
    })?;
    check(rc, "加入会议")
}

#[tauri::command]
pub async fn wemeet_quick(app: AppHandle, window_title: Option<String>) -> Result<(), String> {
    let title = cstring(window_title.as_deref().unwrap_or(""));
    let rc = call_main(&app, Duration::from_secs(5), move || unsafe {
        yx_wemeet_quick(title.as_ptr())
    })?;
    check(rc, "发起会议")
}

#[tauri::command]
pub async fn wemeet_show_home(app: AppHandle) -> Result<(), String> {
    let rc = call_main(&app, Duration::from_secs(5), || unsafe { yx_wemeet_show_home() })?;
    check(rc, "打开会前界面")
}

#[tauri::command]
pub async fn wemeet_bring_top(app: AppHandle) -> Result<(), String> {
    let rc = call_main(&app, Duration::from_secs(5), || unsafe { yx_wemeet_bring_top() })?;
    check(rc, "置顶会议窗口")
}

/// 让 SDK 自己弹响铃接听窗口。默认开启；关掉后只能通过 IM 邀请消息入会。
#[tauri::command]
pub async fn wemeet_enable_ring(app: AppHandle, enabled: bool) -> Result<(), String> {
    let rc = call_main(&app, Duration::from_secs(5), move || unsafe {
        yx_wemeet_enable_ring(enabled as i32)
    })?;
    check(rc, if enabled { "开启响铃邀请" } else { "关闭响铃邀请" })
}

/// 退出登录后清理当前账号的会议缓存（与官方 `cleanWeMeetCache` 对齐）。
#[tauri::command]
pub async fn wemeet_purge_cache(app: AppHandle, user_id: String) -> Result<(), String> {
    let dir = cache_dir(&app, &user_id)?;
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("清理会议缓存失败：{e}")),
    }
}

#[tauri::command]
pub async fn wemeet_logout(app: AppHandle) -> Result<(), String> {
    let rc = call_main(&app, Duration::from_secs(5), || unsafe { yx_wemeet_logout() })?;
    check(rc, "登出")
}

#[tauri::command]
pub async fn wemeet_release(app: AppHandle) -> Result<(), String> {
    call_main(&app, Duration::from_secs(10), || unsafe {
        yx_wemeet_release();
    })
}

/// 应用退出时释放。`RunEvent::Exit` 本身就在主线程，不能再投递回主线程。
pub fn release_blocking() {
    unsafe { yx_wemeet_release() }
}
