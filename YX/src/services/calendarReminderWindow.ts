/**
 * 独立日程提醒窗口。
 *
 * 主窗口到点后请求 Rust 为每个日程单独开一个提醒窗口，窗口内容经 Rust 暂存、
 * 按窗口标签取回（不依赖各 WebView 之间共享 localStorage）。
 * 窗口里的「取消提醒 / 推迟提醒 / 查看日程」通过 `calendar-reminder-action`
 * 事件发回主窗口处理。
 */
import { invoke } from '@tauri-apps/api/core'
import { emit } from '@tauri-apps/api/event'

/** 提醒窗口要展示的内容。 */
export interface CalendarReminderSeed {
  /** 主窗口用来定位这次提醒记录（账号 + href + 开始时间）。 */
  id: string
  summary: string
  whenText: string
  rangeText: string
  location: string
  /** 可选的推迟分钟数（已按设置里的提前时间过滤）。 */
  snoozeOptions: number[]
  leadMinutes: number
  href: string
  startAt: number
  collection: string
}

export type CalendarReminderAction = 'cancel' | 'snooze' | 'open'

export interface CalendarReminderActionPayload {
  id: string
  action: CalendarReminderAction
  /** 仅 `snooze` 使用：推迟分钟数。 */
  minutes?: number
  /** 仅 `open` 使用：主窗口打开日程详情的深链参数。 */
  href?: string
  startAt?: number
  collection?: string
}

export const CALENDAR_REMINDER_ACTION_EVENT = 'calendar-reminder-action'

export function openCalendarReminderWindow(seed: CalendarReminderSeed): Promise<string> {
  return invoke<string>('calendar_reminder_open', { seed })
}

export function loadCalendarReminderSeed(): Promise<CalendarReminderSeed | null> {
  return invoke<CalendarReminderSeed | null>('calendar_reminder_seed')
}

export function closeCalendarReminderWindow(): Promise<void> {
  return invoke('calendar_reminder_close')
}

export function notifyCalendarReminderAction(payload: CalendarReminderActionPayload): Promise<void> {
  return emit(CALENDAR_REMINDER_ACTION_EVENT, payload)
}
