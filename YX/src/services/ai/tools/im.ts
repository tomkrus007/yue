import { useImStore, type ChatSession } from '../../../stores/im'
import { authService } from '../../auth'
import { messageText } from '../../im/content'
import { fetchHistory } from '../../im/session-api'
import {
  loadMessagesBefore,
  loadSessionMessages,
  searchMessages,
  type PersistedMessage,
} from '../../im/store'
import type {
  AiToolContext,
  PreparedPendingAction,
  SearchRef,
  ToolRegistry,
  ToolResult,
} from '../types'

interface SendCapableStore {
  sendTextTo?: (
    target: { id: string; name: string; type: number },
    text: string,
    options?: { atUserIds?: string[] },
  ) => void | Promise<void>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clampLimit(value: unknown, fallback: number, maximum: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(maximum, Math.floor(parsed)))
}

function isoTime(value: unknown): string | null {
  const time = Number(value)
  if (!Number.isFinite(time) || time <= 0) return null
  return new Date(time).toISOString()
}

function beforeTime(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN
  const text = String(value).trim()
  if (/^\d+$/.test(text)) return Number(text)
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

function messageRef(message: PersistedMessage): SearchRef {
  return {
    label: `${message.from_name || '消息'} · ${isoTime(message.send_time) || ''}`.trim(),
    action: { kind: 'message', message },
  }
}

function normalizeAtUserIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(item => String(item).trim()).filter(Boolean))]
}

function contactTargetName(im: ReturnType<typeof useImStore>, id: string): string {
  const contact = im.contacts.find(item => item.id === id)
  if (contact?.name) return contact.name
  const friend = im.friends.find(item => String(item?.userId ?? '') === id)
  if (friend) return String(friend.name || friend.userName || friend.loginId || id)
  const group = im.groups.find(item => String(item?.groupId ?? item?.id ?? '') === id)
  if (group) return String(group.groupName || group.name || id)
  return id
}

function prepareMessage(args: Record<string, unknown>): PreparedPendingAction {
  const im = useImStore()
  const text = String(args.text ?? '')
  if (!text.trim()) throw new Error('消息内容不能为空')
  const sessionId = String(args.session_id ?? '').trim()
  const imUserId = String(args.im_user_id ?? '').trim()
  const fromType = Number(args.from_type)
  let target: ChatSession
  if (sessionId) {
    const session = im.sessions.find(item => item.id === sessionId)
    if (!session) throw new Error(`找不到会话「${sessionId}」，请先使用 list_sessions 查询`)
    target = session
  } else {
    if (!imUserId) throw new Error('请提供 session_id，或同时提供 im_user_id 与 from_type')
    if (!Number.isFinite(fromType) || fromType <= 0) throw new Error('使用 im_user_id 时必须提供有效的 from_type')
    target = {
      id: imUserId,
      name: contactTargetName(im, imUserId),
      type: fromType,
      preview: '',
      lastTime: 0,
      hasLocal: false,
    }
  }
  const atUserIds = normalizeAtUserIds(args.at_user_ids)
  return {
    args: {
      session_id: sessionId || undefined,
      im_user_id: target.id,
      from_type: target.type,
      target_name: target.name,
      text,
      at_user_ids: atUserIds,
    },
    preview: {
      title: '发送消息',
      fields: [
        { label: '目标会话', value: `${target.name}（${im.sessionTypeLabel(target.type)}）` },
        { label: '消息内容', value: text },
        ...(atUserIds.length ? [{ label: '@ 提醒', value: atUserIds.join('、') }] : []),
      ],
      risk: 'normal',
    },
  }
}

function resolveMessageTarget(args: Record<string, unknown>): ChatSession {
  const im = useImStore()
  const sessionId = String(args.session_id ?? '').trim()
  if (sessionId) {
    const latest = im.sessions.find(item => item.id === sessionId)
    if (latest) return latest
  }
  const id = String(args.im_user_id ?? '').trim()
  const type = Number(args.from_type)
  if (!id || !Number.isFinite(type) || type <= 0) {
    throw new Error(sessionId ? `找不到会话「${sessionId}」` : '发送目标无效')
  }
  return {
    id,
    name: String(args.target_name ?? '').trim() || contactTargetName(im, id),
    type,
    preview: '',
    lastTime: 0,
    hasLocal: false,
  }
}

