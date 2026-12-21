import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { authService } from '../services/auth'
import { getServerPaths } from '../services/config'
import { downloadDiskTree } from '../services/disk-download'
import {
  buildDirSortField,
  cancelCopy as cancelCopyTask,
  clearInvalidShares,
  copyProgress as fetchCopyProgress,
  copyResources,
  createFolder,
  createShare,
  deleteFiles,
  deleteItem,
  deleteShare,
  downloadUrl,
  listChildDirs,
  listDepartmentSpaces,
  listDirPage,
  listMyShares,
  listReceivedShares,
  listSharedDirPage,
  listShareResources as fetchShareResources,
  listTeamSpaces,
  modifyShare,
  moveItem,
  normalizeDiskName,
  panItemToDiskFile,
  previewUrl,
  renameItem,
  resourceChain,
  searchDiskIndex,
  sharedDownloadUrl,
  sharedPreviewUrl,
  transferShare,
  type PanCopyProgress,
  type PanCopyResult,
  type PanDirSortDir,
  type PanDirSortKey,
  type PanResourceChain,
  type PanSearchFilters,
  type PanShareInput,
  type PanShareItem,
  type PanShareLinkInfo,
  type PanShareResource,
  type PanShareResourceItem,
} from '../services/disk-pan'
import {
  diskClient,
  type DiskFile,
} from '../services/disk-client'
import { editUrl } from '../services/pan-client'

/** 重命名/移动/复制只需要条目的基础字段，兼容 DiskFile 与搜索/共享等精简条目 */
export type DiskFileRef = Pick<DiskFile, 'id' | 'name' | 'type'>

export interface DiskDrive {
  /** 盘标识：/Private /Team /Org /Public/<classId> /Shared */
  id: string
  name: string
  /** private | team | org | public | shared | myshare */
  kind: 'private' | 'team' | 'org' | 'public' | 'shared' | 'myshare'
  classId?: string
}

/** 导航历史快照：恢复盘、面包屑与共享上下文（不保存搜索态，恢复即退出搜索） */
export interface DiskNavSnapshot {
  drive: DiskDrive
  trail: Array<{ id: string; name: string }>
  shareId: string
}

/** 目录下载（整棵树保存到本机）的状态 */
export interface DirDownloadState {
  name: string
  phase: 'scanning' | 'downloading' | 'done' | 'failed' | 'cancelled'
  done: number
  total: number
  current: string
  failed: number
  /** 失败明细（最多保留 20 条），用于状态条悬浮提示 */
  failures: Array<{ name: string; error: string }>
  /** 落地的相对目录，完成后用于打开 */
  folder: string
  error: string
}

const SORT_STORAGE_KEY = 'yx.disk.sort'
const LIST_PAGE_SIZE = 100

function readSortPref(): { key: PanDirSortKey; dir: PanDirSortDir } {
  const fallback = { key: 'name' as PanDirSortKey, dir: 'asc' as PanDirSortDir }
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY)
    if (!raw) return fallback
    let key = ''
    let dir = ''
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'string') {
        const parts = parsed.trim().split(/\s+/)
        key = parts[0] || ''
        dir = parts[1] || ''
      } else if (parsed && typeof parsed === 'object') {
        key = String(parsed.key ?? parsed.sortKey ?? '')
        dir = String(parsed.dir ?? parsed.sortDir ?? '')
      }
    } catch {
      const parts = raw.trim().split(/\s+/)
      key = parts[0] || ''
      dir = parts[1] || ''
    }
    const validKey: PanDirSortKey =
      key === 'updatedAt' || key === 'size' || key === 'name' ? key : 'name'
    const validDir: PanDirSortDir = dir === 'desc' ? 'desc' : 'asc'
    return { key: validKey, dir: validDir }
  } catch {
    return fallback
  }
}

