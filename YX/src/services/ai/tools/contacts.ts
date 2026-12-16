import { useImStore } from '../../../stores/im'
import {
  contactService,
  type ContactEntry,
  type ContactKind,
  type LinkUserDetail,
} from '../../contact-client'
import { oabSearchLocal, type OabMemberHit } from '../../oab'
import type { SearchRef, ToolRegistry, ToolResult } from '../types'

interface PersonResult {
  name: string
  email?: string
  im_user_id?: string
  from_type?: number
  kind?: ContactKind
  dept?: string
  deptName?: string
  desc?: string
  company?: string
  source: string
}

interface ContactResultEntry {
  person: PersonResult
  oab?: OabMemberHit
  contact?: ContactEntry
}

interface ContactSearchOutcome {
  entries: ContactResultEntry[]
  oabSearched: boolean
  oabFailed: boolean
  imFailed: boolean
}

type ContactScope = 'all' | 'oab' | 'im' | 'org'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clampLimit(value: unknown, fallback = 8, maximum = 20): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(maximum, Math.floor(parsed)))
}

function mergeSource(current: string, next: 'oab' | 'im'): string {
  const sources = new Set(current.split('+').filter(Boolean))
  sources.add(next)
  return ['oab', 'im'].filter(item => sources.has(item)).join('+')
}

async function searchContactSources(
  query: string,
  scope: ContactScope,
  limit: number,
): Promise<ContactSearchOutcome> {
  const im = useImStore()
  const wantOab = scope === 'all' || scope === 'oab'
  const wantIm = scope === 'all' || scope === 'im' || scope === 'org'
  const [oabResult, imResult] = await Promise.allSettled([
    wantOab ? oabSearchLocal(query, { limit }) : Promise.resolve([]),
    wantIm ? im.searchContacts(query) : Promise.resolve([]),
  ])

  const entries: ContactResultEntry[] = []
  const findEntry = (email?: string, imUserId?: string) => {
    const normalizedEmail = email?.trim().toLowerCase()
    return entries.find((entry) => {
      const sameEmail = normalizedEmail && entry.person.email?.toLowerCase() === normalizedEmail
      const sameImId = imUserId && entry.person.im_user_id === imUserId
      return Boolean(sameEmail || sameImId)
    })
  }

  if (oabResult.status === 'fulfilled') {
    for (const member of oabResult.value.slice(0, limit)) {
      const email = member.email.trim()
      const existing = findEntry(email)
      if (existing) {
        existing.oab = member
        existing.person.dept = existing.person.dept || member.deptName
        existing.person.source = mergeSource(existing.person.source, 'oab')
        continue
      }
      entries.push({
        person: {
          name: member.name || email || member.id,
          email: email || undefined,
          dept: member.deptName || undefined,
          deptName: member.deptName || undefined,
          source: 'oab',
        },
        oab: member,
      })
    }
  }

  if (imResult.status === 'fulfilled') {
    const contacts = scope === 'org'
      ? imResult.value.filter(contact => contact.kind === 'org')
      : imResult.value
    for (const contact of contacts.slice(0, limit)) {
      const email = contact.email?.trim()
      const existing = findEntry(email, contact.id)
      if (existing) {
        existing.contact = contact
        existing.person = {
          ...existing.person,
          name: existing.person.name || contact.name,
          email: existing.person.email || email || undefined,
          im_user_id: contact.id,
          from_type: contact.fromType,
          kind: contact.kind,
          dept: existing.person.dept || contact.dept || undefined,
          desc: contact.desc || undefined,
          company: existing.person.company || contact.company || undefined,
          source: mergeSource(existing.person.source, 'im'),
        }
        continue
      }
      entries.push({
        person: {
          name: contact.name || contact.id,
          email: email || undefined,
          im_user_id: contact.id,
          from_type: contact.fromType,
          kind: contact.kind,
          dept: contact.dept || undefined,
          desc: contact.desc || undefined,
          company: contact.company || undefined,
          source: 'im',
        },
        contact,
      })
    }
  }

  return {
    entries,
    oabSearched: wantOab,
    oabFailed: wantOab && oabResult.status === 'rejected',
    imFailed: wantIm && imResult.status === 'rejected',
  }
}

function contactRefs(entries: ContactResultEntry[]): SearchRef[] {
  const refs: SearchRef[] = []
  for (const entry of entries) {
    if (entry.oab) {
      refs.push({
        label: `${entry.person.name}（邮件通讯录）`,
        action: { kind: 'oab', member: entry.oab },
      })
    }
    if (entry.contact) {
      refs.push({
        label: `${entry.contact.name}（云越通讯录）`,
        action: { kind: 'contact', contact: entry.contact },
      })
    }
  }
  return refs
}

function detailDept(detail: LinkUserDetail): string | undefined {
  return detail.orgName || detail.deptName || detail.departmentName || undefined
}

function detailCompany(detail: LinkUserDetail): string | undefined {
  return detail.companyName || detail.address || detail.eName || undefined
}

