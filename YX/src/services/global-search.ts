/**
 * 全局综合搜索的数据源注册。
 *
 * 每个数据源独立搜索、独立限制数量、独立超时；面板先到先显示，单个源失败
 * 不影响其它分组。本地源（会话/消息/联系人/OAB/邮件/日程/收藏）关键词不出
 * 本机，网络源（云盘/共享/待办/应用）会把关键词发到对应服务。
 */
import type { ContactEntry } from './contact-client'
import type { DiskFile } from './disk-client'
import { authService } from './auth'
import { panItemToDiskFile, listMyShares, listReceivedShares, searchDiskIndex, type PanShareItem } from './disk-pan'
import { loadApps, type AppEntry } from './app-client'
import { loadAccount, mailSearch, type MailSearchHit } from './mail'
import { calendarSearch, type CalendarEvent } from './calendar'
import { oabSearchLocal, type OabMemberHit } from './oab'
import { listTodos, todoUrl, type TodoItem } from './im/todo'
import { messageText } from './im/content'
import type { Favorite } from './im/favorites'
import type { PersistedMessage } from './im/store'
import type { ChatSession } from '../stores/im'

/** 统一的搜索结果动作，由 App.vue 按 kind 跳转。 */
export type SearchAction =
  | { kind: 'session'; session: ChatSession }
  | { kind: 'message'; message: PersistedMessage }
  | { kind: 'contact'; contact: ContactEntry }
  | { kind: 'oab'; member: OabMemberHit }
  | { kind: 'mail'; hit: MailSearchHit }
  | { kind: 'calendar'; event: CalendarEvent }
  | { kind: 'disk'; file: DiskFile }
  | { kind: 'share'; share: PanShareItem }
  | { kind: 'todo'; url: string; item: TodoItem }
  | { kind: 'app'; app: AppEntry }
  | { kind: 'favorite'; favorite: Favorite }

export interface SearchItem {
  key: string
  source: string
  title: string
  sub?: string
  /** Unix 毫秒，用于右上角时间 */
  time?: number
  /** 纯文本片段，展示时按关键词高亮 */
  snippet?: string
  /** 没有头像时展示的 emoji/字符图标 */
  icon?: string
  avatarId?: string
  avatarType?: number
  action: SearchAction
}

export interface SearchSource {
  id: string
  label: string
  /** 每组最多展示多少条 */
  limit: number
  /** 单源超时，默认 1200ms */
  timeout?: number
  search(keyword: string): Promise<SearchItem[]>
}

export interface GlobalSearchContext {
  im: {
    sessions: ChatSession[]
    sessionTypeLabel(type: number): string
    searchMessages(keyword: string): Promise<PersistedMessage[]>
    searchContacts(keyword: string): Promise<ContactEntry[]>
  }
  favorites: {
    items: Favorite[]
  }
}

function contactKindLabel(kind: ContactEntry['kind']): string {
  switch (kind) {
    case 'user': return '联系人'
    case 'group': return '群组'
    case 'org': return '部门'
    case 'serviceno': return '服务号'
    case 'robot': return '机器人'
    default: return ''
  }
}

function timestamp(value: string | null | undefined): number {
  if (!value) return 0
  const parsed = new Date(value).getTime()
  return Number.isFinite(parsed) ? parsed : 0
}

function mailKindLabel(kind: MailSearchHit['kind']): string {
  switch (kind) {
    case 'archive': return '本地归档'
    case 'draft': return '草稿'
    case 'outbox': return '待发送'
    default: return ''
  }
}

function mailTime(hit: MailSearchHit): number {
  return timestamp(hit.date)
}

function calendarSub(event: CalendarEvent): string {
  const parts: string[] = []
  if (event.allDay) parts.push('全天')
  if (event.location) parts.push(event.location)
  const attendees = event.attendees.map((person) => person.name || person.email).filter(Boolean)
  if (attendees.length) parts.push(attendees.slice(0, 2).join('、'))
  return parts.join(' · ')
}

