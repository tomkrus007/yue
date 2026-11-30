/**
 * 企业通讯录状态（组织树 + 成员 + 搜索 + 会话）。
 *
 * 数据流：会话（内嵌窗口登录）→ `oab:getDirectories` 全量组织树进 `contacts.db`
 * → 按部门懒加载成员。组织树一年也变不了几次，所以**打开页面先读缓存秒回**，
 * 缓存超过 7 天或用户手点刷新才回源；成员按部门各缓存 24 小时。
 *
 * 会话过期时不清缓存：树是公司公开信息，过期只影响「重新拉取」，界面继续用缓存
 * 并提示重新登录。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { MAIL_DEFAULTS, loadAccount } from '../services/mail'
import {
  OabError,
  onOabWindowHidden,
  oabHideWindow,
  oabMembers,
  oabOpenWindow,
  oabSearch,
  oabSignOut,
  oabStatus,
  oabSyncTree,
  oabTree,
  type OabDirNode,
  type OabMember,
  type OabMemberPage,
  type OabSessionStatus,
} from '../services/oab'

/** 组织树缓存新鲜期：7 天（与 Rust 侧 `TREE_TTL_SECONDS` 一致）。 */
const TREE_TTL_SECONDS = 7 * 24 * 3600
/** 登录窗口开着时的轮询间隔。 */
const POLL_INTERVAL_MS = 2000
/** 展开状态存在本地，切页面回来不用重新点。 */
const EXPANDED_KEY = 'oab.expanded'

