import {
  calendarCreate,
  calendarEvents,
  calendarRespond,
  calendarSearch,
  calendarSendInvite,
  calendarVerify,
  type CalendarEvent,
} from '../../calendar'
import { loadAccount, type MailAccount } from '../../mail'
import type {
  PreparedPendingAction,
  ToolRegistry,
  ToolResult,
} from '../types'

const defaultCollections = new Map<string, string>()
const TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/i

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requireAccount(): MailAccount {
  const account = loadAccount()
  if (!account) throw new Error('尚未登录或配置邮箱/日历，请先到邮件或日程页完成账号配置')
  return account
}

function clampLimit(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 10
  return Math.max(1, Math.min(30, Math.floor(parsed)))
}

function parseIso(value: unknown, label: string, requireTimezone = false): number {
  const text = String(value ?? '').trim()
  if (!text) throw new Error(`${label}不能为空`)
  if (requireTimezone && !TIMEZONE_SUFFIX.test(text)) {
    throw new Error(`${label}必须带时区（Z 或 ±HH:MM），请先确认时区后再调用`)
  }
  const time = Date.parse(text)
  if (!Number.isFinite(time)) throw new Error(`${label}不是合法的 ISO 8601 时间`)
  return time
}

function optionalIso(value: unknown, label: string): number | null {
  if (value === undefined || value === null || String(value).trim() === '') return null
  return parseIso(value, label)
}

function normalizeAttendees(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const attendees = [...new Set(value.map(item => String(item).trim()).filter(Boolean))]
  const invalid = attendees.find(email => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))
  if (invalid) throw new Error(`参会人邮箱格式无效：${invalid}`)
  return attendees
}

function eventData(event: CalendarEvent): Record<string, unknown> {
  return {
    href: event.href,
    collection: event.collection,
    summary: event.summary,
    start: new Date(event.startAt).toISOString(),
    end: event.endAt === null ? null : new Date(event.endAt).toISOString(),
    allDay: event.allDay,
    location: event.location,
    organizer: event.organizer,
    attendees: event.attendees.map(person => ({
      name: person.name,
      email: person.email,
      partstat: person.partstat,
      role: person.role,
    })),
    status: event.status,
  }
}

function eventRef(event: CalendarEvent): { label: string; action: { kind: 'calendar'; event: CalendarEvent } } {
  return { label: event.summary || '日程', action: { kind: 'calendar', event } }
}

function prepareCreate(args: Record<string, unknown>): PreparedPendingAction {
  requireAccount()
  const summary = String(args.summary ?? '').trim()
  if (!summary) throw new Error('日程标题不能为空')
  const startAt = parseIso(args.start, '开始时间', true)
  const allDay = args.all_day === true
  const endAt = args.end === undefined || args.end === null || String(args.end).trim() === ''
    ? startAt + (allDay ? 86_400_000 : 3_600_000)
    : parseIso(args.end, '结束时间', true)
  if (endAt <= startAt) throw new Error('结束时间必须晚于开始时间')
  const attendees = normalizeAttendees(args.attendees)
  const collection = String(args.collection ?? '').trim()
  const start = new Date(startAt).toISOString()
  const end = new Date(endAt).toISOString()
  return {
    args: {
      summary,
      start,
      end,
      all_day: allDay,
      location: String(args.location ?? '').trim(),
      description: String(args.description ?? '').trim(),
      attendees,
      collection: collection || undefined,
    },
    preview: {
      title: '创建日程',
      fields: [
        { label: '标题', value: summary },
        { label: '时间', value: `${start} 至 ${end}` },
        { label: '全天', value: allDay ? '是' : '否' },
        { label: '地点', value: String(args.location ?? '').trim() || '无' },
        { label: '描述摘要', value: String(args.description ?? '').trim().slice(0, 200) || '无' },
        { label: '参会人', value: attendees.join('、') || '无' },
        { label: '说明', value: attendees.length ? `确认后创建日程并发送邀请给 ${attendees.length} 人` : '确认后创建日程' },
      ],
      risk: 'normal',
    },
  }
}

