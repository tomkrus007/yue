/**
 * 云越通讯录：企业组织架构（UAM `v1/organizations/*`）。
 *
 * 层级以 `v2/organizations/{orgId}/suborgs` 为准（懒加载，子部门自带正确的父级），
 * 而不是 `v1/organizations/list` 的 parentId：实测生产库有一批节点的 parentId
 * 指向列表里不存在的部门，按它拼树会冒出几百个顶层节点。
 *
 * `v1/organizations/list` 仍要拉全（约 5 MB）：用来找 12 个顶层板块、做部门名
 * 本地搜索，并缓存在本地 SQLite（`im_state` 的 `org` scope）。打开先读缓存秒开，
 * 点「刷新」才回源；部门成员按需拉取（官方单页 800 人），只留内存。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { authService } from '../services/auth'
import { contactService } from '../services/contact-client'
import { getServerPaths } from '../services/config'
import { httpJson } from '../services/http'
import { getState, putState } from '../services/im/store'

export interface OrgUnit {
  id: string
  name: string
  parentId: string
  fullCode: string
  /** 原版字段：是否机构（不代表一定有子部门，只作为展开提示） */
  isBranch: boolean
}

export interface OrgMember {
  id: string
  name: string
  email: string
  mobile: string
  /** 岗位 */
  post: string
  orgId: string
  deptName: string
  raw?: any
}

export interface OrgDeptHit {
  unit: OrgUnit
  path: string
}

export interface OrgMemberPage {
  members: OrgMember[]
  total: number
  fetchedAt: number
  /** 已经拉完（人数到顶或翻页没有新增） */
  exhausted: boolean
}

const CACHE_SCOPE = 'org'
const CACHE_KEY = 'tree'
const CACHE_VERSION = 2
const EXPANDED_KEY = 'orgDirectory.expanded'
const PAGE_SIZE = 800
/** 原版 otherOtherEnterpriseTree 调 suborgs 时使用 limit=500，避开服务端默认 10 条。 */
const SUBORG_PAGE_SIZE = 500
const MAX_SUBORG_PAGES = 1000
const MAX_DEPT_HITS = 200

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function uamBase(): string {
  return String(getServerPaths().uamApiUri || '').replace(/\/+$/, '')
}

/** 接口既可能直接回数组，也可能包一层 `{ code, data }`。 */
function pickList(data: any): any[] {
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.data)) return data.data
  if (Array.isArray(data?.data?.list)) return data.data.list
  if (Array.isArray(data?.data?.orgs)) return data.data.orgs
  if (Array.isArray(data?.data?.users)) return data.data.users
  if (Array.isArray(data?.list)) return data.list
  if (Array.isArray(data?.orgs)) return data.orgs
  if (Array.isArray(data?.users)) return data.users
  return []
}

function toUnit(raw: any, fallbackParent = ''): OrgUnit | null {
  const id = String(raw?.orgId ?? raw?.id ?? '').trim()
  if (!id) return null
  return {
    id,
    name: String(raw?.name ?? raw?.orgName ?? '').trim() || id,
    parentId: String(raw?.parentId ?? raw?.parentOrgId ?? fallbackParent ?? '').trim() || fallbackParent,
    fullCode: String(raw?.fullCode ?? raw?.code ?? '').trim(),
    isBranch: raw?.isBranch === true,
  }
}

