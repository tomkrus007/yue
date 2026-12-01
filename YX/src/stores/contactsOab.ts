/**
 * 企业通讯录状态（本地镜像 + 搜索 + 会话）。
 *
 * 数据源是**本地库**（`contacts.db`）：页面、写信补全、日程参会人全部读本地，
 * 所以离线也能查人。只有点「同步」才回源：一次把组织树和所有部门的成员拉全
 * （部门上千，跑几分钟，进度靠 `oab-sync-progress`）。
 *
 * 会话（内嵌窗口登录）只影响「能不能同步」，不影响「能不能看」：会话过期时
 * 缓存照旧可用，横幅提示重新登录即可。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { MAIL_DEFAULTS, loadAccount } from '../services/mail'
import {
  OabError,
  onOabSyncProgress,
  onOabWindowHidden,
  oabAutoLogin,
  oabCancelSync,
  oabHideWindow,
  oabMembers,
  oabOpenWindow,
  oabSearch,
  oabSearchLocal,
  oabSignOut,
  oabStatus,
  oabSyncAll,
  oabTree,
  type OabDirNode,
  type OabMember,
  type OabMemberHit,
  type OabMemberPage,
  type OabSessionStatus,
} from '../services/oab'

/** 本地数据「够新」的门槛：超过 7 天就提醒同步（不自动回源）。 */
const STALE_SECONDS = 7 * 24 * 3600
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

  /** 本地库实际用的账号（Rust 侧可能回退到最近同步的账号，与 `accountId` 不同）。 */
  const localAccount = ref('')
  const tree = ref<OabDirNode[]>([])
  /** 组织树上一次同步时间（Unix 秒）。 */
  const treeSyncedAt = ref(0)
  /** 成员上一次全量同步时间（Unix 秒），0 表示还没同步过。 */
  const membersSyncedAt = ref(0)
  /** 本地库里的成员总数。 */
  const memberTotal = ref(0)
  const treeLoading = ref(false)
  const treeError = ref('')

  const syncing = ref(false)
  /** 用户点过「同步」但当时没登录：登录成功后自动接着同步。 */
  const pendingSync = ref(false)
  const syncStage = ref<'tree' | 'members' | ''>('')
  const syncDone = ref(0)
  const syncTotal = ref(0)
  const syncMembers = ref(0)
  const syncError = ref('')
  const syncMessage = ref('')

  const expanded = ref<string[]>(loadExpanded())
  const members = ref<Record<string, OabMemberPage>>({})
  const memberLoading = ref<Record<string, boolean>>({})
  const memberError = ref<Record<string, string>>({})

  const searchKeyword = ref('')
  const searchResults = ref<OabMemberHit[]>([])
  const searching = ref(false)
  const searchError = ref('')

  /** 右栏当前选中：某个成员（可能带部门名），或某个部门。 */
  const selectedMember = ref<OabMember | OabMemberHit | null>(null)
  const selectedDept = ref<{ dn: string; name: string } | null>(null)
  /** 最近看过的部门：从部门成员列表点进成员详情后，用来「返回部门」。 */
  const lastDept = ref<{ dn: string; name: string } | null>(null)

  function selectMember(member: OabMember | OabMemberHit) {
    // 从部门视图点进成员详情时记住部门，供「返回」用。
    if (selectedDept.value) lastDept.value = { ...selectedDept.value }
    selectedMember.value = member
    selectedDept.value = null
  }

  function selectDept(node: { dn: string; name: string }) {
    selectedDept.value = { dn: node.dn, name: node.name }
    selectedMember.value = null
  }

  /** 从成员详情回到最近看过的部门；没有任何部门时返回 false。 */
  function backToDept(): boolean {
    if (!lastDept.value) return false
    selectDept(lastDept.value)
    return true
  }

  function clearSelection() {
    selectedMember.value = null
    selectedDept.value = null
    lastDept.value = null
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let unsubscribeHidden: (() => void) | null = null
  let unsubscribeProgress: (() => void) | null = null

  /** 缓存键：优先用 Web 会话里的账号（uid Cookie），退回邮箱账号。 */
  const accountId = computed(
    () => (session.value?.account || loadAccount()?.email || '').toLowerCase(),
  )

  /** 读本地库用哪个账号：以 Rust 回退后的结果为准，没有就用会话/邮箱账号。 */
  const readAccount = computed(() => localAccount.value || accountId.value)

  const sessionState = computed(() => session.value?.state ?? 'closed')
  /** 会话可用（只有 ready 才允许同步）。 */
  const usable = computed(() => sessionState.value === 'ready')
  /** 需要用户点一次「登录」。 */
  const needsLogin = computed(
    () => sessionState.value === 'closed' || sessionState.value === 'expired',
  )

  /** 本地有没有可用的数据（有树就能看部门，有人才能搜）。 */
  const hasLocalData = computed(() => tree.value.length > 0)
  const hasLocalMembers = computed(() => memberTotal.value > 0)
  /** 本地数据是否偏旧（提示同步用，不触发任何请求）。 */
  const dataStale = computed(
    () => !membersSyncedAt.value || Date.now() / 1000 - membersSyncedAt.value > STALE_SECONDS,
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

  /** 同步进度只订阅一次（页面切走也照样更新状态）。 */
  async function watchProgress() {
    if (unsubscribeProgress) return
    unsubscribeProgress = await onOabSyncProgress((progress) => {
      syncStage.value = progress.stage
      syncDone.value = progress.done
      syncTotal.value = progress.total
      syncMembers.value = progress.members
    })
  }

  /** 窗口开着且还没 ready 时轮询会话状态；ready/关闭后自动停。 */
  function startPolling() {
    if (pollTimer) return
    pollTimer = setInterval(async () => {
      const status = await refreshSession(false).catch(() => null)
      if (!status) return
      // 登录完成（ready）或会话确认过期（expired）都该停；只有「窗口开着等登录」
      // 才继续轮询。
      if (status.state === 'ready' || status.state === 'expired' || !status.windowOpen) {
        stopPolling()
        if (status.state === 'ready') {
          await loadLocal()
          // 点过「同步」的接着跑；首次登录、本地还空着也自动同步一次
          if (pendingSync.value || (!memberTotal.value && !syncing.value)) void syncAll()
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

  /** 首次进页面：查一次会话，再把本地库读出来（不联网）。 */
  async function init() {
    await watchWindow()
    await watchProgress()
    await refreshSession(false)
    await loadLocal()
  }

  async function openLogin() {
    sessionError.value = ''
    // 先尝试用系统钥匙串里的邮箱密码自动登录（隐藏窗口，用户无感）。
    // 钥匙串里没密码 / 登录失败时回退到手动窗口。
    const email = loadAccount()?.email
    if (email) {
      sessionLoading.value = true
      // 自动登录期间先按 pending 展示，避免点了没反应（超时会亮出窗口）
      session.value = {
        state: 'pending',
        account: session.value?.account ?? email,
        windowOpen: false,
        checkedAt: null,
        message: null,
      }
      try {
        await watchWindow()
        const status = await oabAutoLogin({ accountEmail: email, host: host.value })
        session.value = status
        if (status.state === 'ready') {
          await loadLocal()
          // 首次登录、本地还空着就自动同步一次（否则页面只有一个「同步」按钮可看）
          if (pendingSync.value || (!memberTotal.value && !syncing.value)) void syncAll()
          return
        }
        // pending：需要二次验证，窗口已经亮出来了，继续轮询等它变 ready
        startPolling()
        return
      } catch {
        // 没有保存密码 / 读钥匙串失败：回退手动窗口
      } finally {
        sessionLoading.value = false
      }
    }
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

  /** 只读本地库（不联网）：页面默认走这条路。 */
  async function loadLocal() {
    treeLoading.value = true
    treeError.value = ''
    try {
      if (!accountId.value) {
        tree.value = []
        localAccount.value = ''
        memberTotal.value = 0
        membersSyncedAt.value = 0
        return
      }
      const local = await oabTree(accountId.value)
      tree.value = local.nodes
      localAccount.value = local.account
      treeSyncedAt.value = local.syncedAt
      membersSyncedAt.value = local.membersSyncedAt
      memberTotal.value = local.memberTotal
      if (!local.nodes.length) {
        treeError.value = usable.value ? '本地还没有通讯录，点「同步」拉取' : ''
      }
    } catch (error) {
      treeError.value = messageFor(error)
    } finally {
      treeLoading.value = false
    }
  }

  /** 兼容旧调用：现在等同「同步」。 */
  async function loadTree() {
    await loadLocal()
  }

  /**
   * 全量同步（组织树 + 所有部门成员）。没登录会先弹登录窗口。
   *
   * 中途可以 `cancelSync()`，已拉到的部分留在本地。
   */
  async function syncAll() {
    if (syncing.value) return
    if (!usable.value) {
      // 没会话：先把登录窗口拉出来，登录成功后由轮询接着跑
      pendingSync.value = true
      syncError.value = ''
      syncMessage.value = '请在弹出的窗口里登录，登录后会自动开始同步'
      await openLogin()
      return
    }
    pendingSync.value = false
    syncing.value = true
    syncError.value = ''
    syncMessage.value = ''
    syncStage.value = 'tree'
    syncDone.value = 0
    syncTotal.value = 0
    syncMembers.value = 0
    try {
      const summary = await oabSyncAll(accountId.value, host.value)
      membersSyncedAt.value = summary.membersSyncedAt
      memberTotal.value = summary.members
      treeSyncedAt.value = summary.syncedAt || treeSyncedAt.value
      // 全量同步覆盖了各 dn 的成员快照：重新读「当前展开的部门」和详情页，别让它们空着
      const reopen = new Set<string>(expanded.value)
      if (selectedDept.value) reopen.add(selectedDept.value.dn)
      members.value = {}
      memberError.value = {}
      const failed = summary.failed ? `，${summary.failed} 个部门失败（下次同步会重试）` : ''
      syncMessage.value = summary.cancelled
        ? `已停止同步，本地现有 ${summary.members} 人${failed}`
        : `同步完成：${summary.directories} 个部门 / ${summary.members} 人${failed}`
      await loadLocal()
      for (const dn of reopen) void loadMembers(dn)
    } catch (error) {
      syncError.value = messageFor(error)
      if (error instanceof OabError && error.needsLogin) {
        await refreshSession(true)
      }
    } finally {
      syncing.value = false
      syncStage.value = ''
      syncDone.value = 0
      syncTotal.value = 0
    }
  }

  async function cancelSync() {
    await oabCancelSync().catch(() => undefined)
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
    localAccount.value = ''
    treeSyncedAt.value = 0
    membersSyncedAt.value = 0
    memberTotal.value = 0
    members.value = {}
    expanded.value = []
    pendingSync.value = false
    persistExpanded()
  }

  async function toggle(dn: string) {
    if (isExpanded(dn)) {
      expanded.value = expanded.value.filter((item) => item !== dn)
    } else {
      expanded.value = [...expanded.value, dn]
    }
    persistExpanded()
    // 部门成员读本地；没同步过的部门才回源（需要会话）。
    // 收起时也要保证有数据：右侧部门视图同样要展示成员列表。
    if (!members.value[dn]) await loadMembers(dn)
  }

  async function loadMembers(dn: string, force = false) {
    if (!readAccount.value) return
    memberLoading.value = { ...memberLoading.value, [dn]: true }
    memberError.value = { ...memberError.value, [dn]: '' }
    try {
      const page = await oabMembers(readAccount.value, dn, { host: host.value, force })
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

  /**
   * 搜索：先查本地库（离线可用、覆盖全公司），本地一条都没有才回源
   * （`oab:searchEx` 每个根最多 30 条，只能算兜底）。
   */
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
      const local = await oabSearchLocal(text, { accountId: readAccount.value || null, limit: 50 })
      if (local.length) {
        searchResults.value = local
        return
      }
      if (!usable.value) {
        searchResults.value = []
        searchError.value = hasLocalMembers.value ? '本地通讯录里没有匹配的人' : ''
        return
      }
      const remote = await oabSearch(text, {
        host: host.value,
        limit: 30,
        // 三个并列根目录都要搜；树没同步时由 Rust 侧退回默认根
        dns: roots.value.map((node) => node.dn),
      })
      searchResults.value = remote.map((member) => ({ ...member, deptDn: '', deptName: '' }))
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
    unsubscribeProgress?.()
    unsubscribeProgress = null
    session.value = null
    tree.value = []
    localAccount.value = ''
    treeSyncedAt.value = 0
    membersSyncedAt.value = 0
    memberTotal.value = 0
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
    membersSyncedAt,
    memberTotal,
    treeLoading,
    treeError,
    hasLocalData,
    hasLocalMembers,
    dataStale,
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
    lastDept,
    selectMember,
    selectDept,
    backToDept,
    clearSelection,
    syncing,
    pendingSync,
    syncStage,
    syncDone,
    syncTotal,
    syncMembers,
    syncError,
    syncMessage,
    init,
    refreshSession,
    openLogin,
    hideLogin,
    signOut,
    loadLocal,
    loadTree,
    syncAll,
    cancelSync,
    toggle,
    loadMembers,
    search,
    nodeName,
    reset,
  }
})