export const useDiskStore = defineStore('disk', () => {
  const drives = ref<DiskDrive[]>([])
  const currentDrive = ref<DiskDrive | null>(null)
  const files = ref<DiskFile[]>([])
  const loading = ref(false)
  const error = ref('')
  /** 目录列表排序（服务端排序 + 本地目录优先） */
  const initialSort = readSortPref()
  const sortKey = ref<PanDirSortKey>(initialSort.key)
  const sortDir = ref<PanDirSortDir>(initialSort.dir)
  /** 目录列表分页状态（仅普通目录/共享目录，搜索使用 search* 状态） */
  const listTotal = ref(0)
  const hasMore = ref(false)
  const loadingMore = ref(false)
  /** 全盘搜索高级筛选（空对象表示不筛选） */
  const searchFilters = ref<PanSearchFilters>({})
  /** 当前浏览路径：{id: 目录 id, name: 显示名}，根目录为第一条 */
  const trail = ref<Array<{ id: string; name: string }>>([])
  /** 团队盘和部门盘的入口列表 */
  const subEntries = ref<DiskFile[]>([])
  /** 共享给我列表（仅「共享给我」入口使用） */
  const shares = ref<PanShareItem[]>([])
  /** 我发出的分享列表（仅「我的共享」入口使用） */
  const myShares = ref<PanShareItem[]>([])
  /** 当前正在浏览的分享 id；为空表示浏览自己的盘 */
  const currentShareId = ref('')
  /** 全盘搜索关键词；非空表示列的是搜索结果而不是目录内容 */
  const searchKeyword = ref('')
  /** 全盘搜索服务端总数 / 当前页 / 加载更多状态 */
  const searchTotal = ref(0)
  const searchPage = ref(0)
  const searchLoadingMore = ref(false)
  /** 1 = 文件名，2 = 全文 */
  const searchType = ref<1 | 2>(1)
  /** all = 整个云盘，current = 当前文件夹 */
  const searchScope = ref<'all' | 'current'>('all')
  /** 目录下载状态；同一时间只跑一个 */
  const dirDownload = ref<DirDownloadState | null>(null)
  let dirDownloadController: AbortController | null = null
  const searchHasMore = computed(
    () => !!searchKeyword.value && files.value.length < searchTotal.value,
  )

  const currentPath = computed(
    () => trail.value.slice(1).map((x) => x.name).join(' / ') || '/',
  )
  /** 模板里只读用；回退由 jumpTo(更浅的层) 实现 */
  const history = computed(() => trail.value)
  const currentDirId = computed(() =>
    trail.value.length ? trail.value[trail.value.length - 1]!.id : '',
  )

  /**
   * 本地排序：保留原版「目录优先」展示习惯，目录/文件各自按当前
   * sortKey+sortDir 排序（与传给服务端的 sortField 语义一致），
   * 避免服务端不支持目录优先时目录与文件混杂；搜索相关度排序不走这里。
   */
  function sortFiles(list: DiskFile[]): DiskFile[] {
    const key = sortKey.value
    const direction = sortDir.value === 'desc' ? -1 : 1
    return [...list].sort((a, b) => {
      if (a.type !== b.type) return a.type === 'D' ? -1 : 1
      let cmp = 0
      if (key === 'updatedAt') {
        cmp = (a.updateTime || 0) - (b.updateTime || 0)
      } else if (key === 'size') {
        cmp = (a.size || 0) - (b.size || 0)
      } else {
        cmp = a.name.localeCompare(b.name, 'zh')
      }
      if (cmp !== 0) return cmp * direction
      return a.name.localeCompare(b.name, 'zh')
    })
  }

  /** 设置目录排序并持久化到 localStorage；调用方随后 list/refresh 重新拉第一页 */
  function setSort(key: PanDirSortKey, dir: PanDirSortDir = 'asc') {
    sortKey.value =
      key === 'updatedAt' || key === 'size' || key === 'name' ? key : 'name'
    sortDir.value = dir === 'desc' ? 'desc' : 'asc'
    try {
      localStorage.setItem(
        SORT_STORAGE_KEY,
        JSON.stringify({ key: sortKey.value, dir: sortDir.value }),
      )
    } catch {
      /* localStorage 不可用时仅内存生效 */
    }
  }

  /** 目录分页游标与请求序号（作废在途旧请求） */
  let listSeq = 0
  let pageOffset = 0

  function resetListPaging() {
    listSeq++
    pageOffset = 0
    listTotal.value = 0
    hasMore.value = false
    loadingMore.value = false
  }

  function currentSortField(): string {
    return buildDirSortField(sortKey.value, sortDir.value)
  }

  /** 加载各盘（system/info + public 分类） */
  async function loadDrives() {
    loading.value = true
    error.value = ''
    try {
      const info = await diskClient.systemInfo().catch(() => ({}))
      const list: DiskDrive[] = []
      if (info.enabledPrivate !== 0)
        list.push({ id: '/Private', name: info.privateName || '个人盘', kind: 'private' })
      if (info.enabledTeam !== 0)
        list.push({ id: '/Team', name: info.teamName || '团队盘', kind: 'team' })
      if (info.enabledOrg !== 0)
        list.push({ id: '/Org', name: info.orgName || '公司盘', kind: 'org' })
      // 公开文档分类
      try {
        const classes = await diskClient.publicClasses()
        for (const c of classes) {
          if (c.isDeleted) continue
          list.push({
            id: '/Public/' + c.classId,
            name: c.name || '公开文档',
            kind: 'public',
            classId: c.classId,
          })
        }
      } catch {
        /* 无公开盘 */
      }
      // 共享协作：服务端没有对应的「盘」，这里补两个本地入口
      list.push({ id: '/MyShares', name: '我的共享', kind: 'myshare' })
      list.push({ id: '/Shared', name: '共享给我', kind: 'shared' })
      drives.value = list
      if (list.length && !currentDrive.value) {
        await openDrive(list[0]!)
      }
    } catch (e: any) {
      error.value = e.message
    } finally {
      loading.value = false
    }
  }

  /** 清空搜索态，并让在途搜索结果作废（避免慢请求覆盖新目录/新搜索） */
  let searchSeq = 0
  function clearSearch() {
    searchSeq++
    searchKeyword.value = ''
    searchTotal.value = 0
    searchPage.value = 0
    searchLoadingMore.value = false
    searchFilters.value = {}
  }

  /** 设置全盘搜索高级筛选；传 null/空对象清空 */
  function setSearchFilters(filters?: PanSearchFilters | null) {
    searchFilters.value = filters ? { ...filters } : {}
  }

  /** 清空全盘搜索高级筛选 */
  function resetSearchFilters() {
    searchFilters.value = {}
  }

  /** 切换盘 */
  async function openDrive(drive: DiskDrive) {
    currentDrive.value = drive
    subEntries.value = []
    shares.value = []
    myShares.value = []
    currentShareId.value = ''
    resetListPaging()
    clearSearch()
    error.value = ''
    if (drive.kind === 'shared') {
      trail.value = [{ id: '', name: drive.name }]
      await loadShares()
      return
    }
    if (drive.kind === 'myshare') {
      trail.value = [{ id: '', name: drive.name }]
      await loadMyShares()
      return
    }
    if (drive.kind === 'team') {
      trail.value = [{ id: '', name: drive.name }]
      await loadSub('/Team')
      return
    }
    if (drive.kind === 'org') {
      trail.value = [{ id: '', name: drive.name }]
      await loadSub('/Org')
      return
    }
    const rootId =
      drive.kind === 'private'
        ? authService.getCurrentUserId()
        : drive.classId || ''
    trail.value = [{ id: rootId, name: drive.name }]
    await list(rootId)
  }

  /** 团队盘和部门盘入口列表 */
  async function loadSub(path: string) {
    loading.value = true
    error.value = ''
    resetListPaging()
    clearSearch()
    try {
      if (path === '/Org') {
        subEntries.value = (await listDepartmentSpaces()).map(panItemToDiskFile)
      } else {
        subEntries.value = (await listTeamSpaces()).map(panItemToDiskFile)
      }
      files.value = []
    } catch (e: any) {
      error.value = e.message
      subEntries.value = []
    } finally {
      loading.value = false
    }
  }

  /** 列出目录（加载第一页；加载更多走 loadMore） */
  async function list(dirId: string) {
    const seq = ++listSeq
    pageOffset = 0
    loadingMore.value = false
    listTotal.value = 0
    hasMore.value = false
    loading.value = true
    error.value = ''
    clearSearch()
    try {
      const page = await listDirPage(dirId, {
        offset: 0,
        limit: LIST_PAGE_SIZE,
        sortField: currentSortField(),
      })
      if (seq !== listSeq) return
      const items = page.items.map(panItemToDiskFile)
      // 列表与写操作统一使用文档服务，旧 openapi 会返回已删除的历史条目。
      files.value = sortFiles(items)
      listTotal.value = page.total > 0 ? page.total : items.length
      hasMore.value = page.hasMore
      pageOffset = page.offset + page.items.length
      subEntries.value = []
    } catch (e: any) {
      if (seq !== listSeq) return
      error.value = e.message
      files.value = []
      listTotal.value = 0
      hasMore.value = false
      pageOffset = 0
    } finally {
      if (seq === listSeq) loading.value = false
    }
  }

  /** 加载目录下一页并追加（去重；搜索态下不走此方法） */
  async function loadMore() {
    if (loading.value || loadingMore.value || !hasMore.value) return
    if (searchKeyword.value) return
    const dirId = currentDirId.value
    if (!dirId) return
    const seq = listSeq
    loadingMore.value = true
    error.value = ''
    try {
      const sortField = currentSortField()
      const page = currentShareId.value
        ? await listSharedDirPage(dirId, currentShareId.value, {
            offset: pageOffset,
            limit: LIST_PAGE_SIZE,
            sortField,
          })
        : await listDirPage(dirId, {
            offset: pageOffset,
            limit: LIST_PAGE_SIZE,
            sortField,
          })
      if (seq !== listSeq) return
      if (page.items.length) pageOffset = page.offset + page.items.length
      const seen = new Set(files.value.map((f) => f.id))
      const more = page.items
        .map(panItemToDiskFile)
        .filter((f) => f.id && !seen.has(f.id))
      if (more.length) files.value = sortFiles([...files.value, ...more])
      listTotal.value =
        page.total > 0
          ? page.total
          : Math.max(listTotal.value, files.value.length)
      hasMore.value =
        page.hasMore && page.items.length > 0 && more.length > 0
    } catch (e: any) {
      if (seq !== listSeq) return
      error.value = e?.message || String(e)
    } finally {
      if (seq === listSeq) loadingMore.value = false
    }
  }

  /** 共享给我：加载分享列表 */
  async function loadShares() {
    loading.value = true
    error.value = ''
    currentShareId.value = ''
    resetListPaging()
    clearSearch()
    try {
      shares.value = await listReceivedShares()
      myShares.value = []
      files.value = []
      subEntries.value = []
    } catch (e: any) {
      error.value = '加载共享给我的内容失败：' + (e?.message || String(e))
      shares.value = []
    } finally {
      loading.value = false
    }
  }

  /** 我的共享：加载我发出的分享 */
  async function loadMyShares() {
    loading.value = true
    error.value = ''
    currentShareId.value = ''
    resetListPaging()
    clearSearch()
    try {
      myShares.value = await listMyShares()
      shares.value = []
      files.value = []
      subEntries.value = []
    } catch (e: any) {
      error.value = '加载我的共享失败：' + (e?.message || String(e))
      myShares.value = []
    } finally {
      loading.value = false
    }
  }

  /** 共享给我：列出分享目录内容（需带 x-share-id；加载第一页，加载更多走 loadMore） */
  async function listShared(dirId: string) {
    const seq = ++listSeq
    pageOffset = 0
    loadingMore.value = false
    listTotal.value = 0
    hasMore.value = false
    loading.value = true
    error.value = ''
    clearSearch()
    try {
      const page = await listSharedDirPage(dirId, currentShareId.value, {
        offset: 0,
        limit: LIST_PAGE_SIZE,
        sortField: currentSortField(),
      })
      if (seq !== listSeq) return
      const items = page.items.map(panItemToDiskFile)
      files.value = sortFiles(items)
      listTotal.value = page.total > 0 ? page.total : items.length
      hasMore.value = page.hasMore
      pageOffset = page.offset + page.items.length
      shares.value = []
      subEntries.value = []
    } catch (e: any) {
      if (seq !== listSeq) return
      error.value = e.message
      files.value = []
      listTotal.value = 0
      hasMore.value = false
      pageOffset = 0
    } finally {
      if (seq === listSeq) loading.value = false
    }
  }

  /** 共享给我：进入一条分享；文件分享不进入目录，由列表里的下载/预览处理 */
  async function enterShare(share: PanShareItem) {
    const valid = share.status === 0 || share.status === -2
    if (share.resourceType !== 'D' || !valid) return
    currentShareId.value = share.id
    const root = trail.value[0] || { id: '', name: currentDrive.value?.name || '共享给我' }
    trail.value = [root, { id: share.resourceId, name: share.title }]
    await listShared(share.resourceId)
  }

  async function enter(dir: DiskFile) {
    if (dir.type !== 'D') return
    trail.value.push({ id: dir.id, name: dir.name })
    if (currentShareId.value) await listShared(dir.id)
    else await list(dir.id)
  }

  async function enterTeam(team: DiskFile) {
    const root = trail.value[0] || { id: '', name: currentDrive.value?.name || '' }
    trail.value = [root, { id: team.id, name: team.name }]
    await list(team.id)
  }

  /**
   * 跳到路径中的某一层（0 = 盘根）。面包屑每一段都用它。
   * 没有可列出的目录的层级（团队/部门入口、共享列表）按各自入口重载。
   */
  async function jumpTo(index: number) {
    if (index < 0 || index >= trail.value.length - 1) return
    trail.value = trail.value.slice(0, index + 1)
    if (currentShareId.value) {
      if (trail.value.length === 1) await loadShares()
      else await listShared(currentDirId.value)
      return
    }
    // 团队/部门根节点只是入口列表的标题，没有可列出的目录
    const kind = currentDrive.value?.kind
    if (trail.value.length === 1 && (kind === 'team' || kind === 'org')) {
      if (kind === 'team') await loadSub('/Team')
      else await loadSub('/Org')
      return
    }
    await list(currentDirId.value)
  }

  async function refresh() {
    if (searchKeyword.value) {
      await search(searchKeyword.value)
      return
    }
    if (currentShareId.value) {
      if (trail.value.length > 1) await listShared(currentDirId.value)
      else await loadShares()
      return
    }
    if (currentDirId.value) await list(currentDirId.value)
    else if (currentDrive.value) await openDrive(currentDrive.value)
  }

  /** 前进/后退：按快照恢复盘、面包屑与共享上下文并重新加载（退出搜索态） */
  async function restoreNav(snapshot: DiskNavSnapshot) {
    const drive: DiskDrive = { ...snapshot.drive }
    currentDrive.value = drive
    currentShareId.value = snapshot.shareId || ''
    trail.value = (snapshot.trail || []).map((t) => ({ id: t.id, name: t.name }))
    subEntries.value = []
    shares.value = []
    myShares.value = []
    error.value = ''
    resetListPaging()
    clearSearch()
    if (snapshot.shareId) {
      if (trail.value.length > 1) await listShared(currentDirId.value)
      else await loadShares()
      return
    }
    if (drive.kind === 'shared') {
      await loadShares()
      return
    }
    if (drive.kind === 'myshare') {
      await loadMyShares()
      return
    }
    if (trail.value.length <= 1 && (drive.kind === 'team' || drive.kind === 'org')) {
      await loadSub(drive.kind === 'team' ? '/Team' : '/Org')
      return
    }
    if (currentDirId.value) await list(currentDirId.value)
    else await openDrive(drive)
  }

  async function mkdir(name: string) {
    if (!currentDirId.value) throw new Error('请先进入一个目录')
    await createFolder(currentDirId.value, name)
    await refresh()
  }

  /** 重命名文件/目录；成功后刷新当前目录，失败时保留可读错误并抛出给弹窗 */
  async function rename(file: DiskFileRef, name: string) {
    error.value = ''
    const nextName = normalizeDiskName(name)
    try {
      await renameItem(
        { id: file.id, name: file.name, type: file.type },
        nextName,
      )
    } catch (e: any) {
      error.value = '重命名失败：' + (e?.message || String(e))
      throw e
    }
    await refresh()
  }

  /** 移动一批文件/目录到目标目录；目录逐个调用目录移动接口，文件逐个调用文件移动接口 */
  async function move(files: DiskFileRef[], targetDirId: string) {
    error.value = ''
    if (!files.length) throw new Error('请选择要移动的文件或目录')
    if (!targetDirId) throw new Error('请选择目标目录')
    if (files.some((f) => f.type === 'D' && f.id === targetDirId)) {
      throw new Error('不能移动到自身目录')
    }
    const dirs = files.filter((f) => f.type === 'D')
    const plainFiles = files.filter((f) => f.type !== 'D')
    try {
      for (const dir of dirs) {
        await moveItem({ id: dir.id, name: dir.name, type: 'D' }, targetDirId)
      }
      for (const file of plainFiles) {
        await moveItem({ id: file.id, name: file.name, type: 'F' }, targetDirId)
      }
    } catch (e: any) {
      error.value = '移动失败：' + (e?.message || String(e))
      throw e
    }
    await refresh()
  }

  /**
   * 复制一批文件/目录到目标目录。
   * 按类型分组一次提交；status===9 为立即完成并刷新，异步任务由调用方轮询进度。
   */
  async function copy(
    files: DiskFileRef[],
    targetDirId: string,
  ): Promise<PanCopyResult> {
    error.value = ''
    if (!files.length) throw new Error('请选择要复制的文件或目录')
    if (!targetDirId) throw new Error('请选择目标目录')
    if (files.some((f) => f.type === 'D' && f.id === targetDirId)) {
      throw new Error('不能复制到自身目录')
    }
    const fileIds = files
      .filter((f) => f.type !== 'D')
      .map((f) => f.id)
      .filter(Boolean)
    const dirIds = files
      .filter((f) => f.type === 'D')
      .map((f) => f.id)
      .filter(Boolean)
    let result: PanCopyResult
    try {
      result = await copyResources({
        fileIds,
        dirIds,
        targetParentId: targetDirId,
      })
    } catch (e: any) {
      error.value = '复制失败：' + (e?.message || String(e))
      throw e
    }
    if (result.done) await refresh()
    return result
  }

  /** 查询异步复制任务进度 */
  function copyProgress(taskId: string): Promise<PanCopyProgress> {
    return fetchCopyProgress(taskId)
  }

  /** 取消异步复制任务 */
  function cancelCopy(taskId: string): Promise<unknown> {
    return cancelCopyTask(taskId)
  }

  /** 懒加载某目录下的子目录（移动/复制目标树） */
  function listDirs(dirId: string): Promise<DiskFile[]> {
    return listChildDirs(dirId)
  }

  async function remove(file: DiskFile) {
    error.value = ''
    try {
      await deleteItem({
        id: file.id,
        name: file.name,
        type: file.type,
      })
    } catch (e: any) {
      error.value = '删除失败：' + (e?.message || String(e))
      throw e
    }
    await refresh()
  }

  /**
   * 批量删除（B9）：文件一次调用 `/v1/files/delete { ids }`，目录逐条删除；
   * 完成后刷新当前列表，失败写入 error 并抛出。
   */
  async function removeMany(items: DiskFileRef[]) {
    error.value = ''
    const seen = new Set<string>()
    const list = (items || []).filter((f) => {
      if (!f || !f.id) return false
      const key = f.type + ':' + f.id
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (!list.length) return
    const dirs = list.filter((f) => f.type === 'D')
    const plainFiles = list.filter((f) => f.type !== 'D')
    try {
      if (plainFiles.length) await deleteFiles(plainFiles.map((f) => f.id))
      for (const dir of dirs) {
        await deleteItem({ id: dir.id, name: dir.name, type: 'D' })
      }
    } catch (e: any) {
      error.value = '删除失败：' + (e?.message || String(e))
      throw e
    }
    await refresh()
  }

  /** 批量下载辅助：返回可逐个调用 download() 的文件列表（目录需走 downloadDir） */
  function downloadMany(items: DiskFile[]): DiskFile[] {
    return (items || []).filter((f) => f && f.type !== 'D')
  }

  async function search(keyword: string) {
    const seq = ++searchSeq
    // 搜索接管列表：作废在途目录分页请求并重置目录分页状态
    listSeq++
    pageOffset = 0
    listTotal.value = 0
    hasMore.value = false
    loadingMore.value = false
    searchLoadingMore.value = false
    loading.value = true
    error.value = ''
    searchKeyword.value = keyword
    searchPage.value = 1
    searchTotal.value = 0
    const dirPath =
      searchScope.value === 'current' && currentDirId.value
        ? currentDirId.value
        : undefined
    try {
      const result = await searchDiskIndex(keyword, {
        page: 1,
        limit: 50,
        type: searchType.value,
        dirPath,
        filters: searchFilters.value,
      })
      if (seq !== searchSeq) return
      files.value = result.items.map(panItemToDiskFile)
      searchTotal.value = result.total
      subEntries.value = []
      shares.value = []
    } catch (e: any) {
      if (seq !== searchSeq) return
      // pan-index 不可用时退回旧 openapi 搜索：至少还能搜旧文档。
      try {
        const fallbackFiles = sortFiles(await diskClient.search(keyword))
        if (seq !== searchSeq) return
        files.value = fallbackFiles
        searchTotal.value = files.value.length
        subEntries.value = []
        shares.value = []
      } catch (fallbackError: any) {
        if (seq !== searchSeq) return
        error.value = fallbackError?.message || e?.message || String(e)
        files.value = []
        searchTotal.value = 0
      }
    } finally {
      if (seq === searchSeq) loading.value = false
    }
  }

  /** 全盘搜索：加载下一页并追加（保持服务端相关度顺序，不重排） */
  async function loadMoreSearch() {
    if (!searchKeyword.value || searchLoadingMore.value || !searchHasMore.value) return
    const seq = searchSeq
    searchLoadingMore.value = true
    error.value = ''
    try {
      const page = searchPage.value + 1
      const result = await searchDiskIndex(searchKeyword.value, {
        page,
        limit: 50,
        type: searchType.value,
        dirPath:
          searchScope.value === 'current' && currentDirId.value
            ? currentDirId.value
            : undefined,
        filters: searchFilters.value,
      })
      if (seq !== searchSeq) return
      const seen = new Set(files.value.map((f) => f.id))
      const more = result.items
        .map(panItemToDiskFile)
        .filter((f) => f.id && !seen.has(f.id))
      if (!more.length) {
        // 服务端没有新条目：收敛总数，避免“加载更多”一直可点。
        searchTotal.value = files.value.length
        return
      }
      files.value = [...files.value, ...more]
      searchPage.value = page
      searchTotal.value = result.total
    } catch (e: any) {
      if (seq !== searchSeq) return
      error.value = e?.message || String(e)
    } finally {
      if (seq === searchSeq) searchLoadingMore.value = false
    }
  }

  /** 退出搜索，回到当前目录 */
  async function exitSearch() {
    clearSearch()
    await refresh()
  }

  /** 把 resources/chain 的 code 映射成盘入口 */
  function driveFromChain(chain: PanResourceChain): DiskDrive {
    const code = String(chain.code || '').toLowerCase()
    const name = chain.name || '云盘'
    if (code === 'user') {
      return { id: '/Private', name: name || '个人盘', kind: 'private' }
    }
    if (code === 'org') {
      return { id: '/Org', name: name || '公司盘', kind: 'org' }
    }
    if (code === 'public') {
      const classId = chain.nodes[0]?.id || ''
      return {
        id: classId ? '/Public/' + classId : '/Public',
        name: name || '公开文档',
        kind: 'public',
        classId: classId || undefined,
      }
    }
    if (code === 'team') {
      return { id: '/Team', name: name || '团队盘', kind: 'team' }
    }
    return { id: '/Search', name: name || '云盘', kind: 'private' }
  }

  /** 用 chain 生成面包屑；chain 的 nodes 只到目标的父级，不含目标自身 */
  function trailFromChain(
    chain: PanResourceChain,
    drive: DiskDrive,
    extra?: { id: string; name: string },
  ): Array<{ id: string; name: string }> {
    const code = String(chain.code || '').toLowerCase()
    const nodes = (chain.nodes || []).map((n) => ({
      id: String(n.id || ''),
      name: String(n.name || ''),
    }))
    let trail: Array<{ id: string; name: string }>
    if (code === 'user') {
      trail = [
        { id: authService.getCurrentUserId(), name: chain.name || drive.name },
        ...nodes.slice(1),
      ]
    } else if (code === 'team' || code === 'org') {
      // 团队/部门盘的根节点是入口列表，trail[0].id 留空由 jumpTo 处理。
      trail = [{ id: '', name: chain.name || drive.name }, ...nodes]
    } else if (code === 'public') {
      // 公开文档：nodes[0] 是分类（如「公共文档库」），要保留在面包屑里。
      const classNode = nodes[0]
      trail = [
        { id: classNode?.id || drive.id, name: chain.name || drive.name },
        ...(classNode ? [classNode] : []),
        ...nodes.slice(1),
      ]
    } else {
      // 群文档 / 未知类型：第一个节点就是可列出的根目录。
      trail = [
        { id: nodes[0]?.id || drive.id, name: chain.name || drive.name },
        ...nodes.slice(1),
      ]
    }
    if (extra?.id) {
      const last = trail[trail.length - 1]
      if (
        last &&
        last.name === extra.name &&
        (last.id === extra.id || isSyntheticRootId(last.id))
      ) {
        // 团队/公开/个人根目录的 chain 会返回合成 id，用真实 id 覆盖，避免重复节点。
        trail[trail.length - 1] = { id: extra.id, name: extra.name }
      } else {
        trail.push({ id: extra.id, name: extra.name })
      }
    }
    return trail
  }

  /** chain 的根节点可能是合成 id（PRIVATE0-… / TEAM0000-…），不能直接列目录 */
  function isSyntheticRootId(id: string): boolean {
    return /^(PRIVATE0|TEAM0000|ORG0000|PUBLIC0|GROUP0)/i.test(id)
  }

  /**
   * 搜索结果定位：
   * - open：打开目录本身（仅目录）
   * - reveal：打开所在文件夹
   *
   * `resources/chain` 返回的是目标的祖先（目录也不包含自身），
   * 所以“打开目录”时要把目录自己追加到面包屑末尾。
   */
  async function openSearchHit(file: DiskFile, mode: 'open' | 'reveal' = 'open') {
    error.value = ''
    // 定位期间作废在途搜索，避免结果回来把目标目录覆盖掉。
    searchSeq++
    searchLoadingMore.value = false
    loading.value = true
    try {
      const chain = await resourceChain(file.id, file.type)
      const nodes = chain.nodes || []
      const parent = nodes[nodes.length - 1]
      // 团队/部门/公开根目录的父级就是合成根节点，reveal 时直接打开自身。
      const rootDirSelf =
        file.type === 'D' &&
        !!parent &&
        parent.name === file.name &&
        (parent.id === file.id || isSyntheticRootId(parent.id))
      const openSelf =
        (mode === 'open' && file.type === 'D') || rootDirSelf
      const target = openSelf
        ? { id: file.id, name: file.name }
        : file.parentId
          ? { id: file.parentId, name: parent?.name || '' }
          : parent?.id
            ? { id: parent.id, name: parent.name }
            : null
      if (!target?.id) throw new Error('缺少父目录，无法定位')

      const drive = driveFromChain(chain)
      currentDrive.value = drive
      currentShareId.value = ''
      const nextTrail = trailFromChain(
        chain,
        drive,
        openSelf ? { id: file.id, name: file.name } : undefined,
      )
      // reveal 时 chain 的最后一个节点就是父目录；用 parentId 覆盖掉可能的合成根 id。
      if (!openSelf && file.parentId && nextTrail.length) {
        nextTrail[nextTrail.length - 1] = {
          ...nextTrail[nextTrail.length - 1]!,
          id: file.parentId,
        }
      }
      trail.value = nextTrail
      await list(target.id)
    } catch (e: any) {
      // 少数根目录（如公开文档分类）的 chain 会 400；直接按目录打开。
      if (file.type === 'D' && file.id) {
        currentShareId.value = ''
        trail.value = [{ id: file.id, name: file.name }]
        await list(file.id)
        return
      }
      error.value = '定位失败：' + (e?.message || String(e))
    } finally {
      loading.value = false
    }
  }

  /** 打开在线编辑（WPS），失败时退回预览 */
  async function onlineEdit(file: DiskFile) {
    error.value = ''
    try {
      let url = ''
      try {
        // 与「消息 → 群聊 → 任务与文档」一致：群文档只存在于 pan 文档服务，
        // 必须按 fileId 向 panDocUri 换编辑地址。
        url = await editUrl(file.id)
      } catch {
        // 仅存在于旧 openapi 的历史文件不在 pan 文档服务里，退回 WPS 3rd。
        url = wps3rdUrl(file)
      }
      await openUrl(url)
    } catch (e: any) {
      error.value = '在线编辑失败：' + (e?.message || String(e))
    }
  }

  function wps3rdUrl(file: DiskFile): string {
    const paths = getServerPaths()
    const wps = String(paths.driveWpsUri || paths.onlineDocUri || '').replace(/\/+$/, '')
    if (!wps) throw new Error('缺少 driveWpsUri')
    const ext = file.ext || ''
    return (
      wps +
      '/v1/api/file/wps3rd?storeSource=2&fileId=' +
      encodeURIComponent(file.id) +
      '&filePath=' +
      encodeURIComponent(ext) +
      '&access_token=' +
      encodeURIComponent(authService.getAccessToken())
    )
  }

  /**
   * 下载：优先取 pan 签名地址（新文档模块，与「本地打开」回退链路一致），
   * 取不到时再退回旧 openapi 的 stream 接口。旧接口对部分 pan 文件会返回
   * `app.ex.9 找不到资源`，直接交给系统浏览器打开就会暴露错误 JSON。
   */
  async function download(file: DiskFile) {
    error.value = ''
    try {
      let url = ''
      if (currentShareId.value) {
        url = await sharedDownloadUrl(file.id, currentShareId.value)
      } else {
        try {
          url = await downloadUrl(file.id)
        } catch {
          url = diskClient.getDownloadUrl(file.id)
        }
      }
      if (!url) throw new Error('服务端未返回下载地址')
      await openUrl(url)
    } catch (e: any) {
      error.value = '下载失败：' + (e?.message || String(e))
    }
  }

  /** 共享给我：下载文件分享（文件分享没有进入目录这一步） */
  async function downloadShare(share: PanShareItem) {
    if (share.resourceType !== 'F') return
    error.value = ''
    try {
      await openUrl(await sharedDownloadUrl(share.resourceId, share.id))
    } catch (e: any) {
      error.value = '下载失败：' + (e?.message || String(e))
    }
  }

  /**
   * 目录下载：递归保存整个目录树到「下载目录/YX/<目录名>」。
   * 共享目录同样支持，列目录与取下载地址都带当前分享头。
   */
  async function downloadDir(dir: DiskFile) {
    if (dir.type !== 'D') return
    await runDirDownload({ id: dir.id, name: dir.name }, currentShareId.value || undefined)
  }

  /** 共享给我：直接下载整条目录分享（不需要先进入） */
  async function downloadShareDir(share: PanShareItem) {
    if (share.resourceType !== 'D') return
    await runDirDownload({ id: share.resourceId, name: share.title }, share.id)
  }

  async function runDirDownload(target: { id: string; name: string }, shareId: string | undefined) {
    if (dirDownloadController) {
      error.value = '已有目录正在下载，请等待完成或先取消'
      return
    }
    error.value = ''
    dirDownload.value = {
      name: target.name,
      phase: 'scanning',
      done: 0,
      total: 0,
      current: '',
      failed: 0,
      failures: [],
      folder: '',
      error: '',
    }
    // 必须通过 ref 里的响应式代理改字段，直接改原始对象不会触发界面更新。
    const state = dirDownload.value
    const controller = new AbortController()
    dirDownloadController = controller
    try {
      const result = await downloadDiskTree(target, {
        shareId,
        signal: controller.signal,
        onFound: (total) => {
          state.phase = 'downloading'
          state.total = total
        },
        onProgress: (progress) => {
          state.done = progress.done
          state.current = progress.current
          state.failed = progress.failed
        },
      })
      state.folder = result.folder
      state.done = result.files
      state.failed = result.failed.length
      state.failures = result.failed.slice(0, 20)
      state.current = ''
      if (result.failed.length && !result.files) {
        // 全部失败（如签名地址不可达）时不显示「已完成」，直接给出首个失败原因。
        state.phase = 'failed'
        state.error = result.failed[0]!.error
      } else {
        state.phase = 'done'
      }
    } catch (e: any) {
      const message = String(e?.message || e)
      if (controller.signal.aborted || message.includes('账号已切换')) {
        state.phase = 'cancelled'
      } else {
        state.phase = 'failed'
        state.error = message.replace(/https?:\/\/[^\s)]+/g, '[请求地址]')
      }
    } finally {
      if (dirDownloadController === controller) dirDownloadController = null
    }
  }

  function cancelDirDownload() {
    dirDownloadController?.abort()
  }

  /** 关闭已完成/已取消/失败的状态条；下载中不允许关闭 */
  function dismissDirDownload() {
    if (dirDownloadController) return
    dirDownload.value = null
  }

  /** 打开目录下载的落地目录 */
  async function openDownloadFolder() {
    const folder = dirDownload.value?.folder
    if (!folder) return
    try {
      await invoke('download_open_folder', { subdir: folder })
    } catch (e: any) {
      error.value = '打开下载目录失败：' + (e?.message || String(e))
    }
  }

  /** 预览：自己的文件与共享里的文件走同一入口，地址来源不同 */
  async function preview(file: DiskFile) {
    error.value = ''
    try {
      const url = currentShareId.value
        ? await sharedPreviewUrl(file.id, currentShareId.value)
        : await previewUrl(file.id)
      await openUrl(url)
    } catch (e: any) {
      error.value = '预览失败：' + (e?.message || String(e))
    }
  }

  /** 共享给我：预览文件分享 */
  async function previewShare(share: PanShareItem) {
    if (share.resourceType !== 'F') return
    error.value = ''
    try {
      await openUrl(await sharedPreviewUrl(share.resourceId, share.id))
    } catch (e: any) {
      error.value = '预览失败：' + (e?.message || String(e))
    }
  }

  /** 创建或修改共享；在「我的共享」页时顺带刷新列表 */
  async function saveShare(
    input: PanShareInput,
    shareId?: string,
  ): Promise<PanShareLinkInfo> {
    const info = shareId
      ? await modifyShare(shareId, input)
      : await createShare(input)
    if (currentDrive.value?.kind === 'myshare') await loadMyShares()
    return info
  }

  /** 取消我发出的共享 / 删除收到的共享 */
  async function revokeShare(share: PanShareItem) {
    const way = share.way || 1
    await deleteShare(share.id, way)
    if (way === 1) await loadMyShares()
    else await loadShares()
  }

  /** 一键清理失效共享 */
  async function clearInvalid(way: 1 | 2) {
    await clearInvalidShares(way)
    if (way === 1) await loadMyShares()
    else await loadShares()
  }

  /**
   * 转存收到的共享到指定目录（默认个人盘根目录）。
   * 传 resources 时仅转存勾选的资源（whole=false），不传为整条共享转存。
   */
  async function transfer(
    share: PanShareItem,
    targetDirId: string,
    resources: PanShareResource[] = [],
    whole: boolean = resources.length === 0,
  ) {
    await transferShare(share.id, targetDirId, resources, whole)
  }

  /** 列出分享内资源（转存勾选部分资源用） */
  function shareResources(shareId: string): Promise<PanShareResourceItem[]> {
    return fetchShareResources(shareId)
  }

  return {
    drives,
    currentDrive,
    currentPath,
    currentDirId,
    currentShareId,
    searchKeyword,
    searchTotal,
    searchPage,
    searchLoadingMore,
    searchHasMore,
    searchType,
    searchScope,
    searchFilters,
    sortKey,
    sortDir,
    listTotal,
    hasMore,
    loadingMore,
    files,
    shares,
    myShares,
    loading,
    error,
    history,
    trail,
    subEntries,
    loadDrives,
    openDrive,
    loadShares,
    loadMyShares,
    list,
    loadMore,
    listShared,
    enter,
    enterShare,
    enterTeam,
    jumpTo,
    refresh,
    restoreNav,
    mkdir,
    rename,
    move,
    copy,
    copyProgress,
    cancelCopy,
    listDirs,
    remove,
    removeMany,
    downloadMany,
    setSort,
    setSearchFilters,
    resetSearchFilters,
    search,
    loadMoreSearch,
    exitSearch,
    openSearchHit,
    onlineEdit,
    download,
    downloadShare,
    downloadDir,
    downloadShareDir,
    cancelDirDownload,
    dismissDirDownload,
    openDownloadFolder,
    dirDownload,
    preview,
    previewShare,
    saveShare,
    revokeShare,
    clearInvalid,
    transfer,
    shareResources,
  }
})
