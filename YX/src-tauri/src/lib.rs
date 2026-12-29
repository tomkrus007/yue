// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
mod store_upload;
mod store_download;
mod media_stream;
mod window_state;
mod wemeet;
mod notifications;
// 零信任只有官方 macOS 客户端；其它平台保留同名命令，直接返回「不支持」，
// 前端按 capabilities() 隐藏入口（见 platform 能力视图）。
#[cfg(target_os = "macos")]
mod zt_sdk;
mod db;
mod component;
mod app_window;
mod compose_window;
mod preview_window;
mod calendar_reminder_window;
mod im_store;
mod mail;
mod mail_rules;
mod mail_store;
mod mail_transport;
mod calendar;
mod calendar_store;
mod contacts_store;
mod oab;
mod ai;
mod ai_store;
mod disk_sync;
use tauri::{menu::{Menu, MenuItem}, Manager, tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState}};

#[tauri::command]
fn set_tray_unread(app: tauri::AppHandle, count: u32) -> Result<(), String> {
    let tray = app.tray_by_id("main").ok_or("系统托盘尚未创建")?;
    tray.set_title(Some(if count > 0 { count.to_string() } else { String::new() }))
        .map_err(|e| e.to_string())?;
    tray.set_tooltip(Some(if count > 0 {
        format!("YX · {} 条未读消息", count)
    } else {
        "YX".to_string()
    })).map_err(|e| e.to_string())
}

#[tauri::command]
fn play_message_sound(app: tauri::AppHandle, db: tauri::State<'_, db::Db>) {    // 由原生进程播放，避免 WebView 自动播放策略拦截后台提示音。
    if db.effective(&app, db::MESSAGE_SOUND).as_deref() == Some("0") {
        return;
    }
    #[cfg(target_os = "macos")]
    std::thread::spawn(|| {
        let _ = std::process::Command::new("/usr/bin/afplay")
            .arg("/System/Library/Sounds/Glass.aiff").status();
    });
}


#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// 更新安装完成后重启应用（macOS/Linux 的 updater 不自动重启）。
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

#[cfg(not(target_os = "macos"))]
mod zt_unsupported {
    use serde::Serialize;

    #[derive(Serialize)]
    pub struct SdkStatus {
        pub port: u16,
        pub state: String,
    }

    pub fn unavailable<T>() -> Result<T, String> {
        Err("零信任只支持 macOS：需要官方 TrustAgentLauncher 客户端".into())
    }
}

/// 本机能力视图：前端据此显隐入口，而不是到处判断平台。
#[derive(serde::Serialize)]
pub struct Capabilities {
    /// 本平台是否有会议组件（Windows 等还没有）
    pub meeting: bool,
    /// 本平台是否支持零信任（只有 macOS 官方客户端）
    pub zero_trust: bool,
    /// 是否有系统提示音
    pub message_sound: bool,
}

#[tauri::command]
fn capabilities() -> Capabilities {
    Capabilities {
        meeting: cfg!(target_os = "macos"),
        zero_trust: cfg!(target_os = "macos"),
        message_sound: cfg!(target_os = "macos"),
    }
}

