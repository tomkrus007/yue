/**
 * 云盘「同步到本地」Pinia store：任务列表、串行同步队列、进度/失败明细、
 * 定时调度与账号会话隔离。
 *
 * 账号隔离要点（见 LESSONS「异步任务必须绑定发起时的账号会话」）：
 *   - 每个异步流程开始时记录 `sessionEpoch` 与 `accountId`；
 *   - 所有 await 之后、写入状态之前核对 `isSessionCurrent`；
 *   - `authService.onSessionChange` 触发且账号变化/登出时：中止当前运行、
 *     清空内存状态、重新加载新账号任务；
 *   - token 不落库，只在每次请求时从 `authService` 读取。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { authService } from '../services/auth'
import {
  actionErrorName,
  actionErrorText,
  actionKind,
  actionRelPath,
  actionRemoteId,
  actionSize,
  actionUpdatedAt,
  addSyncTask,
  applySyncStructural,
  downloadSyncFile,
  fetchRemoteTree,
  isSyncRootInvalidError,
  listSyncTasks,
  markSyncAbandoned,
  normalizeSyncConflictPolicy,
  normalizeSyncMode,
  openSyncFolder,
  prepareSyncPlan,
  reconcileSyncEntries,
  removeSyncTask,
  sanitizeSyncError,
  setSyncStatus,
  updateSyncTask,
  type SyncAction,
  type SyncTask,
  type SyncTaskStatus,
} from '../services/disk-sync'
import { createDirectoryResolver } from '../services/disk-pan'
import { executeSyncUploadAction } from '../services/disk-sync-upload'

export interface DiskSyncCreateInput {
  dirId: string
  /** 云端目录名 */
  name: string
  /** private | team | org | public */
  driveKind: string
  /** 面包屑文本，如「个人文档 / 项目资料」 */
  serverLabel: string
}

export interface DiskSyncCreateTarget extends DiskSyncCreateInput {
  localName?: string
}

export interface DiskSyncFailure {
  name: string
  error: string
}

export type DiskSyncPhase =
  | 'scanning'
  | 'planning'
  | 'applying'
  | 'downloading'
  | 'uploading'
  | 'reconciling'
  | 'done'
  | 'error'

export type DiskSyncMode = 'download_only' | 'bidirectional'
export type DiskSyncConflictPolicy =
  | 'backup_and_overwrite'
  | 'skip'
  | 'local_overwrite_cloud'

export interface DiskSyncProgress {
  taskId: string
  phase: DiskSyncPhase
  /** 扫描阶段为已发现条目数；下载阶段为待下载文件数 */
  total: number
  done: number
  current: string
  failed: number
  failures: DiskSyncFailure[]
  received: number
  totalBytes?: number
  /** 计划中的冲突总数（本地已修改/路径受阻等） */
  conflicts: number
  /** 冲突策略 backup_and_overwrite：本地修改将被备份后处理 */
  backups: number
  /** 冲突策略 skip：按策略跳过，本地文件保留 */
  skipped: number
  /** 按忽略规则/大小上限过滤跳过的文件数 */
  filtered: number
  /** 路径安全/类型冲突导致受阻，未产生动作 */
  blocked: number
  /** 远端与本地一致、无需下载的文件数 */
  unchanged: number
  /** 已上传到云端的文件数 */
  uploaded: number
  /** 计划中需要上传到云端的文件数 */
  uploadCount: number
  /** 已同步删除的云端条目数 */
  remoteDeleted: number
  /** 计划中需要删除的云端条目数 */
  remoteDeleteCount: number
  /** 面向用户的结果摘要（冲突/跳过/上传/云端删除/已是最新等），空串表示无额外提示 */
  summary: string
  error: string
}

export interface ConfirmCreateOptions {
  /** 本地父目录；默认由 Rust 取 `{下载目录}/同步盘`（传 null） */
  baseDir?: string | null
  /** 双向同步或单向下行；默认 download_only */
  mode?: DiskSyncMode
  conflictPolicy?: DiskSyncConflictPolicy
  /** 忽略规则（分号/逗号分隔）；省略时使用 Rust 默认规则 */
  ignorePatterns?: string
  /** 跳过超过该大小的文件（MB）；null/0 表示不限 */
  maxFileSizeMb?: number | null
}

export const DISK_SYNC_DEFAULT_INTERVAL_MIN = 15
export const DISK_SYNC_INTERVAL_OPTIONS = [5, 15, 30, 60]

const STORAGE_AUTO_KEY = 'yl.diskSync.auto'
const STORAGE_INTERVAL_KEY = 'yl.diskSync.intervalMin'
const MAX_FAILURE_DETAILS = 100

function readAutoEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_AUTO_KEY) !== '0'
  } catch {
    return true
  }
}