async function resolveCollection(account: MailAccount, requested: string): Promise<string> {
  if (requested) return requested
  const key = account.email.toLowerCase()
  const cached = defaultCollections.get(key)
  if (cached) return cached
  const verified = await calendarVerify(account)
  const collection = verified.defaultCollection.trim()
  if (!collection) throw new Error('日历服务未返回默认集合，请显式提供 collection 或先在日程页完成配置')
  defaultCollections.set(key, collection)
  return collection
}

/** T3 实现：日程工具。 */
export function registerCalendarTools(registry: ToolRegistry): void {
  registry.register({
    name: 'search_calendar',
    kind: 'read',
    description: '搜索本地日程缓存；支持关键词和 ISO 时间范围，用于查日程与查冲突。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '标题、地点或描述关键词' },
        start: { type: 'string', description: '可选，ISO 范围开始时间' },
        end: { type: 'string', description: '可选，ISO 范围结束时间' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
      },
      required: [],
    },
    execute: async (args): Promise<ToolResult> => {
      try {
        const account = requireAccount()
        const query = String(args.query ?? '').trim()
        const startAt = optionalIso(args.start, '开始时间')
        const endAt = optionalIso(args.end, '结束时间')
        if (startAt !== null && endAt !== null && endAt <= startAt) {
          throw new Error('结束时间必须晚于开始时间')
        }
        const limit = clampLimit(args.limit)
        const hasRange = startAt !== null || endAt !== null
        let events: CalendarEvent[]
        if (query) {
          events = await calendarSearch(account.email, query, limit)
        } else if (hasRange) {
          events = await calendarEvents(
            account.email,
            startAt ?? 0,
            endAt ?? Date.UTC(2100, 0, 1),
          )
        } else {
          events = await calendarSearch(account.email, '', limit)
        }
        if (hasRange) {
          const rangeStart = startAt ?? Number.NEGATIVE_INFINITY
          const rangeEnd = endAt ?? Number.POSITIVE_INFINITY
          events = events.filter(event =>
            event.startAt < rangeEnd && (event.endAt ?? event.startAt) >= rangeStart,
          )
        }
        events = events.slice(0, limit)
        return {
          ok: true,
          summary: events.length
            ? `在本地日程缓存中找到 ${events.length} 条日程。`
            : '本地日程缓存中没有匹配日程；如需最新数据，请先在日程页同步。',
          data: { count: events.length, results: events.map(eventData) },
          refs: events.map(eventRef),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `搜索日程失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'create_calendar_event',
    kind: 'write',
    description: '经确认后创建日程；有参会人时继续发送 iMIP 邀请，邀请失败会保留已创建日程并明确报错。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        start: { type: 'string', description: 'ISO 8601，必须带 Z 或 ±HH:MM 时区' },
        end: { type: 'string', description: '可选，ISO 8601，必须带时区；缺省为开始后 1 小时/全天次日' },
        all_day: { type: 'boolean', default: false },
        location: { type: 'string' },
        description: { type: 'string' },
        attendees: { type: 'array', items: { type: 'string' } },
        collection: { type: 'string', description: '可选，CalDAV 集合；缺省解析账号默认集合' },
      },
      required: ['summary', 'start'],
    },
    prepare: async (args): Promise<PreparedPendingAction> => prepareCreate(args),
    execute: async (args, ctx): Promise<ToolResult> => {
      if (ctx.confirmed !== true) {
        return { ok: false, summary: '日程未创建：尚未获得用户确认', error: '写操作必须由用户确认' }
      }
      try {
        const prepared = prepareCreate(args).args
        const account = requireAccount()
        const attendees = normalizeAttendees(prepared.attendees)
        const collection = await resolveCollection(account, String(prepared.collection ?? ''))
        const startAt = parseIso(prepared.start, '开始时间', true)
        const endAt = parseIso(prepared.end, '结束时间', true)
        const event = await calendarCreate(account, collection, {
          summary: String(prepared.summary),
          location: String(prepared.location ?? ''),
          description: String(prepared.description ?? ''),
          startAt,
          endAt,
          allDay: prepared.all_day === true,
          attendees,
        })
        if (attendees.length) {
          try {
            await calendarSendInvite(account, event.href, attendees)
          } catch (error) {
            const message = errorText(error)
            return {
              ok: false,
              summary: `日程已创建，但邀请发送失败：${message}`.slice(0, 500),
              data: { event: eventData(event), invited: 0, inviteError: message },
              refs: [eventRef(event)],
              error: `日程已保留；邀请发送失败：${message}`,
            }
          }
        }
        return {
          ok: true,
          summary: `已创建日程「${event.summary}」（${new Date(event.startAt).toISOString()}）${attendees.length ? `，并已发送邀请给 ${attendees.length} 人` : ''}`.slice(0, 500),
          data: { event: eventData(event), invited: attendees.length },
          refs: [eventRef(event)],
        }
      } catch (error) {
        const message = errorText(error)
        return {
          ok: false,
          summary: `创建日程失败：${message}。如默认集合验证失败，请先在日程页检查 CalDAV 配置。`.slice(0, 500),
          error: message,
        }
      }
    },
  })

  registry.register({
    name: 'respond_calendar_event',
    kind: 'write',
    description: '经确认后接受或拒绝别人发来的日程邀请，并邮件回复组织者。',
    parameters: {
      type: 'object',
      properties: {
        href: { type: 'string', description: '日程完整 href' },
        response: { type: 'string', enum: ['accepted', 'declined'] },
        collection: { type: 'string', description: '可选，用于本地查找日程预览信息' },
      },
      required: ['href', 'response'],
    },
    prepare: async (args): Promise<PreparedPendingAction> => {
      const account = requireAccount()
      const href = String(args.href ?? '').trim()
      if (!href) throw new Error('日程 href 不能为空')
      const response = String(args.response ?? '')
      if (response !== 'accepted' && response !== 'declined') {
        throw new Error('response 必须是 accepted 或 declined')
      }
      const collection = String(args.collection ?? '').trim()
      let event: CalendarEvent | undefined
      try {
        const now = Date.now()
        const events = await calendarEvents(
          account.email,
          now - 90 * 86_400_000,
          now + 365 * 86_400_000,
          collection || undefined,
        )
        event = events.find(item => item.href === href)
      } catch {
        // 预览查不到本地缓存不阻塞真实回复，确认卡片会退回显示 href。
      }
      return {
        args: { href, response, collection: collection || undefined },
        preview: {
          title: '回复日程邀请',
          fields: [
            { label: '日程', value: event?.summary || href },
            { label: '时间', value: event ? new Date(event.startAt).toISOString() : '本地缓存未找到' },
            { label: '回复', value: response === 'accepted' ? '接受' : '拒绝' },
          ],
          risk: 'normal',
        },
      }
    },
    execute: async (args, ctx): Promise<ToolResult> => {
      if (ctx.confirmed !== true) {
        return { ok: false, summary: '日程邀请未回复：尚未获得用户确认', error: '写操作必须由用户确认' }
      }
      try {
        const account = requireAccount()
        const href = String(args.href ?? '').trim()
        const response = String(args.response ?? '')
        if (!href || (response !== 'accepted' && response !== 'declined')) {
          throw new Error('日程 href 或回复类型无效')
        }
        const accepted = response === 'accepted'
        const event = await calendarRespond(account, href, accepted ? 'ACCEPTED' : 'DECLINED')
        return {
          ok: true,
          summary: accepted ? '已接受日程邀请，并已回复组织者' : '已拒绝日程邀请，并已回复组织者',
          data: { href, response, event: event ? eventData(event) : null },
          refs: event ? [eventRef(event)] : undefined,
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `回复日程邀请失败：${message}`.slice(0, 500), error: message }
      }
    },
  })
}