/** T3 实现：联系人 / 通讯录工具。 */
export function registerContactTools(registry: ToolRegistry): void {
  registry.register({
    name: 'search_contacts',
    kind: 'read',
    description: '搜索本地邮件通讯录与云越 IM 通讯录，返回去重后的人员、群组或部门以及可点击深链。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '姓名、邮箱、账号或联系人 ID 关键词' },
        scope: { type: 'string', enum: ['all', 'oab', 'im', 'org'], default: 'all' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 8 },
      },
      required: ['query'],
    },
    execute: async (args): Promise<ToolResult> => {
      const query = String(args.query ?? '').trim()
      if (!query) return { ok: false, summary: '搜索联系人失败：关键词不能为空', error: '请提供 query' }
      const requestedScope = String(args.scope ?? 'all')
      const scope: ContactScope = ['all', 'oab', 'im', 'org'].includes(requestedScope)
        ? requestedScope as ContactScope
        : 'all'
      const limit = clampLimit(args.limit)
      try {
        const outcome = await searchContactSources(query, scope, limit)
        const entries = outcome.entries.slice(0, limit)
        const noOabHits = outcome.oabSearched && !outcome.oabFailed &&
          !entries.some(entry => entry.oab)
        const oabNotice = noOabHits
          ? '邮件通讯录无本地命中；若尚未同步，可到「通讯录 → 邮件通讯录 → 同步」后再查。'
          : ''
        const nameCounts = new Map<string, number>()
        for (const entry of entries) {
          const name = entry.person.name.trim()
          nameCounts.set(name, (nameCounts.get(name) || 0) + 1)
        }
        const duplicateNames = [...nameCounts.entries()]
          .filter(([, count]) => count > 1)
          .map(([name]) => name)
        const duplicateNotice = duplicateNames.length
          ? `存在同名联系人（${duplicateNames.join('、')}），必须让用户确认具体对象，不能自动选择。`
          : ''
        const failures = [
          outcome.oabFailed ? '邮件通讯录查询失败' : '',
          outcome.imFailed ? '云越通讯录查询失败' : '',
        ].filter(Boolean)
        if (!entries.length && failures.length === ((scope === 'all') ? 2 : 1)) {
          return {
            ok: false,
            summary: `搜索联系人失败：${failures.join('；')}`,
            error: failures.join('；'),
          }
        }
        const summary = entries.length
          ? `找到 ${entries.length} 条联系人结果（已按邮箱或 IM 用户 ID 去重）。${duplicateNotice}${oabNotice}${failures.length ? `部分来源失败：${failures.join('；')}。` : ''}`
          : `未找到匹配联系人。${oabNotice}${failures.length ? `失败来源：${failures.join('；')}。` : ''}`
        return {
          ok: true,
          summary: summary.slice(0, 500),
          data: {
            query,
            scope,
            count: entries.length,
            results: entries.map(entry => entry.person),
            duplicate_names: duplicateNames.length ? duplicateNames : undefined,
            oab_notice: oabNotice || undefined,
          },
          refs: contactRefs(entries),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `搜索联系人失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'get_contact',
    kind: 'read',
    description: '按邮箱、IM 用户 ID 或关键词读取单个联系人详情；需要手机号、岗位等详情时使用。',
    parameters: {
      type: 'object',
      properties: {
        email: { type: 'string', description: '联系人邮箱' },
        im_user_id: { type: 'string', description: '云越 IM 用户 ID' },
        query: { type: 'string', description: '姓名、邮箱或账号关键词' },
      },
      required: [],
    },
    execute: async (args): Promise<ToolResult> => {
      const email = String(args.email ?? '').trim()
      const imUserId = String(args.im_user_id ?? '').trim()
      const query = String(args.query ?? '').trim()
      const keyword = email || imUserId || query
      if (!keyword) {
        return {
          ok: false,
          summary: '读取联系人失败：请提供 email、im_user_id 或 query 中的至少一项',
          error: '缺少联系人定位条件',
        }
      }
      try {
        const outcome = await searchContactSources(keyword, 'all', 20)
        const normalizedEmail = email.toLowerCase()
        const entry = email || imUserId
          ? outcome.entries.find(item => normalizedEmail
            ? item.person.email?.toLowerCase() === normalizedEmail
            : item.person.im_user_id === imUserId)
          : outcome.entries.find(item => item.person.name.toLowerCase() === query.toLowerCase()) || outcome.entries[0]
        if (!entry) {
          const hint = outcome.oabSearched
            ? '邮件通讯录只覆盖本地已同步数据；如未同步，请到「通讯录 → 邮件通讯录 → 同步」。'
            : ''
          return {
            ok: false,
            summary: `未找到联系人「${keyword}」。${hint}`.slice(0, 500),
            error: '联系人不存在或尚未同步到本地',
          }
        }

        const person: PersonResult & {
          mobile?: string
          title?: string
        } = { ...entry.person }
        let detailWarning = ''
        const detailId = person.im_user_id
        if (detailId) {
          try {
            const detail = await contactService.getUserDetail(detailId)
            person.name = detail.name || detail.userName || person.name
            person.email = person.email || detail.email || undefined
            person.mobile = detail.mobile || detail.telephone || detail.homeTelephone || undefined
            person.dept = detailDept(detail) || person.dept
            person.company = detailCompany(detail) || person.company
            person.title = detail.positionalTitle || detail.postDescription || undefined
            person.im_user_id = detail.userId || detailId
            if (entry.contact) {
              entry.contact = {
                ...entry.contact,
                name: person.name,
                email: person.email,
                mobile: person.mobile,
                dept: person.dept,
                company: person.company,
              }
            }
          } catch (error) {
            detailWarning = `UAM 详情读取失败，已使用本地 OAB/IM 数据：${errorText(error)}`
          }
        }
        return {
          ok: true,
          summary: `已找到 ${person.name}${person.email ? `（${person.email}）` : ''}。${detailWarning}`.slice(0, 500),
          data: person,
          refs: contactRefs([entry]),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `读取联系人失败：${message}`.slice(0, 500), error: message }
      }
    },
  })
}
