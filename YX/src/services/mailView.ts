import type { MailFolder, MailSummary } from './mail'

export type MailSortOrder = 'newest' | 'oldest'
export type MailDensity = 'standard' | 'compact'

export interface MailThread {
  key: string
  items: MailSummary[]
}

export interface MailConversationSection {
  key: string
  label: string
  groups: MailThread[]
}

export const MAIL_FOLDER_WIDTH_DEFAULT = 200
export const MAIL_LIST_WIDTH_DEFAULT = 330

/** 宽度偏好只接受有限且落在可拖动区间内的数值，损坏缓存一律回退默认值。 */
export function readMailWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return fallback
    const value = Number(raw)
    if (!Number.isFinite(value) || value < min || value > max) return fallback
    return Math.round(value)
  } catch {
    return fallback
  }
}

export function saveMailWidth(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(Math.round(value)))
  } catch {
    // 隐私模式或配额不足不影响当前会话里的列宽。
  }
}

export function readMailSortOrder(mailbox: string): MailSortOrder {
  if (!mailbox) return 'newest'
  try {
    return localStorage.getItem(`yx.mail.view.sort.${mailbox}`) === 'oldest' ? 'oldest' : 'newest'
  } catch {
    return 'newest'
  }
}

export function saveMailSortOrder(mailbox: string, order: MailSortOrder): void {
  if (!mailbox) return
  try {
    localStorage.setItem(`yx.mail.view.sort.${mailbox}`, order)
  } catch {
    // 排序只是视图偏好，写入失败不阻断邮件操作。
  }
}

export function readMailDensity(): MailDensity {
  try {
    return localStorage.getItem('yx.mail.view.density') === 'compact' ? 'compact' : 'standard'
  } catch {
    return 'standard'
  }
}

export function saveMailDensity(density: MailDensity): void {
  try {
    localStorage.setItem('yx.mail.view.density', density)
  } catch {
    // 密度只是视图偏好，写入失败不阻断邮件操作。
  }
}

/** 系统属性优先，显示名用于兼容不同服务端的本地化文件夹。 */
export function mailFolderIcon(folder: MailFolder): string {
  const attributes = folder.attributes.map((item) => item.toLowerCase()).join(' ')
  const name = folder.name.toLowerCase()
  const display = folder.display.trim().toLowerCase()
  const has = (...words: string[]) =>
    words.some((word) => attributes.includes(word) || name.includes(word) || display.includes(word))

  if (has('\\inbox', 'inbox', '收件箱')) return 'mail'
  if (has('\\sent', 'sent', '已发送', '已发邮件')) return 'send'
  if (has('\\drafts', 'draft', '草稿')) return 'edit'
  if (has('\\trash', 'trash', 'deleted', '已删除', '垃圾箱')) return 'trash'
  if (has('\\archive', 'archive', '归档')) return 'archive'
  if (has('\\junk', 'junk', 'spam', '垃圾邮件', '垃圾')) return 'folder'
  return 'folder'
}

function newestOf(group: MailThread): MailSummary | undefined {
  return group.items[0]
}

function compareGroupDate(a: MailThread, b: MailThread, order: MailSortOrder): number {
  const left = newestOf(a)
  const right = newestOf(b)
  const leftDate = left?.date ? Date.parse(left.date) : 0
  const rightDate = right?.date ? Date.parse(right.date) : 0
  const leftTime = Number.isFinite(leftDate) ? leftDate : 0
  const rightTime = Number.isFinite(rightDate) ? rightDate : 0
  const direction = order === 'newest' ? -1 : 1
  if (leftTime !== rightTime) return (leftTime - rightTime) * direction
  return ((left?.uid ?? 0) - (right?.uid ?? 0)) * direction
}

/**
 * 只复制并整理会话视图：筛选不会删掉会话成员，也不会回写 messages/extraMessages，
 * 因而展开会话和 loadRelatedThreads 仍使用完整原始数据。
 */
export function viewConversations(
  groups: MailThread[],
  query: string,
  unreadOnly: boolean,
  order: MailSortOrder,
): MailThread[] {
  const needle = query.trim().toLocaleLowerCase()
  return groups
    .filter((group) => {
      if (unreadOnly && !group.items.some((item) => !item.seen)) return false
      if (!needle) return true
      return group.items.some((item) =>
        `${item.fromName || ''}\n${item.from || ''}\n${item.subject || ''}`
          .toLocaleLowerCase()
          .includes(needle),
      )
    })
    .map((group) => ({ ...group, items: [...group.items] }))
    .sort((a, b) => compareGroupDate(a, b, order))
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function dateGroupLabel(value: string | null, now: Date): string {
  if (!value) return '更早'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '更早'
  const today = startOfDay(now)
  const day = startOfDay(date)
  if (day === today) return '今天'
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (day === startOfDay(yesterdayDate)) return '昨天'
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const weekday = weekStart.getDay() || 7
  weekStart.setDate(weekStart.getDate() - weekday + 1)
  if (day >= weekStart.getTime() && day < today) return '本周'
  return '更早'
}

/** 分组只包装现有数组，不改变会话行的相对顺序。 */
export function groupConversationsByDate(groups: MailThread[], now = new Date()): MailConversationSection[] {
  const sections: MailConversationSection[] = []
  const byLabel = new Map<string, MailConversationSection>()
  for (const group of groups) {
    const label = dateGroupLabel(newestOf(group)?.date ?? null, now)
    let section = byLabel.get(label)
    if (!section) {
      section = { key: label, label, groups: [] }
      byLabel.set(label, section)
      sections.push(section)
    }
    section.groups.push(group)
  }
  return sections
}

const AVATAR_PALETTES = [
  { background: 'var(--primary-soft)', color: 'var(--primary-soft-text)' },
  { background: 'var(--info-soft)', color: 'var(--info-text)' },
  { background: 'var(--success-soft)', color: 'var(--success)' },
  { background: 'var(--warning-soft)', color: 'var(--warning-text)' },
  { background: 'var(--danger-soft)', color: 'var(--danger)' },
  { background: 'var(--chip-bg)', color: 'var(--chip-text)' },
] as const

/** 稳定哈希到六组语义色板，浅深色主题都沿用现有主题令牌。 */
export function mailAvatarStyle(value: string): Record<string, string> {
  let hash = 2166136261
  for (const char of value.trim().toLocaleLowerCase()) {
    hash ^= char.codePointAt(0) ?? 0
    hash = Math.imul(hash, 16777619)
  }
  return { ...AVATAR_PALETTES[(hash >>> 0) % AVATAR_PALETTES.length] }
}

export function mailAvatarInitial(value: string): string {
  const normalized = value.trim().replace(/^['"“”<]+/, '')
  return Array.from(normalized)[0]?.toLocaleUpperCase() || '?'
}
