/**
 * 日程（CalDAV + iMIP）。
 *
 * 账号与密码复用邮件：`mail.account` 里的邮箱/服务器 + 本地数据库中的邮箱
 * 密码。前端只拿结构化事件，所有网络与 ICS 解析都在 Rust 侧。
 */
import { invoke } from '@tauri-apps/api/core'
import type { MailAccount } from './mail'

export interface CalendarCollection {
  href: string
  display: string
  ctag: string
  events: number
}

export interface CalendarVerify {
  principal: string
  home: string
  collections: CalendarCollection[]
  defaultCollection: string
}

export interface CalendarAttendee {
  name: string
  email: string
  partstat: string
  role: string
}

export interface CalendarEvent {
  href: string
  collection: string
  etag: string
  uid: string
  summary: string
  location: string
  description: string
  /** 会议邀请正文（富文本 HTML，已净化；旧事件为空串）。 */
  inviteHtml: string
  /** Unix 毫秒（UTC） */
  startAt: number
  endAt: number | null
  allDay: boolean
  organizer: string
  status: string
  rrule: string
  attendees: CalendarAttendee[]
  rawIcs: string
}

/** 新建/更新/发邀请时的参会人：旧调用可直接传邮箱字符串（默认必需）。 */
export interface CalendarDraftAttendee {
  email: string
  role?: string
}

export type CalendarAttendeeInput = string | CalendarDraftAttendee

export interface CalendarDraft {
  summary: string
  location: string
  description: string
  startAt: number
  endAt: number | null
  allDay: boolean
  attendees: CalendarAttendeeInput[]
  uid?: string | null
  /** 会议邀请正文 HTML；更新时不传表示保留原值，传空串表示清空。 */
  inviteHtml?: string
}

export interface CalendarSyncResult {
  collection: string
  ctag: string
  fetched: number
  removed: number
  total: number
  unchanged: boolean
}

async function call<T>(action: string, command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (e) {
    throw new Error(`${action}失败：${String(e)}`)
  }
}

export function calendarVerify(account: MailAccount, password?: string): Promise<CalendarVerify> {
  return call('连接日历', 'calendar_verify', { account, password: password || null })
}

export function calendarSync(
  account: MailAccount,
  collection: string,
  force = false,
): Promise<CalendarSyncResult> {
  return call('同步日程', 'calendar_sync', {
    account,
    collection: collection || null,
    force,
    password: null,
  })
}

export function calendarEvents(
  email: string,
  start: number,
  end: number,
  collection?: string,
): Promise<CalendarEvent[]> {
  return call('读取日程', 'calendar_events', {
    account: email,
    start,
    end,
    collection: collection || null,
  })
}

/** 全局搜索的日程源：只读本地缓存，不联网。 */
export function calendarSearch(
  email: string,
  keyword: string,
  limit = 20,
): Promise<CalendarEvent[]> {
  return call('搜索日程', 'calendar_search', {
    accountId: email,
    keyword,
    limit,
  })
}

export function calendarCreate(
  account: MailAccount,
  collection: string,
  draft: CalendarDraft,
): Promise<CalendarEvent> {
  return call('新建日程', 'calendar_create', { account, collection, draft, password: null })
}

export function calendarUpdate(
  account: MailAccount,
  href: string,
  draft: CalendarDraft,
): Promise<CalendarEvent> {
  return call('保存日程', 'calendar_update', { account, href, draft, password: null })
}

export function calendarDelete(account: MailAccount, href: string): Promise<void> {
  return call('删除日程', 'calendar_delete', { account, href, password: null })
}

export function calendarSendInvite(
  account: MailAccount,
  href: string,
  to: CalendarAttendeeInput[],
  message?: string,
  htmlMessage?: string,
): Promise<void> {
  return call('发送邀请', 'calendar_send_invite', {
    account,
    href,
    to,
    message: message || null,
    htmlMessage: htmlMessage || null,
    password: null,
  })
}

/** 转发日程：把日历作为 iMIP 邀请发给新的收件人（别人发来的日程也能转发）。 */
export function calendarForward(
  account: MailAccount,
  href: string,
  to: CalendarAttendeeInput[],
  message?: string,
  htmlMessage?: string,
): Promise<void> {
  return call('转发日程', 'calendar_forward', {
    account,
    href,
    to,
    message: message || null,
    htmlMessage: htmlMessage || null,
    password: null,
  })
}

/**
 * 撤销（取消）已发出的会议：给参会人发 iMIP `METHOD:CANCEL`，并把事件标成
 * `CANCELLED` 写回 CalDAV。`notified` 是实际通知到的参会人数；`warning` 非空表示
 * 日程已取消但通知没发出去。
 */
export function calendarCancel(
  account: MailAccount,
  href: string,
  message?: string,
  htmlMessage?: string,
): Promise<{ event: CalendarEvent | null; notified: number; warning: string | null }> {
  return call('撤销会议', 'calendar_cancel', {
    account,
    href,
    message: message || null,
    htmlMessage: htmlMessage || null,
    password: null,
  })
}

/** 处理 iMIP `REPLY`（后续接入邮件正文时调用；当前供调试与自动化使用）。 */
export function calendarApplyReply(account: string, ics: string): Promise<boolean> {
  return call('处理会议回复', 'calendar_apply_reply', { account, ics })
}

/**
 * 接受 / 拒绝别人发来的会议邀请：给组织者发 iMIP `REPLY` 邮件，再更新本地
 * `PARTSTAT`。返回更新后的事件（本地没有对应参会人行时为 null）。
 */
export function calendarRespond(
  account: MailAccount,
  href: string,
  partstat: 'ACCEPTED' | 'DECLINED',
): Promise<CalendarEvent | null> {
  return call('回复日程', 'calendar_respond', {
    account,
    href,
    partstat,
    password: null,
  })
}
