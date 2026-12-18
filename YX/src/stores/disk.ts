import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { authService } from '../services/auth'
import { getServerPaths } from '../services/config'
import { downloadDiskTree } from '../services/disk-download'
import {
  cancelCopy as cancelCopyTask,
  clearInvalidShares,
  copyProgress as fetchCopyProgress,
  copyResources,
  createFolder,
  createShare,
  deleteItem,
  deleteShare,
  listChildDirs,
  listDepartmentSpaces,
  listDir,
  listMyShares,
  listReceivedShares,
  listSharedDir,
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
  type PanResourceChain,
  type PanShareInput,
  type PanShareItem,
  type PanShareLinkInfo,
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

export const useDiskStore = defineStore('disk', () => {
  const drives = ref<DiskDrive[]>([])
  const currentDrive = ref<DiskDrive | null>(null)
  const files = ref<DiskFile[]>([])
  const loading = ref(false)
  const error = ref('')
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

  function sortFiles(list: DiskFile[]): DiskFile[] {
    return [...list].sort((a, b) =>
      a.type === b.type
        ? a.name.localeCompare(b.name, 'zh')
        : a.type === 'D'
          ? -1
          : 1,
    )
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
  }

  /** 切换盘 */
  async function openDrive(drive: DiskDrive) {
    currentDrive.value = drive
    subEntries.value = []
    shares.value = []
    myShares.value = []
    currentShareId.value = ''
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

  /** 列出目录 */
  async function list(dirId: string) {
    loading.value = true
    error.value = ''
    clearSearch()
    try {
      const items = (await listDir(dirId)).map(panItemToDiskFile)
      // 列表与写操作统一使用文档服务，旧 openapi 会返回已删除的历史条目。
      files.value = sortFiles(items)
      subEntries.value = []
    } catch (e: any) {
      error.value = e.message
      files.value = []
    } finally {
      loading.value = false
    }
  }

  /** 共享给我：加载分享列表 */
  async function loadShares() {
    loading.value = true
    error.value = ''
    currentShareId.value = ''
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

  /** 共享给我：列出分享目录内容（需带 x-share-id） */
  async function listShared(dirId: string) {
    loading.value = true
    error.value = ''
    clearSearch()
    try {
      const items = (await listSharedDir(dirId, currentShareId.value)).map(panItemToDiskFile)
      files.value = sortFiles(items)
      shares.value = []
      subEntries.value = []
    } catch (e: any) {
      error.value = e.message
      files.value = []
    } finally {
      loading.value = false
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

  async function search(keyword: string) {
    const seq = ++searchSeq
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

  /** 下载：openapi 的 stream 接口会 302 到 S3 签名地址 */
  async function download(file: DiskFile) {
    error.value = ''
    try {
      const url = currentShareId.value
        ? await sharedDownloadUrl(file.id, currentShareId.value)
        : diskClient.getDownloadUrl(file.id)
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

  /** 转存收到的共享到自己的目录（默认个人盘根目录） */
  async function transfer(share: PanShareItem, targetDirId: string) {
    await transferShare(share.id, targetDirId)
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
    listShared,
    enter,
    enterShare,
    enterTeam,
    jumpTo,
    refresh,
    mkdir,
    rename,
    move,
    copy,
    copyProgress,
    cancelCopy,
    listDirs,
    remove,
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
  }
})
