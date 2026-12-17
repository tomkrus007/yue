/**
 * 本地配置（SQLite）。
 *
 * 平台默认值由 Rust 按当前系统计算，库里只存用户覆盖值：
 * `effective = value ?? default`。写入 `null` / 空串表示恢复默认。
 */
import { invoke } from '@tauri-apps/api/core'

export interface SettingView {
  key: string
  value: string | null
  default: string | null
  effective: string | null
}

/** 前端用到的配置项 key，必须与 Rust `db.rs` 的 KNOWN_KEYS 保持一致。 */
export const SETTING_KEYS = {
  mentionCenter: 'ui.mention_center',
  messageSound: 'ui.message_sound',
  downloadDir: 'paths.download_dir',
  /** '1' = 应用用系统浏览器打开；缺省 = 内嵌窗口。 */
  appOpenInBrowser: 'ui.app_open_in_browser',
  /** '0' = 关闭自动检查更新；缺省 = 启动时检查一次，之后按间隔定时检查。 */
  autoCheckUpdates: 'ui.auto_check_updates',
  /** 'prompt' | 'silent' | 'badge'，缺省 'prompt'（发现新版本时弹窗确认）。 */
  updateAction: 'ui.update_action',
  /** 自动检查间隔（小时），缺省 1，支持小数（0.25 = 15 分钟），范围 0.1–24。 */
  updateCheckInterval: 'ui.update_check_interval',
  /** 左侧导航栏图标顺序与显隐（JSON 数组）。 */
  navItems: 'ui.nav_items',
  /** '0' = 关闭日程提醒；缺省 = 开启。 */
  calendarReminder: 'ui.calendar_reminder',
  /** 日程提前提醒时间（分钟），缺省 15，范围 1–10080。 */
  calendarReminderMinutes: 'ui.calendar_reminder_minutes',
} as const

export async function settingsGetAll(): Promise<SettingView[]> {
  return invoke<SettingView[]>('settings_get_all')
}

export async function settingsSet(key: string, value: string | null): Promise<void> {
  return invoke('settings_set', { key, value })
}