function loadExpanded(): string[] {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY)
    const value = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export const useOrgDirectoryStore = defineStore('orgDirectory', () => {
  /** 全量组织列表（找顶层板块 + 本地部门搜索）。 */
  const units = ref<OrgUnit[]>([])
  /** 搜索结果里出现、但全量列表没有的部门（保持路径可解析）。 */
  const extraUnits = ref<OrgUnit[]>([])
  const loading = ref(false)
  const error = ref('')
  /** 组织树缓存时间（Unix 秒），0 表示还没拉到过。 */
  const fetchedAt = ref(0)
  const initialized = ref(false)
  /** 当前数据属于哪个账号：换账号后必须重新读缓存，不能沿用上一个人的组织树。 */
  const loadedAccount = ref('')

  /** 已加载的子部门：以接口为准，key 为父部门 id。 */
  const childrenCache = ref<Record<string, OrgUnit[]>>({})
  const childrenLoading = ref<Record<string, boolean>>({})
  const childrenError = ref<Record<string, string>>({})

  const expanded = ref<string[]>(loadExpanded())
  const expandedSet = computed(() => new Set(expanded.value))

  /** 当前选中的部门（右栏展示成员），选中成员时不清空，方便返回。 */
  const selectedDeptId = ref('')
  const selectedMember = ref<OrgMember | null>(null)

  const pages = ref<Record<string, OrgMemberPage>>({})
  const pageLoading = ref<Record<string, boolean>>({})
  const pageError = ref<Record<string, string>>({})

  const keyword = ref('')
  const searching = ref(false)
  const searchError = ref('')
  const deptHits = ref<OrgDeptHit[]>([])
  const memberHits = ref<OrgMember[]>([])
  let searchSeq = 0

  /** 全量列表 + 已加载子部门 + 搜索补录，按 id 合并。 */
  const allUnits = computed(() => {
    const map = new Map<string, OrgUnit>()
    for (const unit of units.value) map.set(unit.id, unit)
    for (const list of Object.values(childrenCache.value)) {
      for (const unit of list) map.set(unit.id, unit)
    }
    for (const unit of extraUnits.value) {
      if (!map.has(unit.id)) map.set(unit.id, unit)
    }
    return map
  })

  /** 顶层板块：parentId 为空（或指向自己）。 */
  const roots = computed(() =>
    units.value.filter((unit) => !unit.parentId || unit.parentId === unit.id),
  )

  /** 全量列表里出现过的父级 id（子部门还没加载时的展开提示）。 */
  const knownParentIds = computed(() => {
    const set = new Set<string>()
    for (const unit of units.value) if (unit.parentId) set.add(unit.parentId)
    for (const unit of extraUnits.value) if (unit.parentId) set.add(unit.parentId)
    return set
  })

  /** 全量列表里出现过的 fullCode 前缀（用来发现列表缺失的中间机构）。 */
  const knownPrefixes = computed(() => {
    const set = new Set<string>()
    for (const unit of units.value) {
      if (!unit.fullCode) continue
      const parts = unit.fullCode.split('.')
      for (let i = 1; i < parts.length; i += 1) set.add(parts.slice(0, i).join('.'))
    }
    return set
  })

  const selectedDept = computed(() =>
    selectedDeptId.value ? allUnits.value.get(selectedDeptId.value) || null : null,
  )

  function children(orgId: string): OrgUnit[] {
    return childrenCache.value[orgId] || []
  }

  function isChildrenLoaded(orgId: string): boolean {
    return Object.prototype.hasOwnProperty.call(childrenCache.value, orgId)
  }

  function isLoadingChildren(orgId: string): boolean {
    return !!childrenLoading.value[orgId]
  }

  function childrenLoadError(orgId: string): string {
    return childrenError.value[orgId] || ''
  }

  /**
   * 是否显示展开箭头：已加载看真实子部门数；未加载时用全量列表的父子关系、
   * fullCode 前缀和 isBranch 做提示（宁可多给箭头，别把中间机构藏起来）。
   */
  function hasChildrenHint(unit: OrgUnit): boolean {
    if (isChildrenLoaded(unit.id)) return children(unit.id).length > 0
    if (unit.isBranch) return true
    if (knownParentIds.value.has(unit.id)) return true
    if (unit.fullCode && knownPrefixes.value.has(unit.fullCode)) return true
    return false
  }

  function isExpanded(orgId: string): boolean {
    return expandedSet.value.has(orgId)
  }

  function persistExpanded(): void {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(expanded.value))
    } catch {
      /* 存不下就算了，只影响下次展开状态 */
    }
  }

  function toggle(orgId: string): void {
    const next = new Set(expanded.value)
    if (next.has(orgId)) {
      next.delete(orgId)
    } else {
      next.add(orgId)
      void loadChildren(orgId)
    }
    expanded.value = [...next]
    persistExpanded()
  }

  function expand(orgId: string): void {
    if (!orgId) return
    if (!expandedSet.value.has(orgId)) {
      expanded.value = [...expanded.value, orgId]
      persistExpanded()
    }
    void loadChildren(orgId)
  }

  /** 从根到当前部门的名称路径。 */
  function pathOf(orgId: string): string[] {
    const names: string[] = []
    let current = allUnits.value.get(orgId)
    let guard = 0
    while (current && guard < 40) {
      names.unshift(current.name)
      if (!current.parentId || current.parentId === current.id) break
      current = allUnits.value.get(current.parentId)
      guard += 1
    }
    return names
  }

  /** 展开并加载目标部门的所有上级，保证它在树里可见。 */
  function expandAncestors(orgId: string): void {
    const chain: string[] = []
    let current = allUnits.value.get(orgId)
    let guard = 0
    while (current && current.parentId && current.parentId !== current.id && guard < 40) {
      chain.push(current.parentId)
      current = allUnits.value.get(current.parentId)
      guard += 1
    }
    if (!chain.length) return
    const next = new Set(expanded.value)
    for (const id of chain) next.add(id)
    expanded.value = [...next]
    persistExpanded()
    // 从顶层往下逐级拉，父级先出子级，树才能顺着渲染出来。
    for (const id of chain.reverse()) void loadChildren(id)
  }

  function toMember(raw: any): OrgMember {
    const id = String(raw?.userId ?? raw?.id ?? '').trim()
    const orgId = String(raw?.orgId ?? '').trim()
    const fallbackDept = orgId ? pathOf(orgId).slice(-1)[0] || '' : ''
    return {
      id,
      name: String(raw?.name ?? raw?.userName ?? raw?.loginId ?? id).trim() || id,
      email: String(raw?.email ?? raw?.mail ?? '').trim(),
      mobile: String(raw?.mobile ?? raw?.telephone ?? raw?.homeTelephone ?? '').trim(),
      post: String(raw?.postDescription ?? raw?.positionalTitle ?? '').trim(),
      orgId,
      deptName:
        String(raw?.orgName ?? raw?.deptName ?? raw?.departmentName ?? '').trim() || fallbackDept,
      raw,
    }
  }

  function autoSelectSelf(): void {
    const selfOrg = String(localStorage.getItem('CurrentUserOrgId') || '').trim()
    if (!selfOrg || !allUnits.value.has(selfOrg)) return
    expandAncestors(selfOrg)
    selectDept(selfOrg)
  }

  async function loadCache(): Promise<void> {
    const accountId = authService.getCurrentUserId()
    if (!accountId) return
    try {
      const rows = await getState(accountId, CACHE_SCOPE, [CACHE_KEY])
      const raw = rows[0]?.value
      if (!raw) return
      const parsed = JSON.parse(raw) as { v?: number; at?: number; units?: unknown }
      // 旧缓存只有 id/name/parentId，没有 fullCode，层级提示会不准，直接忽略重拉。
      if (parsed.v !== CACHE_VERSION || !Array.isArray(parsed.units)) return
      const mapped: OrgUnit[] = []
      for (const item of parsed.units) {
        if (!Array.isArray(item)) continue
        const [id, name, parentId, fullCode, branch] = item
        const unitId = String(id || '').trim()
        if (!unitId) continue
        mapped.push({
          id: unitId,
          name: String(name || '').trim() || unitId,
          parentId: String(parentId || '').trim(),
          fullCode: String(fullCode || '').trim(),
          isBranch: branch === 1 || branch === true,
        })
      }
      if (!mapped.length) return
      units.value = mapped
      fetchedAt.value = Number(parsed.at) || 0
    } catch {
      /* 缓存损坏按没有缓存处理 */
    }
  }

  async function saveCache(): Promise<void> {
    const accountId = authService.getCurrentUserId()
    if (!accountId) return
    try {
      const payload = JSON.stringify({
        v: CACHE_VERSION,
        at: fetchedAt.value,
        units: units.value.map((unit) => [
          unit.id,
          unit.name,
          unit.parentId,
          unit.fullCode,
          unit.isBranch ? 1 : 0,
        ]),
      })
      await putState(accountId, CACHE_SCOPE, [{ key: CACHE_KEY, value: payload }])
    } catch {
      /* 缓存失败不影响在线使用 */
    }
  }

  async function refresh(): Promise<void> {
    if (loading.value) return
    loading.value = true
    error.value = ''
    try {
      const base = uamBase()
      if (!base) throw new Error('缺少 UAM 服务地址，请重新登录')
      const json = await httpJson<any>(base + '/v1/organizations/list')
      if (json && typeof json.code === 'number' && json.code !== 200) {
        throw new Error(json.message || `组织架构接口返回 code=${json.code}`)
      }
      const mapped: OrgUnit[] = []
      const seen = new Set<string>()
      for (const raw of pickList(json)) {
        const unit = toUnit(raw)
        if (!unit || seen.has(unit.id)) continue
        seen.add(unit.id)
        mapped.push(unit)
      }
      if (!mapped.length) throw new Error('组织架构为空')
      units.value = mapped
      extraUnits.value = []
      childrenCache.value = {}
      childrenLoading.value = {}
      childrenError.value = {}
      fetchedAt.value = Math.floor(Date.now() / 1000)
      /** 组织树变了，部门成员缓存一并作废。 */
      pages.value = {}
      // 树形结构可能变了，展开状态全部重来，避免留下指向已删除部门的空节点。
      expanded.value = []
      persistExpanded()
      await saveCache()
      if (selectedDeptId.value) {
        void loadMembers(selectedDeptId.value, true)
        expandAncestors(selectedDeptId.value)
      } else {
        autoSelectSelf()
      }
    } catch (e) {
      error.value = messageOf(e)
    } finally {
      loading.value = false
    }
  }

  async function init(): Promise<void> {
    const accountId = authService.getCurrentUserId()
    if (initialized.value && loadedAccount.value === accountId) return
    if (loadedAccount.value !== accountId) resetForAccount()
    loadedAccount.value = accountId
    initialized.value = true
    await loadCache()
    if (!units.value.length) {
      await refresh()
    } else {
      autoSelectSelf()
    }
  }

  /** 换账号：清掉上一个人的组织树与成员缓存。 */
  function resetForAccount(): void {
    units.value = []
    extraUnits.value = []
    fetchedAt.value = 0
    error.value = ''
    childrenCache.value = {}
    childrenLoading.value = {}
    childrenError.value = {}
    pages.value = {}
    pageLoading.value = {}
    pageError.value = {}
    selectedDeptId.value = ''
    selectedMember.value = null
    keyword.value = ''
    deptHits.value = []
    memberHits.value = []
    searchError.value = ''
    searching.value = false
    searchSeq += 1
    initialized.value = false
  }

  /** 拉某个部门的全部直属子部门（权威层级，能补全全量列表里缺失的中间机构）。 */
  async function loadChildren(orgId: string, force = false): Promise<void> {
    if (!orgId || childrenLoading.value[orgId]) return
    if (isChildrenLoaded(orgId) && !force) return
    childrenLoading.value = { ...childrenLoading.value, [orgId]: true }
    childrenError.value = { ...childrenError.value, [orgId]: '' }
    try {
      const base = uamBase()
      if (!base) throw new Error('缺少 UAM 服务地址，请重新登录')
      const list: OrgUnit[] = []
      const seen = new Set<string>()
      let offset = 0
      for (let page = 0; page < MAX_SUBORG_PAGES; page += 1) {
        // 原版首请求只带 limit=500；offset 从 0 起始，仅在响应明确表示还有下一页时追加。
        const query = new URLSearchParams({ limit: String(SUBORG_PAGE_SIZE) })
        if (page > 0) query.set('offset', String(offset))
        const json = await httpJson<any>(
          base +
            '/v2/organizations/' +
            encodeURIComponent(orgId) +
            '/suborgs?' +
            query.toString(),
        )
        if (json && typeof json.code === 'number' && json.code !== 200) {
          throw new Error(json.message || `子部门接口返回 code=${json.code}`)
        }
        const rawList = pickList(json)
        if (!rawList.length) break
        let freshCount = 0
        for (const raw of rawList) {
          // suborgs 的 parentId 是空的，父级就是当前部门
          const unit = toUnit(raw, orgId)
          if (!unit || seen.has(unit.id) || unit.id === orgId) continue
          seen.add(unit.id)
          unit.parentId = orgId
          list.push(unit)
          freshCount += 1
        }
        // 服务端忽略 offset 时会反复返回同一页，不能靠 total 无限追下去。
        if (!freshCount) break

        const rawHasMore =
          json?.hasMore ?? json?.data?.hasMore ?? json?.hasNext ?? json?.data?.hasNext
        const hasMore = rawHasMore === true || rawHasMore === 1 || rawHasMore === 'true'
        const explicitlyDone = rawHasMore === false || rawHasMore === 0 || rawHasMore === 'false'
        if (explicitlyDone) break
        const total = Number(json?.total ?? json?.count ?? json?.data?.total)
        const hasTotal = Number.isFinite(total) && total >= 0
        if (!hasMore && (!hasTotal || list.length >= total)) break
        offset += rawList.length
      }
      childrenCache.value = { ...childrenCache.value, [orgId]: list }
    } catch (e) {
      childrenError.value = { ...childrenError.value, [orgId]: messageOf(e) }
    } finally {
      const next = { ...childrenLoading.value }
      delete next[orgId]
      childrenLoading.value = next
    }
  }

  async function loadMembers(orgId: string, force = false): Promise<void> {
    if (!orgId || pageLoading.value[orgId]) return
    const cached = pages.value[orgId]
    if (cached && !force) return
    pageLoading.value = { ...pageLoading.value, [orgId]: true }
    pageError.value = { ...pageError.value, [orgId]: '' }
    try {
      const base = uamBase()
      if (!base) throw new Error('缺少 UAM 服务地址，请重新登录')
      const query = new URLSearchParams({
        orgId,
        offset: '1',
        limit: String(PAGE_SIZE),
        isCount: 'true',
      })
      const json = await httpJson<any>(base + '/v1/organizations/users?' + query.toString())
      if (json && typeof json.code === 'number' && json.code !== 200) {
        throw new Error(json.message || `部门成员接口返回 code=${json.code}`)
      }
      const members: OrgMember[] = []
      const seen = new Set<string>()
      for (const raw of pickList(json)) {
        const member = toMember(raw)
        if (!member.id || seen.has(member.id)) continue
        seen.add(member.id)
        members.push(member)
      }
      const rawTotal = json?.total ?? json?.count ?? json?.data?.total
      const total = Number(rawTotal)
      pages.value = {
        ...pages.value,
        [orgId]: {
          members,
          total: Number.isFinite(total) && total >= 0 ? total : members.length,
          fetchedAt: Math.floor(Date.now() / 1000),
          exhausted:
            members.length >= (Number.isFinite(total) ? total : members.length) ||
            members.length < PAGE_SIZE,
        },
      }
    } catch (e) {
      pageError.value = { ...pageError.value, [orgId]: messageOf(e) }
    } finally {
      const next = { ...pageLoading.value }
      delete next[orgId]
      pageLoading.value = next
    }
  }

  /** 翻页兜底：官方单页 800，超过时按已取人数继续要；没有新增就停止。 */
  async function loadMore(orgId: string): Promise<void> {
    const page = pages.value[orgId]
    if (!page || page.exhausted || pageLoading.value[orgId]) return
    pageLoading.value = { ...pageLoading.value, [orgId]: true }
    pageError.value = { ...pageError.value, [orgId]: '' }
    try {
      const base = uamBase()
      if (!base) throw new Error('缺少 UAM 服务地址，请重新登录')
      const query = new URLSearchParams({
        orgId,
        offset: String(1 + page.members.length),
        limit: String(PAGE_SIZE),
        isCount: 'true',
      })
      const json = await httpJson<any>(base + '/v1/organizations/users?' + query.toString())
      if (json && typeof json.code === 'number' && json.code !== 200) {
        throw new Error(json.message || `部门成员接口返回 code=${json.code}`)
      }
      const known = new Set(page.members.map((member) => member.id))
      const fresh: OrgMember[] = []
      for (const raw of pickList(json)) {
        const member = toMember(raw)
        if (!member.id || known.has(member.id)) continue
        known.add(member.id)
        fresh.push(member)
      }
      pages.value = {
        ...pages.value,
        [orgId]: {
          members: [...page.members, ...fresh],
          total: Math.max(page.total, page.members.length + fresh.length),
          fetchedAt: Math.floor(Date.now() / 1000),
          exhausted: fresh.length === 0,
        },
      }
    } catch (e) {
      pageError.value = { ...pageError.value, [orgId]: messageOf(e) }
    } finally {
      const next = { ...pageLoading.value }
      delete next[orgId]
      pageLoading.value = next
    }
  }

  function selectDept(orgId: string): void {
    if (!orgId) return
    selectedDeptId.value = orgId
    selectedMember.value = null
    // 子部门一起拉：右栏的「子部门 N 个」要准，展开时也直接有数据。
    void loadChildren(orgId)
    void loadMembers(orgId)
  }

  function selectMember(member: OrgMember): void {
    const deptId = member.orgId && allUnits.value.has(member.orgId) ? member.orgId : ''
    if (deptId) {
      expandAncestors(deptId)
      selectedDeptId.value = deptId
    }
    selectedMember.value = member
  }

  function backToDept(): void {
    if (!selectedMember.value) return
    selectedMember.value = null
    if (selectedDeptId.value) void loadMembers(selectedDeptId.value)
  }

  function membersOf(orgId: string): OrgMemberPage | null {
    return pages.value[orgId] || null
  }

  function isLoadingMembers(orgId: string): boolean {
    return !!pageLoading.value[orgId]
  }

  function membersError(orgId: string): string {
    return pageError.value[orgId] || ''
  }

  /** 搜索部门：`v1/organizations/search` 能返回全量列表里缺失的中间机构。 */
  async function searchDepartments(kw: string): Promise<OrgUnit[]> {
    const base = uamBase()
    if (!base) return []
    const query = new URLSearchParams({
      keyword: kw,
      offset: '0',
      limit: '50',
      eCode: '',
    })
    const json = await httpJson<any>(base + '/v1/organizations/search?' + query.toString())
    if (json && typeof json.code === 'number' && json.code !== 200) return []
    const out: OrgUnit[] = []
    const seen = new Set<string>()
    for (const raw of pickList(json)) {
      const unit = toUnit(raw)
      if (!unit || seen.has(unit.id)) continue
      seen.add(unit.id)
      out.push(unit)
    }
    return out
  }

  /** 搜索结果里出现、但本地没有的部门补进索引，路径和选中都能用。 */
  function adoptUnits(list: OrgUnit[]): void {
    if (!list.length) return
    const known = new Set(allUnits.value.keys())
    const fresh = list.filter((unit) => !known.has(unit.id))
    if (fresh.length) extraUnits.value = [...extraUnits.value, ...fresh]
  }

  async function search(text: string): Promise<void> {
    keyword.value = text
    const kw = text.trim().toLowerCase()
    const seq = ++searchSeq
    if (!kw) {
      deptHits.value = []
      memberHits.value = []
      searchError.value = ''
      searching.value = false
      return
    }
    deptHits.value = [...allUnits.value.values()]
      .filter((unit) => unit.name.toLowerCase().includes(kw))
      .slice(0, MAX_DEPT_HITS)
      .map((unit) => ({ unit, path: pathOf(unit.id).join(' / ') }))
    searching.value = true
    searchError.value = ''
    try {
      const [orgResult, userResult] = await Promise.allSettled([
        searchDepartments(kw),
        contactService.searchUsers(kw),
      ])
      if (seq !== searchSeq) return

      if (orgResult.status === 'fulfilled' && orgResult.value.length) {
        adoptUnits(orgResult.value)
        const seen = new Set(deptHits.value.map((hit) => hit.unit.id))
        const extra: OrgDeptHit[] = []
        for (const unit of orgResult.value) {
          if (seen.has(unit.id)) continue
          seen.add(unit.id)
          extra.push({ unit, path: pathOf(unit.id).join(' / ') })
        }
        if (extra.length) deptHits.value = [...deptHits.value, ...extra]
      }

      if (userResult.status !== 'fulfilled') {
        memberHits.value = []
        searchError.value = messageOf(userResult.reason)
        return
      }
      const hits: OrgMember[] = []
      const seen = new Set<string>()
      for (const raw of userResult.value) {
        const member = toMember(raw)
        if (!member.id || seen.has(member.id)) continue
        seen.add(member.id)
        hits.push(member)
      }
      memberHits.value = hits
      // 用户搜索接口只给基础字段，部门和联系方式要补批量详情（最多 20 条，失败不影响结果）
      const missing = hits.filter((hit) => !hit.deptName || !hit.mobile || !hit.email).slice(0, 20)
      if (missing.length) {
        try {
          const details = await contactService.getUsersByIds(missing.map((hit) => hit.id))
          if (seq !== searchSeq) return
          const byId = new Map(details.map((detail) => [String(detail.userId || ''), detail]))
          for (const hit of missing) {
            const detail = byId.get(hit.id)
            if (!detail) continue
            hit.mobile =
              hit.mobile || String(detail.mobile ?? detail.telephone ?? detail.homeTelephone ?? '').trim()
            hit.email = hit.email || String(detail.email ?? '').trim()
            hit.post =
              hit.post || String(detail.postDescription ?? detail.positionalTitle ?? '').trim()
            hit.orgId = hit.orgId || String(detail.orgId ?? '').trim()
            if (!hit.deptName) {
              hit.deptName =
                String(detail.orgName ?? detail.deptName ?? detail.departmentName ?? '').trim() ||
                (hit.orgId ? pathOf(hit.orgId).slice(-1)[0] || '' : '')
            }
          }
        } catch {
          /* 详情失败保留基础信息 */
        }
        // 重新赋值，确保补全后的字段触发视图更新
        memberHits.value = [...hits]
      }
    } catch (e) {
      if (seq !== searchSeq) return
      memberHits.value = []
      searchError.value = messageOf(e)
    } finally {
      if (seq === searchSeq) searching.value = false
    }
  }

  function clearSearch(): void {
    keyword.value = ''
    deptHits.value = []
    memberHits.value = []
    searchError.value = ''
    searching.value = false
    searchSeq += 1
  }

  return {
    units,
    loading,
    error,
    fetchedAt,
    expanded,
    selectedDeptId,
    selectedDept,
    selectedMember,
    keyword,
    searching,
    searchError,
    deptHits,
    memberHits,
    roots,
    children,
    isChildrenLoaded,
    isLoadingChildren,
    childrenLoadError,
    hasChildrenHint,
    isExpanded,
    toggle,
    expand,
    expandAncestors,
    pathOf,
    loadChildren,
    init,
    refresh,
    loadMembers,
    loadMore,
    membersOf,
    isLoadingMembers,
    membersError,
    selectDept,
    selectMember,
    backToDept,
    search,
    clearSearch,
  }
})