/// 本机零信任 SDK 状态（不依赖云上越秀客户端）。
#[cfg(target_os = "macos")]
#[tauri::command]
async fn zt_sdk_status() -> Result<zt_sdk::SdkStatus, String> {
    tauri::async_runtime::spawn_blocking(|| zt_sdk::status().map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// 用云上越秀 AccessToken 让本机零信任 SDK 登录（等价官方 App 登录后的动作）。
#[cfg(target_os = "macos")]
#[tauri::command]
async fn zt_sdk_login(user_token: String, host: Option<String>, port: Option<u16>) -> Result<String, String> {
    let h = host.filter(|s| !s.is_empty()).unwrap_or_else(|| zt_sdk::DEFAULT_HOST.to_string());
    let p = port.unwrap_or(zt_sdk::DEFAULT_PORT);
    tauri::async_runtime::spawn_blocking(move || {
        let r = zt_sdk::login(&h, p, &user_token).map_err(|e| e.to_string())?;
        Ok::<String, String>(r)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn zt_sdk_logout() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let r = zt_sdk::logout().map_err(|e| e.to_string())?;
        // 用完就退：停掉 SDK/服务与隧道宿主，避免常驻内存
        zt_sdk::agent_stop();
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let left = zt_sdk::agent_leftovers();
        Ok::<String, String>(if left.is_empty() {
            format!("{r}；相关进程已退出")
        } else if left.iter().any(|n| n == "trustdservice") {
            format!(
                "{r}；仍在运行：{}。trustdservice 是 root 守护进程，需执行 \
                 `sudo launchctl bootout system/com.legendsec.trustdservice` 才能停掉",
                left.join(" / ")
            )
        } else {
            format!("{r}；仍在运行：{}（可能是 KeepAlive 仍生效，见 README 按需启动）", left.join(" / "))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 网关支持的认证方式（YX_TOKEN / AD / LOCAL_UP）。
#[cfg(target_os = "macos")]
#[tauri::command]
async fn zt_sdk_auth_types(host: Option<String>, port: Option<u16>) -> Result<Vec<String>, String> {
    let h = host.filter(|s| !s.is_empty()).unwrap_or_else(|| zt_sdk::DEFAULT_HOST.to_string());
    let p = port.unwrap_or(zt_sdk::DEFAULT_PORT);
    tauri::async_runtime::spawn_blocking(move || {
        zt_sdk::auth_types(&h, p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn zt_sdk_status() -> Result<zt_unsupported::SdkStatus, String> {
    zt_unsupported::unavailable()
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn zt_sdk_login(_user_token: String, _host: Option<String>, _port: Option<u16>) -> Result<String, String> {
    zt_unsupported::unavailable()
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn zt_sdk_logout() -> Result<String, String> {
    zt_unsupported::unavailable()
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn zt_sdk_auth_types(_host: Option<String>, _port: Option<u16>) -> Result<Vec<String>, String> {
    zt_unsupported::unavailable()
}

/// 把主窗口从隐藏/最小化状态带回前台（菜单、托盘、Dock、通知点击共用）。
fn reveal_main_window(app: &tauri::AppHandle) {
    // ⌘H 隐藏整个应用时，只 show 窗口不会让应用回到前台。
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 前端点击系统通知时把窗口带回前台。
#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    reveal_main_window(&app);
}

/// 展示一条系统通知；点击时通过 `notification-click` 事件把 key 交回前端。
#[tauri::command]
async fn notify_message(
    app: tauri::AppHandle,
    title: String,
    body: String,
    key: Option<String>,
) -> Result<(), String> {
    notifications::show(&app, title, body, key)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        // 保留 WebView 和连接；只有成功隐藏后才阻止系统关闭。
                        if window.hide().is_ok() {
                            window_state::save(window.app_handle(), true);
                            api.prevent_close();
                        }
                    }
                    // 只记尺寸，拖拽过程中按间隔节流，最终值由关闭/退出兜底。
                    tauri::WindowEvent::Resized(_) => window_state::save(window.app_handle(), false),
                    _ => {}
                }
            } else if window.label().starts_with("mail-compose") {
                // 写信窗口关掉后不再需要预填内容，顺手清掉
                if let tauri::WindowEvent::Destroyed = event {
                    window
                        .app_handle()
                        .state::<compose_window::ComposeWindows>()
                        .forget(window.label());
                }
            } else if window.label() == "image-preview" {
                if let tauri::WindowEvent::Destroyed = event {
                    window
                        .app_handle()
                        .state::<preview_window::PreviewWindows>()
                        .forget();
                }
            } else if window.label().starts_with("calendar-reminder") {
                if let tauri::WindowEvent::Destroyed = event {
                    window
                        .app_handle()
                        .state::<calendar_reminder_window::CalendarReminderWindows>()
                        .forget(window.label());
                }
            }
        })
        .setup(|app| {
            // 通知的 delegate 要在第一条通知之前挂上。
            notifications::init(app.handle());
            // 配置库先起来：下载目录、上传 spool 等都从它取生效值。
            let db = db::Db::open(app.handle()).map_err(|e| format!("配置库初始化失败：{e}"))?;
            // v4 引入消息全文索引：老消息的 search_text 为空，后台补一次，不阻塞启动。
            let search_db = db.clone();
            tauri::async_runtime::spawn_blocking(move || {
                match im_store::search_backfill(&search_db) {
                    Ok(count) if count > 0 => {
                        eprintln!("[im] 已为 {count} 条历史消息补建搜索索引")
                    }
                    Err(error) => eprintln!("[im] 补建搜索索引失败：{error}"),
                    _ => {}
                }
            });
            // 上次异常退出留下的上传分片直接清掉
            store_upload::cleanup_stale(app.handle(), &db);
            let download_dir = store_download::download_dir(app.handle(), &db);
            store_download::cleanup_stale(&download_dir);
            let disk_sync_db = disk_sync::DiskSyncDb::open(app.handle())?;
            disk_sync::cleanup_stale(&disk_sync_db);
            app.manage(db);
            app.manage(disk_sync_db);
            app.manage(disk_sync::SyncTransfers::default());
            app.manage(mail_store::MailDb::open(app.handle())?);
            app.manage(mail_transport::ImapPool::new());
            app.manage(calendar_store::CalendarDb::open(app.handle())?);
            app.manage(contacts_store::ContactsDb::open(app.handle())?);
            app.manage(oab::OabState::default());
            app.manage(ai_store::AiDb::open(app.handle())?);
            app.manage(ai::AiState::default());
            app.manage(component::InstallState::default());
            app.manage(compose_window::ComposeWindows::default());
            app.manage(preview_window::PreviewWindows::default());
            app.manage(calendar_reminder_window::CalendarReminderWindows::default());
            app.manage(store_upload::UploadSpool::default());
            app.manage(store_download::Downloads::default());
            app.manage(media_stream::MediaStreams::default());
            let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出应用", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::with_id("main")
                // 模板图标：纯黑气泡 + 透明背景，macOS 按菜单栏明暗自动渲染成黑/白色
                .icon(tauri::include_image!("icons/tray.png"))
                .icon_as_template(true)
                .tooltip("YX")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => reveal_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(event, TrayIconEvent::Click {
                        button: MouseButton::Left, button_state: MouseButtonState::Up, ..
                    }) {
                        reveal_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            // 上次的窗口大小（窗口已创建后再应用；过小会被限制到最小尺寸）
            window_state::restore(app.handle());
            Ok(())
        })
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            greet,
            restart_app,
            capabilities,
            set_tray_unread,
            show_main_window,
            notify_message,
            play_message_sound,
            db::settings_get_all,
            db::settings_set,
            im_store::im_messages_upsert,
            im_store::im_messages_recent,
            im_store::im_messages_session,
            im_store::im_messages_before,
            im_store::im_messages_around,
            im_store::im_messages_get,
            im_store::im_messages_delete,
            im_store::im_messages_search,
            im_store::im_account_clear,
            im_store::im_state_upsert,
            im_store::im_state_query,
            im_store::im_state_delete,
            im_store::im_state_clear,
            im_store::im_state_trim,
            mail::mail_verify,
            mail::mail_folders,
            mail::mail_folder_create,
            mail::mail_folder_delete,
            mail::mail_folder_rename,
            mail::mail_list,
            mail::mail_sync,
            mail::mail_rule_replay,
            mail::mail_mark_seen,
            mail::mail_set_seen,
            mail::mail_mark_all_seen,
            mail::mail_move,
            mail::mail_delete,
            mail::mail_delete_many,
            mail::mail_clear_trash,
            mail::mail_body,
            mail::mail_attachment_save,
            mail::mail_attachment_preview,
            mail::mail_attachment_open,
            mail::mail_attachment_export,
            mail::mail_archive,
            mail::mail_archive_body,
            mail::mail_archive_attachment,
            mail::mail_archive_attachment_export,
            mail::mail_archive_attachment_preview,
            mail::mail_archive_attachment_open,
            mail_store::mail_archive_page,
            mail_store::mail_archive_delete,
            mail_store::mail_rule_list,
            mail_store::mail_rule_save,
            mail_store::mail_rule_delete,
            mail_store::mail_cached_page,
            mail_store::mail_thread,
            mail_store::mail_cached_body,
            mail_store::mail_search,
            mail_store::mail_unread,
            mail_store::mail_drafts,
            mail_store::mail_draft_save,
            mail_store::mail_draft_delete,
            mail::mail_draft_push,
            mail::mail_draft_discard,
            mail::mail_outbox_send,
            mail_store::mail_outbox_add,
            mail_store::mail_outbox_list,
            mail_store::mail_outbox_remove,
            mail::mail_attachment_filter_files,
            mail::mail_send,
            compose_window::mail_compose_open,
            compose_window::mail_compose_seed,
            compose_window::mail_compose_bind_draft,
            compose_window::mail_compose_close,
            preview_window::image_preview_open,
            preview_window::image_preview_seed,
            preview_window::image_preview_close,
            preview_window::save_data_url,
            calendar_reminder_window::calendar_reminder_open,
            calendar_reminder_window::calendar_reminder_seed,
            calendar_reminder_window::calendar_reminder_close,
            calendar::calendar_verify,
            calendar::calendar_sync,
            calendar::calendar_events,
            calendar_store::calendar_search,
            calendar::calendar_create,
            calendar::calendar_update,
            calendar::calendar_delete,
            calendar::calendar_send_invite,
            calendar::calendar_forward,
            calendar::calendar_cancel,
            calendar::calendar_respond,
            calendar::calendar_apply_reply,
            mail::mail_save_password,
            mail::mail_password_saved,
            mail::mail_clear_password,
            oab::oab_open_window,
            oab::oab_auto_login,
            oab::oab_hide_window,
            oab::oab_sign_out,
            oab::oab_status,
            oab::oab_tree,
            oab::oab_sync_tree,
            oab::oab_members,
            oab::oab_sync_all,
            oab::oab_cancel_sync,
            oab::oab_search_local,
            oab::oab_names,
            oab::oab_search,
            oab::oab_auto_match,
            ai_store::ai_provider_get,
            ai_store::ai_provider_save,
            ai::ai_provider_test,
            ai::ai_chat_stream,
            ai::ai_cancel,
            ai_store::ai_conv_list,
            ai_store::ai_conv_create,
            ai_store::ai_conv_rename,
            ai_store::ai_conv_delete,
            ai_store::ai_conv_clear,
            ai_store::ai_msg_list,
            ai_store::ai_msg_append,
            ai_store::ai_msg_update,
            ai_store::ai_pending_create,
            ai_store::ai_pending_list,
            ai_store::ai_pending_claim,
            ai_store::ai_pending_resolve,
            zt_sdk_status,
            zt_sdk_login,
            zt_sdk_logout,
            zt_sdk_auth_types,
            store_upload::store_upload_begin,
            store_upload::store_upload_chunk,
            store_upload::store_upload_commit,
            store_upload::store_upload_path,
            store_upload::store_upload_scan,
            store_upload::store_upload_cancel,
            store_upload::store_upload_pause,
            store_upload::store_upload_resume,
            store_upload::store_upload_set_rate_limit,
            store_download::attachment_download_begin,
            store_download::attachment_download_chunk,
            store_download::attachment_download_commit,
            store_download::attachment_download_cancel,
            store_download::attachment_download_open,
            store_download::download_open_folder,
            store_download::local_file_stat,
            store_download::attachment_transcode,
            store_download::media_codec_support,
            disk_sync::disk_sync_list_tasks,
            disk_sync::disk_sync_add_task,
            disk_sync::disk_sync_update_task,
            disk_sync::disk_sync_remove_task,
            disk_sync::disk_sync_open_folder,
            disk_sync::disk_sync_reveal_file,
            disk_sync::disk_sync_prepare_plan,
            disk_sync::disk_sync_reconcile_entries,
            disk_sync::disk_sync_apply_structural,
            disk_sync::disk_sync_scan_local,
            disk_sync::disk_sync_file_begin,
            disk_sync::disk_sync_file_chunk,
            disk_sync::disk_sync_file_commit,
            disk_sync::disk_sync_file_cancel,
            disk_sync::disk_sync_set_status,
            disk_sync::disk_sync_mark_abandoned,
            media_stream::media_stream_open,
            media_stream::media_local_open,
            media_stream::media_stream_close,
            media_stream::media_response_head,
            media_stream::media_response_chunk,
            media_stream::media_response_end,
            wemeet::wemeet_init,
            app_window::app_open_window,
            component::component_status,
            component::component_install_local,
            component::component_install_url,
            component::component_cancel,
            component::component_clear_cache,
            component::component_reload,
            wemeet::wemeet_status,
            wemeet::wemeet_is_logged_in,
            wemeet::wemeet_refresh_token,
            wemeet::wemeet_login,
            wemeet::wemeet_join,
            wemeet::wemeet_quick,
            wemeet::wemeet_show_home,
            wemeet::wemeet_bring_top,
            wemeet::wemeet_enable_ring,
            wemeet::wemeet_purge_cache,
            wemeet::wemeet_logout,
            wemeet::wemeet_release,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                reveal_main_window(app);
            }
            // 退出时结束 SDK（会中会被强制离会），避免 TMSDKHelper 残留。
            if let tauri::RunEvent::Exit = event {
                window_state::save(app, true);
                wemeet::release_blocking();
            }
            #[cfg(not(target_os = "macos"))]
            let _ = app;
        });
}