function readIntervalMinutes(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_INTERVAL_KEY))
    if (Number.isFinite(raw) && raw >= 1 && raw <= 24 * 60) return Math.round(raw)
  } catch {
    /* ignore */
  }
  return DISK_SYNC_DEFAULT_INTERVAL_MIN
}

export function isTaskPaused(task: SyncTask): boolean {
  return task.status === 'paused' || task.paused === true
}

interface ActiveRun {
  controller: AbortController
  taskId: string
  accountId: string
  epoch: number
  abortReason: '' | 'account' | 'pause' | 'remove'
  promise: Promise<void>
}

export const useDiskSyncStore = defineStore('diskSync', () => {
  const tasks = ref<SyncTask[]>([])
  const loading = ref(false)
  const error = ref('')
  const dialogOpen = ref(false)
  const createTarget = ref<DiskSyncCreateTarget | null>(null)
  const createError = ref('')
  const runningTaskId = ref('')
  const progressByTask = ref<Record<string, DiskSyncProgress>>({})
  const currentAccountId = ref(
    authService.getAccessToken() ? authService.getCurrentUserId() : '',
  )
  const autoSyncEnabled = ref(readAutoEnabled())
  const intervalMinutes = ref(readIntervalMinutes())

  const isSyncing = computed(() => !!runningTaskId.value)

  let sessionEpoch = 0
  let schedulerInitialized = false
  let schedulerTimer: ReturnType<typeof setInterval> | null = null
  let unlistenSession: (() => void) | null = null
  const queue: string[] = []
  let activeRun: ActiveRun | null = null

  function activeAccountId(): string {
    if (!authService.getAccessToken()) return ''
    return authService.getCurrentUserId()
  }

  function isSessionCurrent(epoch: number, accountId: string): boolean {
    return (
      epoch === sessionEpoch &&
      !!accountId &&
      currentAccountId.value === accountId &&
      authService.getCurrentUserId() === accountId &&
      !!authService.getAccessToken()
    )
  }

  function clearAccountState(): void {
    tasks.value = []
    loading.value = false
    error.value = ''
    createTarget.value = null
    createError.value = ''
    runningTaskId.value = ''
    progressByTask.value = {}
    queue.length = 0
  }

  function abortActive(reason: ActiveRun['abortReason']): void {
    if (!activeRun) return
    activeRun.abortReason = reason
    activeRun.controller.abort()
  }

  function upsertTask(task: SyncTask): void {
    const index = tasks.value.findIndex((item) => item.id === task.id)
    if (index >= 0) {
      tasks.value = tasks.value.map((item) =>
        item.id === task.id ? task : item,
      )
    } else {
      tasks.value = [...tasks.value, task]
    }
  }

  function ensureProgress(taskId: string): DiskSyncProgress {
    const existing = progressByTask.value[taskId]
    if (existing) return existing
    const initial: DiskSyncProgress = {
      taskId,
      phase: 'scanning',
      total: 0,
      done: 0,
      current: '',
      failed: 0,
      failures: [],
      received: 0,
      totalBytes: undefined,
      conflicts: 0,
      backups: 0,
      skipped: 0,
      filtered: 0,
      blocked: 0,
      unchanged: 0,
      uploaded: 0,
      uploadCount: 0,
      remoteDeleted: 0,
      remoteDeleteCount: 0,
      summary: '',
      error: '',
    }
    progressByTask.value = { ...progressByTask.value, [taskId]: initial }
    return progressByTask.value[taskId]!
  }

  function progressFor(taskId: string): DiskSyncProgress | null {
    return progressByTask.value[taskId] ?? null
  }

  async function refreshTasksQuietly(
    epoch: number,
    accountId: string,
  ): Promise<void> {
    try {
      const list = await listSyncTasks(accountId)
      if (!isSessionCurrent(epoch, accountId)) return
      tasks.value = Array.isArray(list) ? list : []
    } catch {
      /* 刷新失败保留当前本地状态 */
    }
  }

  async function loadTasks(): Promise<void> {
    const accountId = activeAccountId()
    if (!accountId) {
      tasks.value = []
      loading.value = false
      return
    }
    if (currentAccountId.value !== accountId) {
      currentAccountId.value = accountId
    }
    const epoch = sessionEpoch
    loading.value = true
    try {
      const list = await listSyncTasks(accountId)
      if (!isSessionCurrent(epoch, accountId)) return
      tasks.value = Array.isArray(list) ? list : []
      error.value = ''
    } catch (e) {
      if (!isSessionCurrent(epoch, accountId)) return
      error.value = '加载同步任务失败：' + sanitizeSyncError(e, '请稍后重试')
    } finally {
      if (epoch === sessionEpoch) loading.value = false
    }
  }

  function handleAccountChange(): void {
    const next = activeAccountId()
    if (next === currentAccountId.value) {
      if (!next && (tasks.value.length || runningTaskId.value)) {
        sessionEpoch += 1
        abortActive('account')
        clearAccountState()
        dialogOpen.value = false
      }
      return
    }
    sessionEpoch += 1
    abortActive('account')
    clearAccountState()
    currentAccountId.value = next
    if (!next) {
      dialogOpen.value = false
      return
    }
    const epoch = sessionEpoch
    void loadTasks().then(() => {
      if (
        autoSyncEnabled.value &&
        isSessionCurrent(epoch, next) &&
        !activeRun &&
        !queue.length
      ) {
        enqueueAllTasks()
      }
    })
  }

  function ensureAccountSynced(): void {
    if (activeAccountId() !== currentAccountId.value) {
      handleAccountChange()
    }
  }

  function ensureLoadedForCurrentAccount(): void {
    const before = currentAccountId.value
    ensureAccountSynced()
    if (currentAccountId.value && currentAccountId.value === before) {
      void loadTasks()
    }
  }

  async function executeTask(
    task: SyncTask,
    run: ActiveRun,
    epoch: number,
  ): Promise<void> {
    const accountId = task.accountId || currentAccountId.value
    if (!isSessionCurrent(epoch, accountId)) return
    const taskId = task.id
    const signal = run.controller.signal
    const progress = ensureProgress(taskId)
    Object.assign(progress, {
      phase: 'scanning',
      total: 0,
      done: 0,
      current: '',
      failed: 0,
      failures: [],
      received: 0,
      totalBytes: undefined,
      conflicts: 0,
      backups: 0,
      skipped: 0,
      filtered: 0,
      blocked: 0,
      unchanged: 0,
      uploaded: 0,
      uploadCount: 0,
      remoteDeleted: 0,
      remoteDeleteCount: 0,
      summary: '',
      error: '',
    })
    tasks.value = tasks.value.map((item) =>
      item.id === taskId
        ? { ...item, status: 'syncing', lastError: null, paused: false }
        : item,
    )

    const check = () => {
      if (signal.aborted) throw new Error('同步已取消')
      if (!isSessionCurrent(epoch, accountId)) {
        throw new Error('账号已切换，同步已取消')
      }
    }

    let failedCount = 0
    const addFailure = (name: string, message: string) => {
      failedCount += 1
      progress.failed = failedCount
      if (progress.failures.length < MAX_FAILURE_DETAILS) {
        progress.failures.push({ name, error: message })
      }
    }

    try {
      check()
      await setSyncStatus(taskId, accountId, 'syncing', null)
      check()

      const remoteItems = await fetchRemoteTree(task.dirId, {
        accountId,
        signal,
        onProgress: (count) => {
          if (!isSessionCurrent(epoch, accountId)) return
          progress.total = count
        },
      })
      check()

      progress.phase = 'planning'
      const plan = await prepareSyncPlan(taskId, accountId, remoteItems)
      check()

      const actions = plan.actions
      const downloads: SyncAction[] = []
      const structural: SyncAction[] = []
      const uploadActions: SyncAction[] = []
      const remoteDeleteActions: SyncAction[] = []
      const remoteActions: SyncAction[] = []
      for (const action of actions) {
        if (!action) continue
        const kind = actionKind(action)
        if (kind === 'download_file') {
          downloads.push(action)
        } else if (
          kind === 'create_remote_dir' ||
          kind === 'upload_new_file' ||
          kind === 'upload_replace_file'
        ) {
          uploadActions.push(action)
          remoteActions.push(action)
        } else if (kind === 'delete_remote' || kind === 'delete_remote_dir') {
          remoteDeleteActions.push(action)
          remoteActions.push(action)
        } else {
          structural.push(action)
        }
      }
      const uploadFileCount = uploadActions.filter((action) => {
        const kind = actionKind(action)
        return kind === 'upload_new_file' || kind === 'upload_replace_file'
      }).length
      const uploadDirCount = uploadActions.length - uploadFileCount
      const uploadCount =
        typeof plan.uploadCount === 'number' &&
        Number.isFinite(plan.uploadCount) &&
        plan.uploadCount >= 0
          ? plan.uploadCount
          : uploadFileCount
      const remoteDeleteCount =
        typeof plan.remoteDeleteCount === 'number' &&
        Number.isFinite(plan.remoteDeleteCount) &&
        plan.remoteDeleteCount >= 0
          ? plan.remoteDeleteCount
          : remoteDeleteActions.length
      progress.uploadCount = uploadCount
      progress.remoteDeleteCount = remoteDeleteCount

      const conflicts = plan.conflicts ?? []
      const backups = conflicts.filter((item) => item.policy === 'backup_and_overwrite').length
      const skipped = conflicts.filter((item) => item.policy === 'skip').length
      const blocked = conflicts.filter(
        (item) => item.policy !== 'backup_and_overwrite' && item.policy !== 'skip',
      ).length
      progress.conflicts = conflicts.length
      progress.backups = backups
      progress.skipped = skipped
      progress.blocked = blocked
      progress.filtered = plan.filteredCount ?? plan.filtered?.length ?? 0
      progress.unchanged = plan.unchangedCount ?? 0

      const baseSummaryParts = (): string[] => {
        const parts: string[] = []
        if (backups > 0) parts.push(`${backups} 项本地修改按「备份后覆盖」处理`)
        if (skipped > 0) parts.push(`${skipped} 项本地修改按「跳过」处理`)
        if (blocked > 0) parts.push(`${blocked} 项路径冲突未同步`)
        if (progress.filtered > 0) {
          parts.push(`${progress.filtered} 项按忽略规则/大小上限跳过`)
        }
        return parts
      }
      const summaryParts = baseSummaryParts()
      if (uploadCount > 0) summaryParts.push(`将上传 ${uploadCount} 个文件到云端`)
      if (uploadDirCount > 0) summaryParts.push(`将创建 ${uploadDirCount} 个云端目录`)
      if (remoteDeleteCount > 0) {
        summaryParts.push(`将删除云端 ${remoteDeleteCount} 项`)
      }
      if (
        !summaryParts.length &&
        downloads.length === 0 &&
        structural.length === 0 &&
        remoteActions.length === 0 &&
        progress.unchanged > 0
      ) {
        summaryParts.push(`已是最新（${progress.unchanged} 项未变化）`)
      }
      progress.summary = summaryParts.join('，')

      progress.phase = 'applying'
      if (structural.length) {
        const structuralErrors = await applySyncStructural(
          taskId,
          accountId,
          structural,
        )
        check()
        for (const item of structuralErrors) {
          addFailure(
            actionErrorName(item),
            sanitizeSyncError(actionErrorText(item), '结构同步失败'),
          )
        }
      }

      progress.phase = 'downloading'
      progress.total = downloads.length
      progress.done = 0
      progress.current = ''
      progress.received = 0
      progress.totalBytes = undefined

      for (const action of downloads) {
        check()
        const relPath = actionRelPath(action)
        const remoteId = actionRemoteId(action)
        if (!remoteId || !relPath) {
          addFailure(relPath || '未知文件', '同步动作缺少文件标识')
          continue
        }
        progress.current = relPath
        progress.received = 0
        const size = actionSize(action)
        progress.totalBytes = size ?? undefined
        try {
          await downloadSyncFile({
            accountId,
            taskId,
            target: {
              remoteId,
              relPath,
              size,
              updatedAt: actionUpdatedAt(action),
            },
            signal,
            onProgress: (written, total) => {
              if (!isSessionCurrent(epoch, accountId)) return
              progress.received = written
              if (typeof total === 'number') progress.totalBytes = total
            },
          })
          if (!isSessionCurrent(epoch, accountId)) return
          progress.done += 1
        } catch (e) {
          if (signal.aborted || !isSessionCurrent(epoch, accountId)) throw e
          addFailure(relPath, sanitizeSyncError(e, '下载失败'))
        }
        if (isSessionCurrent(epoch, accountId)) {
          progress.current = ''
          progress.received = 0
        }
      }

      if (remoteActions.length) {
        progress.phase = 'uploading'
        progress.current = ''
        progress.received = 0
        progress.totalBytes = undefined
        const resolver = createDirectoryResolver(task.dirId)
        for (const action of remoteActions) {
          check()
          const kind = actionKind(action)
          const relPath = actionRelPath(action)
          const remoteId = actionRemoteId(action)
          const label = relPath || remoteId || '云端操作'
          const isFileUpload =
            kind === 'upload_new_file' || kind === 'upload_replace_file'
          const isRemoteDelete =
            kind === 'delete_remote' || kind === 'delete_remote_dir'
          progress.current = label
          try {
            await executeSyncUploadAction(task, action, {
              accountId,
              signal,
              resolver,
            })
            if (!isSessionCurrent(epoch, accountId)) return
            if (isFileUpload) progress.uploaded += 1
            else if (isRemoteDelete) progress.remoteDeleted += 1
          } catch (e) {
            if (signal.aborted || !isSessionCurrent(epoch, accountId)) throw e
            addFailure(
              label,
              sanitizeSyncError(
                e,
                isFileUpload
                  ? '上传到云端失败'
                  : isRemoteDelete
                    ? '删除云端失败'
                    : '创建云端目录失败',
              ),
            )
          }
          if (isSessionCurrent(epoch, accountId)) {
            progress.current = ''
          }
        }
      }

      if (remoteActions.length) {
        progress.phase = 'reconciling'
        progress.current = ''
        let reconcileMessage = ''
        try {
          const latestItems = await fetchRemoteTree(task.dirId, {
            accountId,
            signal,
          })
          check()
          await reconcileSyncEntries(taskId, accountId, latestItems)
          check()
        } catch (e) {
          if (isSyncRootInvalidError(e)) throw e
          if (signal.aborted || !isSessionCurrent(epoch, accountId)) throw e
          reconcileMessage = sanitizeSyncError(e, '更新同步记录失败')
          addFailure('更新同步记录', reconcileMessage)
        }
        const finalParts = baseSummaryParts()
        if (uploadCount > 0 || progress.uploaded > 0) {
          finalParts.push(
            progress.uploaded >= uploadCount
              ? `已上传 ${progress.uploaded} 个文件到云端`
              : `上传完成 ${progress.uploaded}/${uploadCount} 个文件`,
          )
        }
        if (uploadDirCount > 0) {
          finalParts.push(`已更新 ${uploadDirCount} 个云端目录`)
        }
        if (remoteDeleteCount > 0 || progress.remoteDeleted > 0) {
          finalParts.push(
            progress.remoteDeleted >= remoteDeleteCount
              ? `已删除云端 ${progress.remoteDeleted} 项`
              : `删除云端 ${progress.remoteDeleted}/${remoteDeleteCount} 项`,
          )
        }
        if (reconcileMessage) {
          finalParts.push(`同步记录更新失败：${reconcileMessage}`)
        }
        if (
          !finalParts.length &&
          downloads.length === 0 &&
          structural.length === 0 &&
          remoteActions.length === 0 &&
          progress.unchanged > 0
        ) {
          finalParts.push(`已是最新（${progress.unchanged} 项未变化）`)
        }
        progress.summary = finalParts.join('，')
      }

      check()
      progress.phase = 'done'
      progress.current = ''
      progress.received = 0
      const firstFailure = progress.failures[0]
      const finalError =
        failedCount > 0
          ? firstFailure
            ? `${failedCount} 项同步失败：${firstFailure.error}`
            : `${failedCount} 项同步失败`
          : null
      const finalStatus: SyncTaskStatus = failedCount > 0 ? 'error' : 'idle'
      await setSyncStatus(taskId, accountId, finalStatus, finalError)
      if (!isSessionCurrent(epoch, accountId)) return
      tasks.value = tasks.value.map((item) =>
        item.id === taskId
          ? {
              ...item,
              status: finalStatus,
              lastError: finalError,
              lastSyncAt: Date.now(),
              paused: false,
            }
          : item,
      )
      await refreshTasksQuietly(epoch, accountId)
    } catch (e) {
      if (!isSessionCurrent(epoch, accountId)) {
        // 账号切换/登出：不触碰新账号的内存状态，也不给旧任务写状态
        return
      }
      if (isSyncRootInvalidError(e) && !signal.aborted) {
        const message = '远端目录不存在或无权访问，已标记为失效'
        progress.phase = 'error'
        progress.error = message
        progress.current = ''
        progress.received = 0
        await markSyncAbandoned(taskId, accountId).catch(() => {})
        if (!isSessionCurrent(epoch, accountId)) return
        tasks.value = tasks.value.map((item) =>
          item.id === taskId
            ? { ...item, status: 'abandoned', lastError: message }
            : item,
        )
        await refreshTasksQuietly(epoch, accountId)
        return
      }
      if (signal.aborted) {
        if (run.abortReason === 'pause') {
          await setSyncStatus(taskId, accountId, 'paused', null).catch(() => {})
          if (!isSessionCurrent(epoch, accountId)) return
          tasks.value = tasks.value.map((item) =>
            item.id === taskId
              ? { ...item, status: 'paused', lastError: null, paused: true }
              : item,
          )
          progress.phase = 'done'
          progress.current = ''
          progress.received = 0
        }
        // remove/account：不写状态
        return
      }
      const message = sanitizeSyncError(e, '同步失败')
      progress.phase = 'error'
      progress.error = message
      progress.current = ''
      progress.received = 0
      tasks.value = tasks.value.map((item) =>
        item.id === taskId
          ? { ...item, status: 'error', lastError: message }
          : item,
      )
      await setSyncStatus(taskId, accountId, 'error', message).catch(() => {})
      if (isSessionCurrent(epoch, accountId)) {
        await refreshTasksQuietly(epoch, accountId)
      }
    }
  }

  function pumpQueue(): void {
    if (activeRun) return
    while (queue.length) {
      const taskId = queue.shift()!
      if (queue.includes(taskId)) continue
      const task = tasks.value.find((item) => item.id === taskId)
      if (!task) continue
      const accountId = task.accountId || currentAccountId.value
      const epoch = sessionEpoch
      if (!isSessionCurrent(epoch, accountId)) continue
      if (isTaskPaused(task) || task.status === 'abandoned') continue

      const controller = new AbortController()
      const run: ActiveRun = {
        controller,
        taskId,
        accountId,
        epoch,
        abortReason: '',
        promise: Promise.resolve(),
      }
      activeRun = run
      runningTaskId.value = taskId
      const execution = executeTask(task, run, epoch)
        .catch(() => {})
        .finally(() => {
          if (activeRun === run) activeRun = null
          if (run.epoch === sessionEpoch && runningTaskId.value === taskId) {
            runningTaskId.value = ''
          }
          pumpQueue()
        })
      run.promise = execution
      return
    }
  }

  function enqueueTask(taskId: string): void {
    if (!taskId) return
    if (queue.includes(taskId) || activeRun?.taskId === taskId) return
    queue.push(taskId)
    pumpQueue()
  }

  function enqueueAllTasks(): void {
    const accountId = activeAccountId()
    if (!accountId || accountId !== currentAccountId.value) return
    for (const task of tasks.value) {
      if (!task || !task.id) continue
      if (isTaskPaused(task) || task.status === 'abandoned') continue
      if (task.accountId && task.accountId !== accountId) continue
      if (!queue.includes(task.id) && activeRun?.taskId !== task.id) {
        queue.push(task.id)
      }
    }
    pumpQueue()
  }

  function syncTask(taskId: string): void {
    const task = tasks.value.find((item) => item.id === taskId)
    if (!task) return
    if (task.status === 'abandoned') {
      error.value = '该同步目录已失效，请取消同步后重新添加'
      return
    }
    if (isTaskPaused(task)) {
      error.value = '任务已暂停，请先继续同步'
      return
    }
    if (activeRun?.taskId === taskId || queue.includes(taskId)) return
    error.value = ''
    enqueueTask(taskId)
  }

  function retryTask(taskId: string): void {
    const task = tasks.value.find((item) => item.id === taskId)
    if (!task || task.status === 'abandoned') return
    if (isTaskPaused(task)) {
      void resumeTask(taskId)
      return
    }
    error.value = ''
    enqueueTask(taskId)
  }

  function syncAll(): void {
    error.value = ''
    enqueueAllTasks()
  }

  async function pauseTask(taskId: string): Promise<void> {
    const task = tasks.value.find((item) => item.id === taskId)
    const accountId = activeAccountId()
    if (!task || !accountId) return
    const epoch = sessionEpoch
    try {
      const updated = await updateSyncTask(taskId, accountId, { paused: true })
      if (!isSessionCurrent(epoch, accountId)) return
      if (updated && updated.id) {
        upsertTask({
          ...updated,
          status: updated.status === 'paused' ? 'paused' : updated.status,
          paused: true,
        })
      } else {
        tasks.value = tasks.value.map((item) =>
          item.id === taskId
            ? { ...item, status: 'paused', paused: true }
            : item,
        )
      }
      const index = queue.indexOf(taskId)
      if (index >= 0) queue.splice(index, 1)
      if (activeRun?.taskId === taskId) {
        activeRun.abortReason = 'pause'
        activeRun.controller.abort()
        await activeRun.promise.catch(() => {})
        if (!isSessionCurrent(epoch, accountId)) return
        await setSyncStatus(taskId, accountId, 'paused', null).catch(() => {})
        if (!isSessionCurrent(epoch, accountId)) return
        tasks.value = tasks.value.map((item) =>
          item.id === taskId
            ? { ...item, status: 'paused', lastError: null, paused: true }
            : item,
        )
      }
    } catch (e) {
      if (isSessionCurrent(epoch, accountId)) {
        error.value = '暂停同步失败：' + sanitizeSyncError(e, '请稍后重试')
      }
    }
  }

  async function resumeTask(taskId: string): Promise<void> {
    const task = tasks.value.find((item) => item.id === taskId)
    const accountId = activeAccountId()
    if (!task || !accountId) return
    const epoch = sessionEpoch
    try {
      const updated = await updateSyncTask(taskId, accountId, { paused: false })
      if (!isSessionCurrent(epoch, accountId)) return
      if (updated && updated.id) {
        upsertTask({
          ...updated,
          status: updated.status === 'paused' ? 'idle' : updated.status,
          paused: false,
        })
      } else {
        tasks.value = tasks.value.map((item) =>
          item.id === taskId
            ? {
                ...item,
                status: item.status === 'paused' ? 'idle' : item.status,
                paused: false,
              }
            : item,
        )
      }
      if (task.status === 'abandoned') return
      enqueueTask(taskId)
    } catch (e) {
      if (isSessionCurrent(epoch, accountId)) {
        error.value = '继续同步失败：' + sanitizeSyncError(e, '请稍后重试')
      }
    }
  }

  async function removeTask(
    taskId: string,
    deleteLocal = false,
  ): Promise<void> {
    const accountId = activeAccountId()
    if (!accountId) return
    const epoch = sessionEpoch
    const index = queue.indexOf(taskId)
    if (index >= 0) queue.splice(index, 1)
    if (activeRun?.taskId === taskId) {
      activeRun.abortReason = 'remove'
      activeRun.controller.abort()
      await activeRun.promise.catch(() => {})
      if (!isSessionCurrent(epoch, accountId)) return
    }
    try {
      await removeSyncTask(taskId, accountId, deleteLocal)
      if (!isSessionCurrent(epoch, accountId)) return
      tasks.value = tasks.value.filter((item) => item.id !== taskId)
      const nextProgress = { ...progressByTask.value }
      delete nextProgress[taskId]
      progressByTask.value = nextProgress
      error.value = ''
    } catch (e) {
      if (isSessionCurrent(epoch, accountId)) {
        error.value = '取消同步失败：' + sanitizeSyncError(e, '请稍后重试')
      }
    }
  }

  async function updateTaskSettings(
    taskId: string,
    patch: {
      ignorePatterns?: string
      maxFileSizeMb?: number | null
      mode?: string
      conflictPolicy?: string
    },
  ): Promise<boolean> {
    const task = tasks.value.find((item) => item.id === taskId)
    const accountId = activeAccountId()
    if (!task || !accountId) return false
    const epoch = sessionEpoch
    const payload: {
      ignorePatterns?: string
      maxFileSizeMb?: number | null
      mode?: DiskSyncMode
      conflictPolicy?: DiskSyncConflictPolicy
    } = {}
    if (patch.ignorePatterns !== undefined) {
      payload.ignorePatterns = patch.ignorePatterns.trim()
    }
    if (patch.maxFileSizeMb !== undefined) {
      const value = patch.maxFileSizeMb
      payload.maxFileSizeMb =
        value === null || !Number.isFinite(value) || value <= 0 ? null : value
    }
    if (patch.mode !== undefined) {
      payload.mode = normalizeSyncMode(patch.mode)
    }
    if (patch.conflictPolicy !== undefined) {
      payload.conflictPolicy = normalizeSyncConflictPolicy(patch.conflictPolicy)
    }
    try {
      const updated = await updateSyncTask(taskId, accountId, payload)
      if (!isSessionCurrent(epoch, accountId)) return false
      if (updated && updated.id) {
        upsertTask(updated)
      } else {
        tasks.value = tasks.value.map((item) =>
          item.id === taskId
            ? {
                ...item,
                ...(payload.ignorePatterns !== undefined
                  ? { ignorePatterns: payload.ignorePatterns }
                  : {}),
                ...(payload.maxFileSizeMb !== undefined
                  ? { maxFileSizeMb: payload.maxFileSizeMb }
                  : {}),
                ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
                ...(payload.conflictPolicy !== undefined
                  ? { conflictPolicy: payload.conflictPolicy }
                  : {}),
              }
            : item,
        )
      }
      error.value = ''
      await refreshTasksQuietly(epoch, accountId)
      if (!isSessionCurrent(epoch, accountId)) return false
      return true
    } catch (e) {
      if (isSessionCurrent(epoch, accountId)) {
        error.value = '保存同步设置失败：' + sanitizeSyncError(e, '请稍后重试')
      }
      return false
    }
  }

  async function openFolder(taskId: string): Promise<void> {
    const accountId = activeAccountId()
    if (!accountId) return
    const epoch = sessionEpoch
    try {
      await openSyncFolder(taskId, accountId)
    } catch (e) {
      if (isSessionCurrent(epoch, accountId)) {
        error.value = '打开本地文件夹失败：' + sanitizeSyncError(e, '请稍后重试')
      }
    }
  }

  function beginCreate(input: DiskSyncCreateInput): void {
    const dirId = String(input.dirId || '')
    if (!dirId) {
      error.value = '缺少目录标识，无法创建同步任务'
      return
    }
    ensureLoadedForCurrentAccount()
    createError.value = ''
    error.value = ''
    createTarget.value = {
      dirId,
      name: String(input.name || '').trim() || '未命名文件夹',
      driveKind: String(input.driveKind || 'private'),
      serverLabel: String(input.serverLabel || input.name || '云盘目录'),
    }
    dialogOpen.value = true
  }

  function cancelCreate(): void {
    createTarget.value = null
    createError.value = ''
  }

  async function confirmCreate(
    options: ConfirmCreateOptions = {},
  ): Promise<SyncTask | null> {
    const target = createTarget.value
    const accountId = activeAccountId()
    if (!target) {
      createError.value = '缺少要同步的目录'
      return null
    }
    if (!accountId) {
      createError.value = '请先登录后再创建同步任务'
      return null
    }
    const epoch = sessionEpoch
    createError.value = ''
    error.value = ''
    const mode = normalizeSyncMode(options.mode)
    const conflictPolicy = normalizeSyncConflictPolicy(options.conflictPolicy)
    try {
      let task = await addSyncTask({
        accountId,
        driveKind: target.driveKind,
        dirId: target.dirId,
        dirName: target.name,
        serverLabel: target.serverLabel,
        baseDir: options.baseDir?.trim() || null,
        mode,
        ignorePatterns: options.ignorePatterns,
        maxFileSizeMb: options.maxFileSizeMb ?? null,
      })
      if (!isSessionCurrent(epoch, accountId)) return null
      if (!task || !task.id) throw new Error('同步服务未返回任务信息')
      if (conflictPolicy !== 'backup_and_overwrite') {
        try {
          const updated = await updateSyncTask(task.id, accountId, {
            conflictPolicy,
          })
          if (!isSessionCurrent(epoch, accountId)) return null
          if (updated && updated.id) task = updated
        } catch (e) {
          if (!isSessionCurrent(epoch, accountId)) return null
          upsertTask(task)
          createTarget.value = null
          error.value =
            '任务已添加，但冲突策略保存失败：' +
            sanitizeSyncError(e, '请稍后重试')
          enqueueTask(task.id)
          return task
        }
      }
      upsertTask(task)
      createTarget.value = null
      enqueueTask(task.id)
      return task
    } catch (e) {
      if (isSessionCurrent(epoch, accountId)) {
        createError.value =
          '添加同步失败：' + sanitizeSyncError(e, '请稍后重试')
      }
      return null
    }
  }

  function openManager(): void {
    dialogOpen.value = true
    createTarget.value = null
    createError.value = ''
    ensureLoadedForCurrentAccount()
  }

  function closeManager(): void {
    dialogOpen.value = false
    createTarget.value = null
    createError.value = ''
  }

  function schedulerTick(): void {
    const accountId = activeAccountId()
    if (accountId !== currentAccountId.value) {
      handleAccountChange()
      return
    }
    if (!accountId || !autoSyncEnabled.value) return
    if (activeRun || queue.length) return
    enqueueAllTasks()
  }

  function stopTimer(): void {
    if (schedulerTimer) {
      clearInterval(schedulerTimer)
      schedulerTimer = null
    }
  }

  function startTimer(): void {
    stopTimer()
    if (!schedulerInitialized || !autoSyncEnabled.value) return
    const ms = Math.max(1, intervalMinutes.value) * 60_000
    schedulerTimer = setInterval(() => schedulerTick(), ms)
    ;(schedulerTimer as unknown as { unref?: () => void }).unref?.()
  }

  function initScheduler(): void {
    if (schedulerInitialized) return
    schedulerInitialized = true
    unlistenSession = authService.onSessionChange(() => handleAccountChange())
    const accountId = activeAccountId()
    if (accountId !== currentAccountId.value) {
      sessionEpoch += 1
      abortActive('account')
      clearAccountState()
      currentAccountId.value = accountId
    }
    startTimer()
    if (accountId) {
      const epoch = sessionEpoch
      void loadTasks().then(() => {
        if (
          autoSyncEnabled.value &&
          isSessionCurrent(epoch, accountId) &&
          !activeRun &&
          !queue.length
        ) {
          enqueueAllTasks()
        }
      })
    }
  }

  function disposeScheduler(): void {
    if (!schedulerInitialized) return
    schedulerInitialized = false
    stopTimer()
    unlistenSession?.()
    unlistenSession = null
    sessionEpoch += 1
    abortActive('account')
    queue.length = 0
    runningTaskId.value = ''
  }

  function setAutoSync(enabled: boolean): void {
    autoSyncEnabled.value = enabled
    try {
      localStorage.setItem(STORAGE_AUTO_KEY, enabled ? '1' : '0')
    } catch {
      /* ignore */
    }
    if (enabled) startTimer()
    else stopTimer()
  }

  function setIntervalMinutes(minutes: number): void {
    const next = Number.isFinite(minutes)
      ? Math.min(24 * 60, Math.max(1, Math.round(minutes)))
      : DISK_SYNC_DEFAULT_INTERVAL_MIN
    intervalMinutes.value = next
    try {
      localStorage.setItem(STORAGE_INTERVAL_KEY, String(next))
    } catch {
      /* ignore */
    }
    if (schedulerInitialized) startTimer()
  }

  return {
    tasks,
    loading,
    error,
    dialogOpen,
    createTarget,
    createError,
    runningTaskId,
    progressByTask,
    currentAccountId,
    autoSyncEnabled,
    intervalMinutes,
    isSyncing,
    loadTasks,
    progressFor,
    syncTask,
    retryTask,
    syncAll,
    pauseTask,
    resumeTask,
    removeTask,
    updateTaskSettings,
    openFolder,
    beginCreate,
    cancelCreate,
    confirmCreate,
    openManager,
    closeManager,
    initScheduler,
    disposeScheduler,
    setAutoSync,
    setIntervalMinutes,
  }
})

/** 供 T7/App 挂载时调用：初始化调度器、账号监听与启动时检查一次 */
export function initDiskSyncScheduler(): () => void {
  const store = useDiskSyncStore()
  store.initScheduler()
  return () => store.disposeScheduler()
}

export function disposeDiskSyncScheduler(): void {
  const store = useDiskSyncStore()
  store.disposeScheduler()
}
