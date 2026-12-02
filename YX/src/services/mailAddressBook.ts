/**
 * 邮件地址的显示名解析。
 *
 * 邮件头的 `from` / `to` / `cc` 只带邮箱（发件人额外有 `fromName`），界面上直接铺开
 * 会把正文挤下去。这里按邮箱查本地企业通讯录（`contacts.db`，只查不联网）换成姓名，
 * 查不到的继续显示原地址。
 */
import { oabNames } from './oab'

export interface MailAddress {
  email: string
  /** 邮件头里自带的显示名；没有就是空串 */
  name: string
}

/** 缓存键：不同账号的通讯录分开，`''` 表示查过但本地没有这个人。 */
const nameCache = new Map<string, string>()

function cacheKey(accountId: string | null | undefined, email: string): string {
  return `${(accountId ?? '').toLowerCase()}|${email.toLowerCase()}`
}

/**
 * 拆分地址串：逗号/分号分隔，引号与尖括号里的分隔符不算（`"Zhang, San" <z@a>`）。
 */
export function splitAddressList(raw: string): MailAddress[] {
  const parts: string[] = []
  let buffer = ''
  let quoted = false
  let angled = false
  for (const char of raw) {
    if (char === '"') quoted = !quoted
    else if (char === '<') angled = true
    else if (char === '>') angled = false
    if (!quoted && !angled && (char === ',' || char === ';' || char === '，' || char === '；' || char === '\n')) {
      parts.push(buffer)
      buffer = ''
      continue
    }
    buffer += char
  }
  parts.push(buffer)

  const seen = new Set<string>()
  const result: MailAddress[] = []
  for (const part of parts) {
    const text = part.trim()
    if (!text) continue
    const matched = text.match(/^([\s\S]*)<([^<>]+)>\s*$/)
    const email = (matched ? matched[2] : text).trim()
    if (!email) continue
    const lower = email.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    const name = matched ? matched[1].trim().replace(/^["']+|["']+$/g, '').trim() : ''
    result.push({ email, name })
  }
  return result
}

/**
 * 批量查本地通讯录里的姓名；返回 小写邮箱 → 姓名。
 * 已有缓存直接命中，查不到的记为空串（后续不再重复请求）。
 */
export async function resolveAddressNames(
  emails: string[],
  accountId?: string | null,
): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const missing: string[] = []
  for (const email of emails) {
    const lower = email.trim().toLowerCase()
    if (!lower) continue
    const cached = nameCache.get(cacheKey(accountId, lower))
    if (cached !== undefined) {
      if (cached) result[lower] = cached
    } else if (!missing.includes(lower)) {
      missing.push(lower)
    }
  }
  if (!missing.length) return result
  try {
    const hits = await oabNames(missing, accountId)
    const found = new Set<string>()
    for (const hit of hits) {
      const lower = hit.email.toLowerCase()
      found.add(lower)
      nameCache.set(cacheKey(accountId, lower), hit.name)
      result[lower] = hit.name
    }
    for (const email of missing) {
      if (!found.has(email)) nameCache.set(cacheKey(accountId, email), '')
    }
  } catch {
    // 通讯录不可用（没同步过 / 库异常）时保持邮箱显示，不影响看邮件
  }
  return result
}