function loadExpanded(): string[] {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY)
    const value = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const useContactsOabStore = defineStore('contactsOab', () => {
  /** 站点域名（与邮箱账号同一个站点）。 */
  const host = ref(loadAccount()?.host || MAIL_DEFAULTS.host)

  const session = ref<OabSessionStatus | null>(null)
  const sessionLoading = ref(false)
  const sessionError = ref('')

  const tree = ref<OabDirNode[]>([])
  const treeSyncedAt = ref(0)
  const treeLoading = ref(false)
  const treeError = ref('')

  const expanded = ref<string[]>(loadExpanded())
  const members = ref<Record<string, OabMemberPage>>({})
  const memberLoading = ref<Record<string, boolean>>({})
  const memberError = ref<Record<string, string>>({})

  const searchKeyword = ref('')
  const searchResults = ref<OabMember[]>([])
  const searching = ref(false)
  const searchError = ref('')

  /** 右栏当前选中：某个成员，或某个部门。 */
  const selectedMember = ref<OabMember | null>(null)
  const selectedDept = ref<{ dn: string; name: string } | null>(null)

  function selectMember(member: OabMember) {
    selectedMember.value = member
    selectedDept.value = null
  }

  function selectDept(node: { dn: string; name: string }) {
    selectedDept.value = { dn: node.dn, name: node.name }
    selectedMember.value = null
  }

  function clearSelection() {
    selectedMember.value = null
    selectedDept.value = null
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let unsubscribeHidden: (() => void) | null = null

  /** 缓存键：优先用 Web 会话里的账号（uid Cookie），退回邮箱账号。 */
  const accountId = computed(
    () => (session.value?.account || loadAccount()?.email || '').toLowerCase(),
  )

  const sessionState = computed(() => session.value?.state ?? 'closed')
  /** 会话可用（只有 ready 才允许回源）。 */
  const usable = computed(() => sessionState.value === 'ready')
  /** 需要用户点一次「登录」。 */
  const needsLogin = computed(
    () => sessionState.value === 'closed' || sessionState.value === 'expired',
  )

  const roots = computed(() => tree.value.filter((node) => !node.parentDn))

  const childrenOf = computed(() => {
    const map = new Map<string, OabDirNode[]>()
    for (const node of tree.value) {
      const list = map.get(node.parentDn)
      if (list) list.push(node)
      else map.set(node.parentDn, [node])
    }
    return map
  })

  const treeStale = computed(
    () => !treeSyncedAt.value || Date.now() / 1000 - treeSyncedAt.value > TREE_TTL_SECONDS,
  )

  function children(dn: string): OabDirNode[] {
    return childrenOf.value.get(dn) ?? []
  }

  function isExpanded(dn: string): boolean {
    return expanded.value.includes(dn)
  }

  function persistExpanded() {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(expanded.value))
    } catch {
      // 存不下就算了，展开状态只是体验
    }
  }

  function messageFor(error: unknown): string {
    if (error instanceof OabError) return error.message
    return messageOf(error)
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  /**
   * 用户把登录窗口关掉（实际是隐藏）时立刻校准状态，不用等下一轮轮询。
   * 只订阅一次；`reset()` 里退订。
   */
  async function watchWindow() {
    if (unsubscribeHidden) return
    unsubscribeHidden = await onOabWindowHidden(() => void refreshSession(true))
  }

  /** 窗口开着且还没 ready 时轮询会话状态；ready/关闭后自动停。 */
  function startPolling() {
    if (pollTimer) return
    pollTimer = setInterval(async () => {
      const status = await refreshSession(false).catch(() => null)
      if (!status) return
      if (status.state === 'ready' || !status.windowOpen) {
        stopPolling()
        if (status.state === 'ready') {
          // 登录成功即拉树（缓存为空或过期时才会真的回源）
          await loadTree()
        }
      }
    }, POLL_INTERVAL_MS)
  }

  async function refreshSession(force = false): Promise<OabSessionStatus | null> {
    sessionLoading.value = true
    sessionError.value = ''
    try {
      const status = await oabStatus({ host: host.value, force })
      session.value = status
      if (status.state === 'pending' || status.windowOpen) {
        if (status.state !== 'ready') startPolling()
      }
      return status
    } catch (error) {
      sessionError.value = messageFor(error)
      return null
    } finally {
      sessionLoading.value = false
    }
  }

  /** 首次进页面：查一次会话，再把缓存的组织树读出来。 */
  async function init() {
    await watchWindow()
    await refreshSession(false)
    await loadTree()
  }

  async function openLogin() {
    sessionError.value = ''
    try {
      await watchWindow()
      await oabOpenWindow(host.value)
      session.value = {
        state: 'pending',
        account: session.value?.account ?? null,
        windowOpen: true,
        checkedAt: null,
        message: null,
      }
      startPolling()
    } catch (error) {
      sessionError.value = messageFor(error)
    }
  }

  async function hideLogin() {
    await oabHideWindow().catch(() => undefined)
    await refreshSession(true)
  }

  async function signOut() {
    stopPolling()
    try {
      await oabSignOut(accountId.value || null)
    } catch (error) {
      sessionError.value = messageFor(error)
      return
    }
    session.value = {
      state: 'closed',
      account: null,
      windowOpen: false,
      checkedAt: null,
      message: null,
    }
    tree.value = []
    treeSyncedAt.value = 0
    members.value = {}
    expanded.value = []
    persistExpanded()
  }

  /** 先读缓存，再按需回源。`force` 跳过缓存直接同步。 */
  async function loadTree(force = false) {
    treeLoading.value = true
    treeError.value = ''
    try {
      if (!force && accountId.value) {
        const cached = await oabTree(accountId.value)
        if (cached.nodes.length) {
          tree.value = cached.nodes
          treeSyncedAt.value = cached.syncedAt
        }
      }
      const shouldSync = force || treeStale.value
      if (shouldSync && usable.value && accountId.value) {
        const synced = await oabSyncTree(accountId.value, host.value)
        tree.value = synced.nodes
        treeSyncedAt.value = synced.syncedAt
      } else if (shouldSync && !usable.value) {
        // 没会话就只用缓存，界面横幅会提示登录
        treeError.value = tree.value.length ? '' : '还没有登录企业通讯录'
      }
    } catch (error) {
      treeError.value = messageFor(error)
      if (error instanceof OabError && error.needsLogin) {
        await refreshSession(true)
      }
    } finally {
      treeLoading.value = false
    }
  }

  async function toggle(dn: string) {
    if (isExpanded(dn)) {
      expanded.value = expanded.value.filter((item) => item !== dn)
      persistExpanded()
      return
    }
    expanded.value = [...expanded.value, dn]
    persistExpanded()
    // 部门成员懒加载；有缓存会立刻返回
    if (!members.value[dn]) await loadMembers(dn)
  }

  async function loadMembers(dn: string, force = false) {
    if (!accountId.value) return
    memberLoading.value = { ...memberLoading.value, [dn]: true }
    memberError.value = { ...memberError.value, [dn]: '' }
    try {
      const page = await oabMembers(accountId.value, dn, { host: host.value, force })
      members.value = { ...members.value, [dn]: page }
    } catch (error) {
      memberError.value = { ...memberError.value, [dn]: messageFor(error) }
      if (error instanceof OabError && error.needsLogin) {
        await refreshSession(true)
      }
    } finally {
      memberLoading.value = { ...memberLoading.value, [dn]: false }
    }
  }

  function membersOf(dn: string): OabMemberPage | null {
    return members.value[dn] ?? null
  }

  function isLoadingMembers(dn: string): boolean {
    return memberLoading.value[dn] === true
  }

  function membersError(dn: string): string {
    return memberError.value[dn] ?? ''
  }

  async function search(keyword: string) {
    const text = keyword.trim()
    searchKeyword.value = text
    searchError.value = ''
    if (!text) {
      searchResults.value = []
      return
    }
    searching.value = true
    try {
      searchResults.value = await oabSearch(text, {
        host: host.value,
        limit: 30,
        // 三个并列根目录都要搜；树没同步时由 Rust 侧退回默认根
        dns: roots.value.map((node) => node.dn),
      })
    } catch (error) {
      searchResults.value = []
      searchError.value = messageFor(error)
      if (error instanceof OabError && error.needsLogin) {
        await refreshSession(true)
      }
    } finally {
      searching.value = false
    }
  }

  /** 组织树里按 dn 找部门名（面包屑用）。 */
  function nodeName(dn: string): string {
    return tree.value.find((node) => node.dn === dn)?.name ?? dn
  }

  function reset() {
    stopPolling()
    unsubscribeHidden?.()
    unsubscribeHidden = null
    session.value = null
    tree.value = []
    treeSyncedAt.value = 0
    members.value = {}
    searchResults.value = []
    clearSelection()
  }

  return {
    host,
    session,
    sessionLoading,
    sessionError,
    sessionState,
    usable,
    needsLogin,
    accountId,
    tree,
    treeSyncedAt,
    treeLoading,
    treeError,
    treeStale,
    roots,
    children,
    expanded,
    isExpanded,
    members,
    membersOf,
    isLoadingMembers,
    membersError,
    searchKeyword,
    searchResults,
    searching,
    searchError,
    selectedMember,
    selectedDept,
    selectMember,
    selectDept,
    clearSelection,
    init,
    refreshSession,
    openLogin,
    hideLogin,
    signOut,
    loadTree,
    toggle,
    loadMembers,
    search,
    nodeName,
    reset,
  }
})
