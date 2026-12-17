/**
 * 日程提醒（全局调度）。
 *
 * 主窗口关闭后只是隐藏且关闭了后台节流，所以登录期间每 30 秒读本地 `calendar.db`
 * 中即将开始的日程（Rust 侧负责展开循环日程）：进入「开始前 N 分钟」窗口时为该日程
 * 打开一个独立的提醒窗口（每个日程一个窗口），不再使用主窗口内弹窗或系统通知。
 *
 * 提醒窗口里的操作通过 `calendar-reminder-action` 事件回到这里：
 * - 取消提醒：把本次日程实例标记为已取消，不再提醒；
 * - 推迟提醒：记录 snoozeUntil，到点后重新查询并再次打开提醒窗口；
 * - 查看日程：由 App.vue 监听同一事件打开主窗口并跳转日程深链。
 *
 * 提前时间与开关来自本地配置（默认开启、提前 15 分钟），修改后下一轮检查生效。
 * 全天日程、已取消日程、自己已拒绝邀请的日程不提醒；提醒记录按
 * 「账号 + href + 开始时间」保存在 localStorage，重启应用不重复弹。
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { calendarEvents, type CalendarEvent } from '../services/calendar'
import {
  CALENDAR_REMINDER_ACTION_EVENT,
  openCalendarReminderWindow,
  type CalendarReminderActionPayload,
  type CalendarReminderSeed,
} from '../services/calendarReminderWindow'
import { loadAccount, type MailAccount } from '../services/mail'
import { CALENDAR_REMINDER_MINUTES_MAX, usePreferencesStore } from './preferences'

/** 轮询间隔：30 秒足够覆盖最小 1 分钟的提前量。 */
const POLL_MS = 30_000
const WAKE_CHECK_MS = 1_000
/** 定时器间隔超过这个值说明系统刚休眠唤醒，立即补一次检查。 */
const WAKE_GAP_MS = 5_000
/** 提醒记录存储 key（兼容上一版只存时间戳的 fired key）。 */
const RECORDS_KEY = 'yx.calendar.reminders.records'
const LEGACY_FIRED_KEY = 'yx.calendar.reminders.fired'
/** 普通已提醒/已取消记录保留 14 天；提前量最长 7 天，足够覆盖到日程结束。 */
const RECORD_TTL_MS = 14 * 24 * 60 * 60 * 1000
/** 查库时在提醒窗口外多留一点余量，避免边界上的日程被漏掉。 */
const WINDOW_MARGIN_MS = 60_000
/** 推迟提醒的候选分钟数，展示时只保留不大于设置提前时间的项。 */
const SNOOZE_PRESETS = [5, 10, 15, 30, 60, 120, 240, 480, 1440, 4320, 10080]

type ReminderStatus = 'fired' | 'dismissed' | 'snoozed'

/** 推迟提醒后跨重启再次提醒所需的最小事件定位信息。 */
interface ReminderSnapshot {
  href: string
  uid: string
  collection: string
  startAt: number
}

interface ReminderRecord {
  status: ReminderStatus
  /** 最近一次记录时间（打开窗口/取消/推迟），用于清理旧记录。 */
  at: number
  snoozeUntil?: number
  snapshot?: ReminderSnapshot
}

const records = loadRecords()
let timer: ReturnType<typeof setInterval> | undefined
let wakeTimer: ReturnType<typeof setInterval> | undefined
let lastWakeCheck = 0
let ticking = false
let active = false
let unlistenAction: UnlistenFn | null = null
let actionListenerPending = false

function isSnapshot(value: unknown): value is ReminderSnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Record<string, unknown>
  return (
    typeof snapshot.href === 'string' &&
    typeof snapshot.startAt === 'number' &&
    Number.isFinite(snapshot.startAt)
  )
}

function loadRecords(): Record<string, ReminderRecord> {
  const result: Record<string, ReminderRecord> = {}
  try {
    const raw = localStorage.getItem(RECORDS_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (!value || typeof value !== 'object') continue
          const item = value as Record<string, unknown>
          if (item.status !== 'fired' && item.status !== 'dismissed' && item.status !== 'snoozed') continue
          if (typeof item.at !== 'number' || !Number.isFinite(item.at)) continue
          const record: ReminderRecord = { status: item.status, at: item.at }
          if (typeof item.snoozeUntil === 'number' && Number.isFinite(item.snoozeUntil)) {
            record.snoozeUntil = item.snoozeUntil
          }
          if (isSnapshot(item.snapshot)) record.snapshot = item.snapshot
          result[key] = record
        }
      }
    }
  } catch {
    // 损坏的记录按空处理
  }
  try {
    // 兼容上一版 `Record<key, timestamp>` 的已提醒记录
    const legacy = localStorage.getItem(LEGACY_FIRED_KEY)
    if (legacy) {
      const parsed: unknown = JSON.parse(legacy)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (!result[key] && typeof value === 'number' && Number.isFinite(value)) {
            result[key] = { status: 'fired', at: value }
          }
        }
      }
    }
  } catch {
    // 旧格式损坏忽略
  }
  return result
}