/** 收藏正文压成一段可搜索文本。 */
function favoriteText(favorite: Favorite): string {
  if (typeof favorite.content === 'string') return favorite.content
  const value = favorite.content as any
  if (!value) return ''
  for (const key of ['brief', 'msg_content', 'title', 'file_name', 'addr', 'blogContent', 'url']) {
    const text = value[key]
    if (typeof text === 'string' && text.trim()) return text
  }
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function favoriteTypeLabel(contentType: number): string {
  const map: Record<number, string> = {
    1: '文字',
    2: '语音',
    3: '图片',
    4: '视频',
    5: '链接',
    6: '文件',
    7: '云盘分享',
    8: '动态',
    9: '富文本',
    10: '位置',
    11: '合并转发',
    12: '服务号',
    28: '表情',
  }
  return map[contentType] || '收藏'
}

/* ---------------- 云盘共享 ---------------- */

interface ShareEntry {
  share: PanShareItem
  way: 1 | 2
}

let shareCache: { account: string; at: number; items: ShareEntry[] } | null = null
const SHARE_TTL = 60_000

async function loadShareEntries(): Promise<ShareEntry[]> {
  const account = authService.getCurrentUserId()
  if (
    shareCache &&
    shareCache.account === account &&
    Date.now() - shareCache.at < SHARE_TTL
  ) {
    return shareCache.items
  }
  const [mine, received] = await Promise.allSettled([listMyShares(), listReceivedShares()])
  const items: ShareEntry[] = []
  if (mine.status === 'fulfilled') {
    for (const share of mine.value) items.push({ share: { ...share, way: 1 }, way: 1 })
  }
  if (received.status === 'fulfilled') {
    for (const share of received.value) items.push({ share: { ...share, way: 2 }, way: 2 })
  }
  if (mine.status === 'rejected' && received.status === 'rejected') {
    throw mine.reason instanceof Error ? mine.reason : new Error(String(mine.reason))
  }
  shareCache = { account, at: Date.now(), items }
  return items
}

function searchShares(keyword: string, limit = 5): Promise<SearchItem[]> {
  const lower = keyword.toLowerCase()
  return loadShareEntries().then((items) =>
    items
      .filter((entry) => {
        const title = entry.share.title || ''
        return title.toLowerCase().includes(lower)
      })
      .sort((a, b) => Number(b.share.createdAt || 0) - Number(a.share.createdAt || 0))
      .slice(0, limit)
      .map((entry) => ({
        key: `share:${entry.way}:${entry.share.id}`,
        source: 'share',
        title: entry.share.title || '未命名分享',
        sub: [
          entry.way === 1 ? '我的共享' : '共享给我',
          entry.share.creatorName || '',
          entry.share.resourceType === 'D' ? '目录' : '文件',
        ].filter(Boolean).join(' · '),
        time: Number(entry.share.createdAt || 0),
        icon: '🔗',
        action: { kind: 'share', share: entry.share },
      })),
  )
}

/* ---------------- 云盘文件 ---------------- */

async function searchDisk(keyword: string, limit = 8): Promise<SearchItem[]> {
  const name = await searchDiskIndex(keyword, { page: 1, limit: 5, type: 1 }).catch(() => null)
  const content =
    keyword.trim().length >= 2
      ? await searchDiskIndex(keyword, { page: 1, limit: 5, type: 2 }).catch(() => null)
      : null
  const hits: Array<{ file: DiskFile; match: 'name' | 'content' }> = []
  for (const item of name?.items || []) hits.push({ file: panItemToDiskFile(item), match: 'name' })
  if (content) {
    const seen = new Set(hits.map((hit) => hit.file.id))
    for (const item of content.items) {
      const file = panItemToDiskFile(item)
      if (!file.id || seen.has(file.id)) continue
      seen.add(file.id)
      hits.push({ file, match: 'content' })
    }
  }
  return hits.slice(0, limit).map((hit) => ({
    key: `disk:${hit.file.id}`,
    source: 'disk',
    title: hit.file.name,
    sub: [hit.file.path, hit.match === 'content' ? '正文命中' : ''].filter(Boolean).join(' · '),
    time: Number(hit.file.updateTime || 0),
    snippet: hit.match === 'content' ? hit.file.content : undefined,
    icon: hit.file.type === 'D' ? '📁' : '📄',
    action: { kind: 'disk', file: hit.file },
  }))
}

/* ---------------- 待办 / 应用 ---------------- */

async function searchTodos(keyword: string, limit = 5): Promise<SearchItem[]> {
  const tabs: Array<'todo' | 'read' | 'done'> = ['todo', 'read', 'done']
  const settled = await Promise.allSettled(
    tabs.map((tab) => listTodos(tab, '', keyword, 1).then((result) => ({ tab, result }))),
  )
  const items: SearchItem[] = []
  for (const entry of settled) {
    if (entry.status !== 'fulfilled') continue
    const { tab, result } = entry.value
    for (const item of result.items) {
      const url = todoUrl(item.action)
      if (!url) continue
      items.push({
        key: `todo:${tab}:${item.id}`,
        source: 'todo',
        title: item.title || '待办',
        sub: [
          { todo: '待办', read: '待阅', done: '已办' }[tab],
          item.source || '',
          item.brief || '',
        ].filter(Boolean).join(' · '),
        snippet: item.brief || '',
        icon: '✓',
        action: { kind: 'todo', url, item },
      })
      if (items.length >= limit) return items
    }
  }
  return items
}

function searchApps(keyword: string, limit = 5): Promise<SearchItem[]> {
  const lower = keyword.toLowerCase()
  return loadApps().then((apps) =>
    apps
      .filter((app) =>
        app.name.toLowerCase().includes(lower) ||
        app.category.toLowerCase().includes(lower) ||
        (app.code || '').toLowerCase().includes(lower),
      )
      .slice(0, limit)
      .map((app) => ({
        key: `app:${app.id}`,
        source: 'app',
        title: app.name,
        sub: app.category,
        icon: '🧩',
        action: { kind: 'app', app },
      })),
  )
}

/* ---------------- 收藏 ---------------- */

function searchFavorites(
  favorites: Favorite[],
  keyword: string,
  limit = 5,
): SearchItem[] {
  const lower = keyword.toLowerCase()
  return favorites
    .filter((item) => {
      const haystack = [
        item.sourceName,
        item.sourceDisplayName,
        item.keyword,
        favoriteText(item),
      ].join(' ').toLowerCase()
      return haystack.includes(lower)
    })
    .slice(0, limit)
    .map((item) => {
      const text = favoriteText(item)
      return {
        key: `favorite:${item.itemId}`,
        source: 'favorite',
        title: text || item.keyword || item.sourceDisplayName || item.sourceName || '收藏',
        sub: [
          item.sourceDisplayName || item.sourceName || '收藏',
          favoriteTypeLabel(Number(item.contentType)),
        ].filter(Boolean).join(' · '),
        snippet: text && text !== (item.keyword || '') ? text : undefined,
        icon: '★',
        action: { kind: 'favorite', favorite: item },
      }
    })
}

/** 构造全部数据源；由 GlobalSearch 在 setup 时调用一次。 */
export function createSearchSources(ctx: GlobalSearchContext): SearchSource[] {
  return [
    {
      id: 'session',
      label: '会话',
      limit: 6,
      search: async (keyword) => {
        const lower = keyword.toLowerCase()
        return ctx.im.sessions
          .filter((session) => session.name.toLowerCase().includes(lower))
          .slice(0, 6)
          .map((session) => ({
            key: `session:${session.id}`,
            source: 'session',
            title: session.name,
            sub: ctx.im.sessionTypeLabel(session.type),
            avatarId: session.id,
            avatarType: session.type,
            action: { kind: 'session', session },
          }))
      },
    },
    {
      id: 'message',
      label: '聊天记录',
      limit: 6,
      search: async (keyword) => {
        const messages = await ctx.im.searchMessages(keyword)
        return messages.slice(0, 6).map((message) => {
          const session = ctx.im.sessions.find((item) => item.id === message.sessionId)
          return {
            key: `message:${message.msg_id}`,
            source: 'message',
            title: session?.name || message.to_name || message.from_name || '会话',
            sub: message.from_name || '',
            time: Number(message.send_time || 0),
            snippet: messageText(Number(message.msg_type), message.content) || '[无文本内容]',
            avatarId: message.sessionId,
            avatarType: message.sessionType,
            action: { kind: 'message', message },
          }
        })
      },
    },
    {
      id: 'contact',
      label: '联系人',
      limit: 6,
      search: async (keyword) => {
        const contacts = await ctx.im.searchContacts(keyword)
        return contacts.slice(0, 6).map((contact) => ({
          key: `contact:${contact.kind}:${contact.id}`,
          source: 'contact',
          title: contact.name,
          sub: [contactKindLabel(contact.kind), contact.dept || contact.company].filter(Boolean).join(' · '),
          avatarId: contact.id,
          avatarType: contact.fromType,
          action: { kind: 'contact', contact },
        }))
      },
    },
    {
      id: 'oab',
      label: '企业通讯录',
      limit: 6,
      search: async (keyword) => {
        const members = await oabSearchLocal(keyword, { limit: 6 })
        return members.filter((member) => !!member.email).slice(0, 6).map((member) => ({
          key: `oab:${member.id}:${member.email}`,
          source: 'oab',
          title: member.name,
          sub: [member.deptName, member.email].filter(Boolean).join(' · '),
          avatarId: member.id,
          avatarType: 1,
          action: { kind: 'oab', member },
        }))
      },
    },
    {
      id: 'mail',
      label: '邮件',
      limit: 6,
      search: async (keyword) => {
        const email = loadAccount()?.email
        if (!email) return []
        const hits = await mailSearch(email, keyword, 6)
        return hits.slice(0, 6).map((hit) => ({
          key: `mail:${hit.kind}:${hit.mailbox}:${hit.uid}:${hit.id}`,
          source: 'mail',
          title: hit.subject || '(无主题)',
          sub: [
            mailKindLabel(hit.kind),
            hit.fromName || hit.from,
            hit.mailbox,
          ].filter(Boolean).join(' · '),
          time: mailTime(hit),
          snippet: hit.snippet || undefined,
          icon: '✉',
          action: { kind: 'mail', hit },
        }))
      },
    },
    {
      id: 'calendar',
      label: '日程',
      limit: 6,
      search: async (keyword) => {
        const email = loadAccount()?.email
        if (!email) return []
        const events = await calendarSearch(email, keyword, 6)
        return events.slice(0, 6).map((event) => ({
          key: `calendar:${event.href}:${event.startAt}`,
          source: 'calendar',
          title: event.summary || '日程',
          sub: calendarSub(event),
          time: event.startAt,
          snippet: event.description || undefined,
          icon: '📅',
          action: { kind: 'calendar', event },
        }))
      },
    },
    {
      id: 'disk',
      label: '云盘',
      limit: 8,
      search: (keyword) => searchDisk(keyword),
    },
    {
      id: 'share',
      label: '共享',
      limit: 5,
      search: (keyword) => searchShares(keyword),
    },
    {
      id: 'todo',
      label: '待办',
      limit: 5,
      search: (keyword) => searchTodos(keyword),
    },
    {
      id: 'app',
      label: '应用',
      limit: 5,
      search: (keyword) => searchApps(keyword),
    },
    {
      id: 'favorite',
      label: '收藏',
      limit: 5,
      search: (keyword) => Promise.resolve(searchFavorites(ctx.favorites.items, keyword)),
    },
  ]
}