/** T3 实现：聊天会话 / 消息工具。 */
export function registerImTools(registry: ToolRegistry): void {
  registry.register({
    name: 'list_sessions',
    kind: 'read',
    description: '列出当前 IM 会话，可按名称筛选；用于将会话名称解析为 session_id。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '会话名称关键词，不区分大小写' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
      required: [],
    },
    execute: async (args): Promise<ToolResult> => {
      try {
        const im = useImStore()
        const query = String(args.query ?? '').trim().toLowerCase()
        const limit = clampLimit(args.limit, 10, 50)
        const sessions = im.sortedSessions
          .filter(session => !query || session.name.toLowerCase().includes(query))
          .slice(0, limit)
        return {
          ok: true,
          summary: sessions.length ? `找到 ${sessions.length} 个会话。` : '未找到匹配会话。',
          data: {
            count: sessions.length,
            results: sessions.map(session => ({
              id: session.id,
              name: session.name,
              type: session.type,
              typeLabel: im.sessionTypeLabel(session.type),
              unread: im.unreadOf(session.id),
              updatedAt: isoTime(session.lastTime),
            })),
          },
          refs: sessions.map(session => ({
            label: session.name,
            action: { kind: 'session', session },
          })),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `列出会话失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'search_messages',
    kind: 'read',
    description: '搜索本地 SQLite 消息索引，返回会话、发送人、时间与纯文本片段。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '消息全文关键词' },
        session_id: { type: 'string', description: '可选，仅搜索指定会话' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
      },
      required: ['query'],
    },
    execute: async (args, ctx): Promise<ToolResult> => {
      const query = String(args.query ?? '').trim()
      if (!query) return { ok: false, summary: '搜索消息失败：关键词不能为空', error: '请提供 query' }
      try {
        const accountId = authService.getCurrentUserId() || ctx.accountId
        if (!accountId) throw new Error('当前云上越秀账号未登录')
        const limit = clampLimit(args.limit, 10, 30)
        const sessionId = String(args.session_id ?? '').trim() || undefined
        const page = await searchMessages(accountId, query, { sessionId, limit })
        const im = useImStore()
        const messages = page.messages.slice(0, limit)
        return {
          ok: true,
          summary: messages.length
            ? `在本地消息索引中找到 ${messages.length} 条结果。`
            : '本地消息索引无结果。索引只覆盖已同步到本机的消息；可在全局搜索或聊天页拉取更多历史后再查。',
          data: {
            count: messages.length,
            hasMore: page.hasMore,
            results: messages.map((message) => {
              const session = im.sessions.find(item => item.id === message.sessionId)
              return {
                session_id: message.sessionId,
                session_name: session?.name || message.to_name || message.from_name || '会话',
                session_type: message.sessionType,
                msg_id: message.msg_id,
                sender: message.from_name || message.from_id || '',
                send_time: isoTime(message.send_time),
                snippet: (messageText(Number(message.msg_type), message.content) || '[无文本内容]').slice(0, 200),
              }
            }),
          },
          refs: messages.map(messageRef),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `搜索消息失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'read_messages',
    kind: 'read',
    description: '读取指定会话的近期消息，优先使用本地缓存，不足时只读拉取一页服务端历史；不返回附件内容。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '目标会话 ID' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        before: { type: 'string', description: '可选，ISO 时间或毫秒时间戳；只返回早于该时刻的消息' },
      },
      required: ['session_id'],
    },
    execute: async (args, ctx): Promise<ToolResult> => {
      const sessionId = String(args.session_id ?? '').trim()
      if (!sessionId) return { ok: false, summary: '读取消息失败：session_id 不能为空', error: '缺少 session_id' }
      const limit = clampLimit(args.limit, 20, 50)
      const before = beforeTime(args.before)
      if (before !== null && !Number.isFinite(before)) {
        return { ok: false, summary: '读取消息失败：before 不是合法的 ISO 时间或毫秒时间戳', error: 'before 格式错误' }
      }
      try {
        const im = useImStore()
        const session = im.sessions.find(item => item.id === sessionId)
        if (!session) {
          return {
            ok: false,
            summary: `找不到会话「${sessionId}」，请先使用 list_sessions 获取有效会话。`,
            error: '找不到会话',
          }
        }
        const accountId = authService.getCurrentUserId() || ctx.accountId
        if (!accountId) throw new Error('当前云上越秀账号未登录')
        const stored = before === null
          ? await loadSessionMessages(accountId, sessionId, limit)
          : await loadMessagesBefore(accountId, sessionId, before, limit)
        const byId = new Map<string, PersistedMessage>()
        for (const message of [...stored, ...im.messages.filter(item => item.sessionId === sessionId)]) {
          if (before !== null && Number(message.send_time) >= before) continue
          byId.set(message.msg_id, message)
        }
        let remoteWarning = ''
        if (byId.size < limit) {
          try {
            const history = await fetchHistory(sessionId, session.type, {
              limit,
              dateTime: before ?? Date.now(),
              signal: ctx.signal,
            })
            for (const message of history.messages) {
              if (before !== null && Number(message.send_time) >= before) continue
              const persisted: PersistedMessage = {
                ...message,
                sessionId,
                sessionType: session.type,
              }
              byId.set(persisted.msg_id, persisted)
            }
          } catch (error) {
            remoteWarning = `服务端历史补充失败：${errorText(error)}`
          }
        }
        const messages = [...byId.values()]
          .sort((a, b) => Number(a.send_time) - Number(b.send_time))
          .slice(-limit)
        if (!messages.length && remoteWarning) {
          return { ok: false, summary: `读取消息失败：${remoteWarning}`.slice(0, 500), error: remoteWarning }
        }
        let remainingText = 6000
        const results = messages.map((message) => {
          const fullText = messageText(Number(message.msg_type), message.content) || '[无文本内容]'
          const text = fullText.slice(0, Math.min(500, remainingText))
          remainingText = Math.max(0, remainingText - text.length)
          return {
            msg_id: message.msg_id,
            sender: message.from_name || message.from_id || '',
            time: isoTime(message.send_time),
            text,
          }
        })
        return {
          ok: true,
          summary: `已按时间升序返回「${session.name}」的 ${messages.length} 条消息；图片、文件等仅显示类型和文件名，不含附件内容。${remoteWarning}`.slice(0, 500),
          data: {
            session_id: session.id,
            session_name: session.name,
            session_type: session.type,
            before: before === null ? null : new Date(before).toISOString(),
            count: results.length,
            results,
          },
          refs: messages.slice(-5).map(messageRef),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `读取消息失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'send_message',
    kind: 'write',
    description: '经人工确认后向现有会话或指定 IM 对象发送纯文本；长连接未就绪时直接失败，不重试、不排队。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '目标会话 ID；与 im_user_id/from_type 二选一' },
        im_user_id: { type: 'string', description: '目标用户、群组或服务号 ID' },
        from_type: { type: 'number', description: '目标类型，如 1 用户、2 群组' },
        text: { type: 'string', description: '要发送的完整纯文本' },
        at_user_ids: { type: 'array', items: { type: 'string' }, description: '可选，@ 提醒的用户 ID' },
      },
      required: ['text'],
    },
    prepare: async (args): Promise<PreparedPendingAction> => prepareMessage(args),
    execute: async (args, ctx: AiToolContext): Promise<ToolResult> => {
      if (ctx.confirmed !== true) {
        return { ok: false, summary: '消息未发送：尚未获得用户确认', error: '写操作必须由用户确认' }
      }
      try {
        const normalized = prepareMessage(args)
        const text = String(normalized.args.text)
        const atUserIds = normalizeAtUserIds(normalized.args.at_user_ids)
        const target = resolveMessageTarget(normalized.args)
        const store = useImStore() as unknown as SendCapableStore
        if (typeof store.sendTextTo !== 'function') {
          throw new Error('当前 IM 模块尚未提供 sendTextTo，消息未发送')
        }
        await store.sendTextTo(target, text, { atUserIds })
        return {
          ok: true,
          summary: `已发送到「${target.name}」`,
          data: { session_id: target.id, session_name: target.name, session_type: target.type },
          refs: [{ label: target.name, action: { kind: 'session', session: target } }],
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `发送失败：${message}`.slice(0, 500), error: message }
      }
    },
  })
}