function saveRecords(): void {
  try {
    localStorage.setItem(RECORDS_KEY, JSON.stringify(records))
    localStorage.removeItem(LEGACY_FIRED_KEY)
  } catch {
    // 本地存储不可用时只在本次运行内去重
  }
}

function pruneRecords(now: number): void {
  for (const [key, record] of Object.entries(records)) {
    const base =
      record.status === 'snoozed' && typeof record.snoozeUntil === 'number'
        ? Math.max(record.at, record.snoozeUntil)
        : record.at
    if (now - base > RECORD_TTL_MS) delete records[key]
  }
}

function accountPrefix(account: MailAccount): string {
  return `${account.email.trim().toLowerCase()}|`
}

function reminderKey(account: MailAccount, event: CalendarEvent): string {
  return `${accountPrefix(account)}${event.href}|${event.startAt}`
}

function snapshotOf(event: CalendarEvent): ReminderSnapshot {
  return {
    href: event.href,
    uid: event.uid,
    collection: event.collection,
    startAt: event.startAt,
  }
}

function declinedByMe(event: CalendarEvent, email: string): boolean {
  const me = email.trim().toLowerCase()
  if (!me) return false
  return event.attendees.some(
    (person) =>
      person.email.trim().toLowerCase() === me &&
      person.partstat.trim().toUpperCase() === 'DECLINED',
  )
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function timeText(ms: number): string {
  const date = new Date(ms)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function eventRange(event: CalendarEvent): string {
  if (!event.endAt) return timeText(event.startAt)
  const start = new Date(event.startAt)
  const end = new Date(event.endAt)
  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate()
  if (sameDay) return `${timeText(event.startAt)}–${timeText(event.endAt)}`
  return `${timeText(event.startAt)} – ${end.getMonth() + 1}月${end.getDate()}日 ${timeText(event.endAt)}`
}

function leadText(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时后`
  if (minutes > 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟后`
  return `${minutes} 分钟后`
}

function whenTextOf(event: CalendarEvent, now: number): string {
  const remaining = event.startAt - now
  if (remaining <= 0) {
    if (event.endAt && now >= event.endAt) return '日程已结束'
    return '日程已开始'
  }
  const minutes = Math.max(1, Math.ceil(remaining / 60_000))
  return `将在 ${leadText(minutes)}开始`
}

/** 推迟选项：5/10/15/30 分钟等预设，只保留不大于设置中提前时间的项。 */
function snoozeOptionsFor(leadMinutes: number): number[] {
  const lead = Math.max(1, Math.round(leadMinutes))
  const options = SNOOZE_PRESETS.filter((minutes) => minutes <= lead)
  return options.length ? options : [lead]
}

async function openReminderWindow(
  account: MailAccount,
  event: CalendarEvent,
  now: number,
): Promise<boolean> {
  const prefs = usePreferencesStore()
  const summary = event.summary.trim() || '未命名日程'
  const seed: CalendarReminderSeed = {
    id: reminderKey(account, event),
    summary,
    whenText: whenTextOf(event, now),
    rangeText: eventRange(event),
    location: event.location.trim(),
    snoozeOptions: snoozeOptionsFor(prefs.calendarReminderMinutes),
    leadMinutes: prefs.calendarReminderMinutes,
    href: event.href,
    startAt: event.startAt,
    collection: event.collection,
  }
  try {
    await openCalendarReminderWindow(seed)
    return true
  } catch {
    return false
  }
}

function handleReminderAction(payload: CalendarReminderActionPayload | null | undefined): void {
  if (!payload || typeof payload.id !== 'string' || !payload.id) return
  const now = Date.now()
  const current = records[payload.id]
  if (payload.action === 'cancel') {
    records[payload.id] = {
      status: 'dismissed',
      at: now,
      ...(current?.snapshot ? { snapshot: current.snapshot } : {}),
    }
    saveRecords()
    return
  }
  if (payload.action === 'snooze') {
    const minutes = Number(payload.minutes)
    if (!Number.isInteger(minutes) || minutes <= 0 || minutes > CALENDAR_REMINDER_MINUTES_MAX) {
      return
    }
    if (!current?.snapshot) {
      // 缺少定位信息时无法再次查询到该日程，按取消处理避免反复出现
      records[payload.id] = { status: 'dismissed', at: now }
      saveRecords()
      return
    }
    records[payload.id] = {
      status: 'snoozed',
      at: now,
      snoozeUntil: now + minutes * 60_000,
      snapshot: current.snapshot,
    }
    saveRecords()
    return
  }
  // 查看日程由 App.vue 处理，这里不改提醒记录
}

function ensureActionListener(): void {
  if (unlistenAction || actionListenerPending) return
  actionListenerPending = true
  listen<CalendarReminderActionPayload>(CALENDAR_REMINDER_ACTION_EVENT, (event) => {
    if (active) handleReminderAction(event.payload)
  })
    .then((unlisten) => {
      actionListenerPending = false
      if (!active) {
        unlisten()
        return
      }
      unlistenAction = unlisten
    })
    .catch(() => {
      actionListenerPending = false
    })
}

async function resolveSnoozedEvent(
  account: MailAccount,
  record: ReminderRecord,
): Promise<CalendarEvent | null> {
  const snapshot = record.snapshot
  if (!snapshot) return null
  const events = await calendarEvents(account.email, snapshot.startAt, snapshot.startAt + 1)
  return (
    events.find(
      (event) =>
        event.startAt === snapshot.startAt &&
        (event.href === snapshot.href || (snapshot.uid !== '' && event.uid === snapshot.uid)),
    ) || null
  )
}

async function tick(): Promise<void> {
  if (ticking) return
  // 开关、提前时间在每轮读取，设置页改完无需重启定时器。
  const prefs = usePreferencesStore()
  if (!prefs.calendarReminder) return
  const account = loadAccount()
  if (!account) return
  ticking = true
  try {
    const now = Date.now()
    const leadMs = prefs.calendarReminderMinutes * 60_000
    const events = await calendarEvents(account.email, now, now + leadMs + WINDOW_MARGIN_MS)
    if (!active) return
    if (loadAccount()?.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return
    pruneRecords(now)
    let dirty = false

    // 1) 常规提醒窗口：事件即将开始且尚未提醒/取消/推迟。
    const seen = new Set<string>()
    const due = events
      .filter((event) => {
        if (event.allDay) return false
        if (event.status.trim().toUpperCase() === 'CANCELLED') return false
        if (declinedByMe(event, account.email)) return false
        if (event.startAt <= now) return false
        if (event.startAt - leadMs > now) return false
        // 同一事件可能同时存在真实 CalDAV 行与邮件导入的 imip 副本，按 UID 去重。
        const identity = `${event.uid || event.href}|${event.startAt}`
        if (seen.has(identity)) return false
        seen.add(identity)
        const key = reminderKey(account, event)
        if (records[key]) return false
        return true
      })
      .sort((left, right) => left.startAt - right.startAt)

    for (const event of due) {
      const key = reminderKey(account, event)
      if (records[key]) continue
      const previous = records[key]
      records[key] = { status: 'fired', at: now, snapshot: snapshotOf(event) }
      const opened = await openReminderWindow(account, event, now)
      if (!opened) {
        if (previous) records[key] = previous
        else delete records[key]
        continue
      }
      dirty = true
    }

    // 2) 推迟到期的提醒：重新查库确认日程还在且未取消，再打开新的提醒窗口。
    const prefix = accountPrefix(account)
    const snoozedDue = Object.entries(records)
      .filter(
        ([key, record]) =>
          key.startsWith(prefix) &&
          record.status === 'snoozed' &&
          typeof record.snoozeUntil === 'number' &&
          record.snoozeUntil <= now,
      )
      .sort(([, left], [, right]) => (left.snoozeUntil ?? 0) - (right.snoozeUntil ?? 0))

    for (const [key, record] of snoozedDue) {
      const fresh = await resolveSnoozedEvent(account, record)
      if (!active) return
      if (loadAccount()?.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return
      if (
        !fresh ||
        fresh.allDay ||
        fresh.status.trim().toUpperCase() === 'CANCELLED' ||
        declinedByMe(fresh, account.email)
      ) {
        delete records[key]
        dirty = true
        continue
      }
      const previous = records[key]
      records[key] = { status: 'fired', at: now, snapshot: snapshotOf(fresh) }
      const opened = await openReminderWindow(account, fresh, now)
      if (!opened) {
        if (previous) records[key] = previous
        continue
      }
      dirty = true
    }

    if (dirty) saveRecords()
  } catch {
    // 本地日程库暂时不可用：保持静默，下一轮再试
  } finally {
    ticking = false
  }
}

function onFocus(): void {
  if (active) void tick()
}

function onVisibilityChange(): void {
  if (active && document.visibilityState === 'visible') void tick()
}

/** 登录后启动；重复调用会立刻补一次检查。 */
export function startCalendarReminders(): void {
  active = true
  ensureActionListener()
  if (timer) {
    void tick()
    return
  }
  lastWakeCheck = Date.now()
  timer = setInterval(() => {
    void tick()
  }, POLL_MS)
  wakeTimer = setInterval(() => {
    const now = Date.now()
    if (now - lastWakeCheck >= WAKE_GAP_MS) void tick()
    lastWakeCheck = now
  }, WAKE_CHECK_MS)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisibilityChange)
  void tick()
}

/** 退出登录时停止。 */
export function stopCalendarReminders(): void {
  active = false
  if (unlistenAction) {
    unlistenAction()
    unlistenAction = null
  }
  if (timer) clearInterval(timer)
  if (wakeTimer) clearInterval(wakeTimer)
  timer = undefined
  wakeTimer = undefined
  window.removeEventListener('focus', onFocus)
  document.removeEventListener('visibilitychange', onVisibilityChange)
}
