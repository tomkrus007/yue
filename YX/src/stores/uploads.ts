import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import {
  createUploadDirectoryResolver,
  isUploadSkippedError,
  uploadFileToDir,
  uploadLocalFileToDir,
  type LocalUploadEntry,
  type UploadConflictContext,
  type UploadConflictDecision,
  type UploadDuplicatePolicy,
  type UploadPauseGate,
  type UploadTransferOptions,
} from '../services/disk-upload'
import { authService } from '../services/auth'
import {
  getUploadConcurrency,
  getUploadRateBytesPerSec,
  onTransferSettingsChange,
  setUploadConcurrency,
} from '../services/transferSettings'
import { useAuthStore } from './auth'

export type UploadStatus =
  | 'queued'
  | 'uploading'
  | 'saving'
  | 'paused'
  | 'conflict'
  | 'done'
  | 'skipped'
  | 'error'
  | 'cancelled'

export type UploadSource = 'file' | 'local'

export interface UploadTask {
  id: string
  name: string
  dirId: string
  dirLabel: string
  file?: File
  localFile?: LocalUploadEntry
  /** 目录上传按需逐级建目录；同批任务共享缓存 */
  resolveDirId?: (options?: UploadTransferOptions) => Promise<string>
  status: UploadStatus
  /** 上传进度 0-100 */
  progress: number
  /** 文件大小（字节），用于总进度与展示；目录扫描/File 均可拿到 */
  size: number
  /** 发起上传时的账号 id，上传全程核对，账号切换/登出时中止该账号任务 */
  accountId: string
  error: string
  /** 上传来源；File 分片与本地路径直传均支持暂停/继续 */
  source: UploadSource
  createdAt: number
  finishedAt?: number
  /** 等待用户选择重名处理策略时的冲突信息 */
  conflict?: UploadConflictContext
  /** 同一批上传完成后的回调（用于刷新目录） */
  onSettled?: () => void
}

/** 持久化的历史记录（按账号隔离，最多保留 MAX_HISTORY 条） */
export interface UploadHistoryRecord {
  id: string
  name: string
  dirId: string
  dirLabel: string
  size: number
  status: 'done' | 'skipped' | 'error' | 'cancelled'
  error: string
  source: UploadSource
  /** 仅本地路径上传可重建；File 任务重启后需重新选择文件 */
  localPath?: string
  localName?: string
  relativePath?: string
  createdAt: number
  finishedAt: number
}

const HISTORY_PREFIX = 'yx.upload.history.'
const DUPLICATE_POLICY_KEY = 'yx.upload.duplicatePolicy'
const MAX_HISTORY = 50

function readDuplicatePolicy(): UploadDuplicatePolicy {
  try {
    const raw = localStorage.getItem(DUPLICATE_POLICY_KEY)
    if (raw === 'ask' || raw === 'overwrite' || raw === 'skip' || raw === 'rename') {
      return raw
    }
  } catch {
    /* ignore */
  }
  return 'ask'
}

function historyKey(accountId: string): string {
  return `${HISTORY_PREFIX}${accountId}`
}

function readHistory(accountId: string): UploadHistoryRecord[] {
  if (!accountId) return []
  try {
    const raw = localStorage.getItem(historyKey(accountId))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: UploadHistoryRecord[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const id = typeof item.id === 'string' ? item.id : ''
      const name = typeof item.name === 'string' ? item.name : ''
      const dirId = typeof item.dirId === 'string' ? item.dirId : ''
      const status = item.status
      const source = item.source === 'local' ? 'local' : 'file'
      if (!id || !name || !dirId) continue
      if (
        status !== 'done' &&
        status !== 'skipped' &&
        status !== 'error' &&
        status !== 'cancelled'
      ) {
        continue
      }
      const record: UploadHistoryRecord = {
        id,
        name,
        dirId,
        dirLabel: typeof item.dirLabel === 'string' ? item.dirLabel : '',
        size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
        status,
        error: typeof item.error === 'string' ? item.error : '',
        source,
        createdAt:
          typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
            ? item.createdAt
            : Date.now(),
        finishedAt:
          typeof item.finishedAt === 'number' && Number.isFinite(item.finishedAt)
            ? item.finishedAt
            : Date.now(),
      }
      if (source === 'local') {
        if (typeof item.localPath === 'string') record.localPath = item.localPath
        if (typeof item.localName === 'string') record.localName = item.localName
        if (typeof item.relativePath === 'string') record.relativePath = item.relativePath
      }
      out.push(record)
    }
    return out.slice(0, MAX_HISTORY)
  } catch {
    return []
  }
}

function writeHistory(accountId: string, records: UploadHistoryRecord[]): void {
  if (!accountId) return
  try {
    localStorage.setItem(historyKey(accountId), JSON.stringify(records.slice(0, MAX_HISTORY)))
  } catch {
    /* 配额/隐私模式等失败时只保留内存历史 */
  }
}

function isActiveStatus(status: UploadStatus): boolean {
  return (
    status === 'queued' ||
    status === 'uploading' ||
    status === 'saving' ||
    status === 'paused' ||
    status === 'conflict'
  )
}

function errorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : '上传失败'
  // 网络错误可能带完整请求地址（含 access_token），不能原样显示。
  return String(message).replace(/https?:\/\/[^\s)]+/g, '[请求地址]')
}

/** 让目录解析等不可中止的异步步骤在取消时立即返回，避免占用并发槽。 */
function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(new Error('上传已取消'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {})
      reject(new Error('上传已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

interface GateWaiter {
  resolve: () => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

/**
 * 任务级暂停闸门：
 * - 暂停后 `wait()` 挂起，恢复后继续；
 * - 取消时 `cancel()` / AbortSignal 立即让等待中的上传抛出取消错误；
 * - 只影响 File 分片链路，本地路径直传不会挂这个闸门。
 */
class PauseGate implements UploadPauseGate {
  private paused = false
  private waiters: GateWaiter[] = []

  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      waiter.resolve()
    }
  }

  cancel(reason = '上传已取消'): void {
    this.paused = false
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      waiter.reject(new Error(reason))
    }
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error('上传已取消'))
    if (!this.paused) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiter: GateWaiter = { resolve, reject, signal }
      if (signal) {
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(new Error('上传已取消'))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }
}

export const useUploadStore = defineStore('uploads', () => {
  const tasks = ref<UploadTask[]>([])
  const history = ref<UploadHistoryRecord[]>([])
  const visible = ref(false)
  const collapsed = ref(false)
  const concurrency = ref(getUploadConcurrency())
  const duplicatePolicy = ref<UploadDuplicatePolicy>(readDuplicatePolicy())
  /** 队列级暂停：暂停后不再自动启动 queued 任务；单独「继续」的任务通过 bypass 放行 */
  const queuePaused = ref(false)
  let seq = 0
  let runSeq = 0
  let active = 0
  const controllers = new Map<string, AbortController>()
  const gates = new Map<string, PauseGate>()
  const bypassPaused = new Set<string>()
  /** 任务当前使用的 Rust 上传控制 id（路径重试会切换） */
  const rustIds = new Map<string, string>()
  /** 等待用户选择重名处理策略的回调 */
  const pendingConflicts = new Map<string, PendingConflict>()

  const auth = useAuthStore()
  let knownAccountId = authService.getCurrentUserId()
  history.value = readHistory(knownAccountId)

  // 限速设置变更时把新值下发到所有活动中的 Rust 流，立即生效。
  onTransferSettingsChange((kind) => {
    if (kind !== 'upload') return
    const bytesPerSec = getUploadRateBytesPerSec()
    for (const id of new Set(rustIds.values())) {
      void invoke('store_upload_set_rate_limit', { id, bytesPerSec }).catch(() => {})
    }
  })

  function newTaskId(): string {
    return `u${Date.now()}-${++seq}`
  }

  function enqueue(files: File[], dirId: string, dirLabel: string, onSettled?: () => void) {
    if (!files.length) return
    if (!dirId) throw new Error('请先进入一个目录')
    const accountId = authService.getCurrentUserId()
    const now = Date.now()
    for (const file of files) {
      tasks.value.push({
        id: newTaskId(),
        name: file.name,
        dirId,
        dirLabel,
        file,
        status: 'queued',
        progress: 0,
        size: file.size,
        accountId,
        error: '',
        source: 'file',
        createdAt: now,
        onSettled,
      })
    }
    visible.value = true
    collapsed.value = false
    pump()
  }

  /** 拖入目录时按相对路径逐级建目录，文件仍走现有 File 分片上传链路。 */
  function enqueueWithPaths(
    items: { file: File; relativePath: string }[],
    dirId: string,
    dirLabel: string,
    onSettled?: () => void,
  ) {
    if (!items.length) return
    if (!dirId) throw new Error('请先进入一个目录')
    const accountId = authService.getCurrentUserId()
    const resolveDirectory = createUploadDirectoryResolver(dirId)
    const now = Date.now()
    for (const { file, relativePath } of items) {
      const rel = relativePath || file.name
      tasks.value.push({
        id: newTaskId(),
        name: rel,
        dirId,
        dirLabel,
        file,
        resolveDirId: (options) => resolveDirectory(rel, options),
        status: 'queued',
        progress: 0,
        size: file.size,
        accountId,
        error: '',
        source: 'file',
        createdAt: now,
        onSettled,
      })
    }
    visible.value = true
    collapsed.value = false
    pump()
  }

  function enqueueLocal(
    files: LocalUploadEntry[],
    dirId: string,
    dirLabel: string,
    onSettled?: () => void,
  ) {
    if (!files.length) return
    if (!dirId) throw new Error('请先进入一个目录')
    const accountId = authService.getCurrentUserId()
    const resolveDirectory = createUploadDirectoryResolver(dirId)
    const now = Date.now()
    for (const file of files) {
      tasks.value.push({
        id: newTaskId(),
        name: file.relativePath,
        dirId,
        dirLabel,
        localFile: file,
        resolveDirId: (options) => resolveDirectory(file.relativePath, options),
        status: 'queued',
        progress: 0,
        size: file.size,
        accountId,
        error: '',
        source: 'local',
        createdAt: now,
        onSettled,
      })
    }
    visible.value = true
    collapsed.value = false
    pump()
  }

  function pump() {
    if (queuePaused.value) {
      // 队列级暂停时不启动普通排队任务，只放行用户单独点击「继续/重试」的任务。
      while (active < concurrency.value) {
        const task = tasks.value.find(
          (t) => t.status === 'queued' && bypassPaused.has(t.id),
        )
        if (!task) break
        run(task)
      }
      return
    }
    while (active < concurrency.value) {
      const task = tasks.value.find((t) => t.status === 'queued')
      if (!task) break
      run(task)
    }
  }

  interface PendingConflict {
    resolve: (decision: UploadConflictDecision) => void
    reject: (error: Error) => void
  }

  /** 请求用户选择重名策略：任务进入 conflict 状态，取消/账号切换时立即拒绝。 */
  function requestConflict(
    task: UploadTask,
    ctx: UploadConflictContext,
    signal: AbortSignal,
  ): Promise<UploadConflictDecision> {
    return new Promise<UploadConflictDecision>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('上传已取消'))
        return
      }
      const previous = pendingConflicts.get(task.id)
      if (previous) previous.reject(new Error('上传已取消'))
      let settled = false
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        if (pendingConflicts.get(task.id) === entry) pendingConflicts.delete(task.id)
        task.conflict = undefined
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('上传已取消'))
      }
      const entry: PendingConflict = {
        resolve: (decision) => {
          if (settled) return
          settled = true
          cleanup()
          if (signal.aborted || task.status === 'cancelled') {
            reject(new Error('上传已取消'))
            return
          }
          task.status = 'uploading'
          resolve(decision)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      }
      task.status = 'conflict'
      task.error = ''
      task.conflict = { ...ctx }
      pendingConflicts.set(task.id, entry)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 用户在冲突面板点击「覆盖 / 跳过 / 自动重命名」。 */
  function resolveConflict(id: string, decision: UploadConflictDecision): void {
    const entry = pendingConflicts.get(id)
    if (!entry) return
    entry.resolve(decision)
  }

  function run(task: UploadTask) {
    if (task.status !== 'queued') return
    bypassPaused.delete(task.id)
    task.status = 'uploading'
    task.progress = 0
    task.error = ''
    task.conflict = undefined
    task.finishedAt = undefined
    active += 1
    const controller = new AbortController()
    controllers.set(task.id, controller)
    gates.set(task.id, new PauseGate())
    void execute(task, controller).finally(() => {
      if (controllers.get(task.id) === controller) controllers.delete(task.id)
      gates.delete(task.id)
      rustIds.delete(task.id)
      pendingConflicts.get(task.id)?.reject(new Error('上传已取消'))
      pendingConflicts.delete(task.id)
      task.conflict = undefined
      active -= 1
      pump()
    })
  }

  function recordHistory(
    task: UploadTask,
    status: UploadHistoryRecord['status'],
    error: string,
  ) {
    const record: UploadHistoryRecord = {
      id: task.id,
      name: task.name,
      dirId: task.dirId,
      dirLabel: task.dirLabel,
      size: task.size,
      status,
      error,
      source: task.source,
      createdAt: task.createdAt,
      finishedAt: task.finishedAt ?? Date.now(),
    }
    if (task.localFile) {
      record.localPath = task.localFile.path
      record.localName = task.localFile.name
      record.relativePath = task.localFile.relativePath
    }
    const currentAccount = authService.getCurrentUserId()
    if (task.accountId === currentAccount) {
      history.value = [
        record,
        ...history.value.filter((item) => item.id !== record.id),
      ].slice(0, MAX_HISTORY)
      writeHistory(task.accountId, history.value)
    } else {
      // 账号切换/登出时旧账号任务被中止：只写入旧账号自己的历史，不污染当前账号界面。
      const existing = readHistory(task.accountId)
      const next = [
        record,
        ...existing.filter((item) => item.id !== record.id),
      ].slice(0, MAX_HISTORY)
      writeHistory(task.accountId, next)
    }
  }

  function finalizeTask(
    task: UploadTask,
    status: UploadHistoryRecord['status'],
    error: string,
  ) {
    task.status = status
    task.error = error
    task.finishedAt = Date.now()
    if (status === 'done') task.progress = 100
    recordHistory(task, status, error)
    if (status === 'error') {
      visible.value = true
      collapsed.value = false
    }
  }

  async function execute(task: UploadTask, controller: AbortController) {
    const signal = controller.signal
    const gate = gates.get(task.id)
    const stopped = () =>
      signal.aborted ||
      task.status === 'cancelled' ||
      task.accountId !== authService.getCurrentUserId()
    try {
      if (stopped()) throw new Error('上传已取消')
      const onProgress = (pct: number) => {
        if (stopped() || task.status === 'paused' || task.status === 'conflict') return
        task.progress = Math.max(0, Math.min(99, Math.round(pct)))
        if (pct >= 100 && task.status === 'uploading') task.status = 'saving'
      }
      // 每次执行使用新的 Rust 控制 id；路径重试切换 id 时由 service 通过 onUploadId 更新。
      const runControlId = `x${task.id}-${++runSeq}`
      const options: UploadTransferOptions = {
        signal,
        accountId: task.accountId,
        uploadId: runControlId,
        // File 分片链路在写下一片/commit 前经闸门等待；本地路径直传由 Rust 流式 body 暂停。
        pauseGate: task.file && !task.localFile ? gate : undefined,
        duplicatePolicy: duplicatePolicy.value,
        onConflict: (ctx) => requestConflict(task, ctx, signal),
        onUploadId: (id) => {
          if (!id) return
          rustIds.set(task.id, id)
          if (task.status === 'paused') {
            void invoke('store_upload_pause', { id }).catch(() => {})
          }
        },
        isPaused: () => task.status === 'paused',
      }
      const targetDirId = task.resolveDirId
        ? await awaitWithSignal(task.resolveDirId(options), signal)
        : task.dirId
      if (stopped()) throw new Error('上传已取消')
      if (!targetDirId) throw new Error('请先进入一个目录')
      if (task.file && gate) {
        await gate.wait(signal)
        if (stopped()) throw new Error('上传已取消')
      }
      if (task.localFile) {
        await uploadLocalFileToDir(task.localFile, targetDirId, onProgress, options)
      } else if (task.file) {
        await uploadFileToDir(task.file, targetDirId, onProgress, options)
      } else {
        throw new Error('上传文件不存在')
      }
      if (stopped()) throw new Error('上传已取消')
      gate?.resume()
      finalizeTask(task, 'done', '')
      task.onSettled?.()
    } catch (e: unknown) {
      if (signal.aborted || task.status === 'cancelled') {
        finalizeTask(task, 'cancelled', '')
        return
      }
      if (task.accountId !== authService.getCurrentUserId()) {
        finalizeTask(task, 'cancelled', '')
        return
      }
      if (isUploadSkippedError(e)) {
        finalizeTask(task, 'skipped', '')
        task.onSettled?.()
        return
      }
      if (task.status === 'paused') {
        // 暂停等待期间如果因非取消原因失败（如 spool 已被清理），按失败保留可重试。
        finalizeTask(task, 'error', errorText(e))
        return
      }
      finalizeTask(task, 'error', errorText(e))
    }
  }

  function pauseRust(taskId: string): void {
    const rustId = rustIds.get(taskId)
    if (rustId) void invoke('store_upload_pause', { id: rustId }).catch(() => {})
  }

  function resumeRust(taskId: string): void {
    const rustId = rustIds.get(taskId)
    if (rustId) void invoke('store_upload_resume', { id: rustId }).catch(() => {})
  }

  /** 取消等待中、暂停中、冲突中或进行中的任务；活动任务的 spool 由服务层 finally 调用 Rust 清理。 */
  function cancel(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || !isActiveStatus(task.status)) return
    const controller = controllers.get(id)
    const gate = gates.get(id)
    if (controller) {
      task.status = 'cancelled'
      task.error = ''
      gate?.cancel()
      controller.abort()
    } else {
      finalizeTask(task, 'cancelled', '')
      pump()
    }
  }

  function cancelAll() {
    for (const task of [...tasks.value]) {
      if (isActiveStatus(task.status)) cancel(task.id)
    }
  }

  /**
   * 任务级暂停：
   * - queued：改为 paused，不再被 pump 启动；
   * - File 分片 uploading：闸门暂停，分片循环停在当前 offset，不 commit、不丢已写分片；
   * - 本地路径直传 uploading：调用 Rust `store_upload_pause` 暂停流式 body，不关闭连接；
   * - saving（正在保存到云盘）：暂不可暂停。
   */
  function pause(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task) return
    if (task.status === 'queued') {
      task.status = 'paused'
      return
    }
    if (task.status !== 'uploading') return
    if (!controllers.has(id)) return
    if (task.file && !task.localFile) {
      const gate = gates.get(id)
      if (!gate) return
      gate.pause()
    }
    task.status = 'paused'
    pauseRust(id)
  }

  /** 任务级继续：活动任务恢复闸门与 Rust 流式上传；排队任务重新进入队列。 */
  function resume(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || task.status !== 'paused') return
    if (controllers.has(task.id)) {
      task.status = 'uploading'
      gates.get(task.id)?.resume()
      resumeRust(task.id)
      return
    }
    task.status = 'queued'
    if (queuePaused.value) bypassPaused.add(task.id)
    pump()
  }

  /** 队列级暂停：不再启动排队任务；可暂停的进行中任务（File 与本地路径）同步暂停。 */
  function pauseAll() {
    queuePaused.value = true
    for (const task of [...tasks.value]) {
      if (task.status === 'uploading') {
        pause(task.id)
      }
    }
  }

  /** 队列级继续：放行所有已暂停任务与排队任务。 */
  function resumeAll() {
    queuePaused.value = false
    bypassPaused.clear()
    for (const task of tasks.value) {
      if (task.status !== 'paused') continue
      if (controllers.has(task.id)) {
        task.status = 'uploading'
        gates.get(task.id)?.resume()
        resumeRust(task.id)
      } else {
        task.status = 'queued'
      }
    }
    pump()
  }

  function retry(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || (task.status !== 'error' && task.status !== 'cancelled')) return
    if (task.accountId && task.accountId !== authService.getCurrentUserId()) {
      task.status = 'error'
      task.error = '账号已切换，请重新上传'
      visible.value = true
      collapsed.value = false
      return
    }
    task.status = 'queued'
    task.error = ''
    task.conflict = undefined
    task.progress = 0
    task.finishedAt = undefined
    if (queuePaused.value) bypassPaused.add(task.id)
    visible.value = true
    collapsed.value = false
    pump()
  }

  function retryAll() {
    let changed = false
    for (const task of tasks.value) {
      if (task.status !== 'error') continue
      if (task.accountId && task.accountId !== authService.getCurrentUserId()) {
        task.error = '账号已切换，请重新上传'
        continue
      }
      task.status = 'queued'
      task.error = ''
      task.conflict = undefined
      task.progress = 0
      task.finishedAt = undefined
      if (queuePaused.value) bypassPaused.add(task.id)
      changed = true
    }
    if (changed) {
      visible.value = true
      collapsed.value = false
      pump()
    }
  }

  function remove(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || isActiveStatus(task.status)) return
    tasks.value = tasks.value.filter((t) => t.id !== id)
    dismissHistory(id)
    if (!tasks.value.length && !visibleHistory().length) {
      visible.value = false
      collapsed.value = false
    }
  }

  function dismissHistory(id: string) {
    const before = history.value.length
    history.value = history.value.filter((item) => item.id !== id)
    if (history.value.length !== before) {
      writeHistory(knownAccountId, history.value)
    }
  }

  function clearHistory() {
    history.value = []
    writeHistory(knownAccountId, history.value)
  }

  function clearFinished() {
    const isFinished = (status: UploadStatus) => status === 'done' || status === 'skipped'
    const removed = new Set(
      tasks.value.filter((t) => isFinished(t.status)).map((t) => t.id),
    )
    tasks.value = tasks.value.filter((t) => !isFinished(t.status))
    if (removed.size) {
      history.value = history.value.filter((item) => !removed.has(item.id))
      writeHistory(knownAccountId, history.value)
    }
    if (!tasks.value.length && !visibleHistory().length) {
      visible.value = false
      collapsed.value = false
    }
  }

  function clearCancelled() {
    const removed = new Set(
      tasks.value.filter((t) => t.status === 'cancelled').map((t) => t.id),
    )
    tasks.value = tasks.value.filter((t) => t.status !== 'cancelled')
    if (removed.size) {
      history.value = history.value.filter((item) => !removed.has(item.id))
      writeHistory(knownAccountId, history.value)
    }
    if (!tasks.value.length && !visibleHistory().length) {
      visible.value = false
      collapsed.value = false
    }
  }

  /** 历史记录里尚未在当前任务面板中的条目（避免同一任务重复展示）。 */
  function visibleHistory(): UploadHistoryRecord[] {
    if (!history.value.length) return []
    const taskIds = new Set(tasks.value.map((task) => task.id))
    return history.value.filter((item) => !taskIds.has(item.id))
  }

  /**
   * 从历史记录重新上传：仅本地路径任务能重建 LocalUploadEntry；
   * File 任务没有文件句柄，必须提示用户重新选择文件，不伪造可重试。
   */
  function reuploadFromHistory(id: string): boolean {
    const record = history.value.find((item) => item.id === id)
    if (!record || record.source !== 'local' || !record.localPath) return false
    if (!record.dirId) return false
    const entry: LocalUploadEntry = {
      path: record.localPath,
      name: record.localName || record.name,
      relativePath: record.relativePath || record.name,
      size: record.size,
    }
    dismissHistory(id)
    enqueueLocal([entry], record.dirId, record.dirLabel)
    return true
  }

  function setConcurrency(value: number) {
    const next = setUploadConcurrency(value)
    concurrency.value = next
    pump()
  }

  function setDuplicatePolicy(policy: UploadDuplicatePolicy) {
    if (policy !== 'ask' && policy !== 'overwrite' && policy !== 'skip' && policy !== 'rename') {
      return
    }
    duplicatePolicy.value = policy
    try {
      localStorage.setItem(DUPLICATE_POLICY_KEY, policy)
    } catch {
      /* ignore */
    }
  }

  function close() {
    // 有进行中、暂停、冲突或失败任务时只收起，避免把进度/可重试项藏掉；全部结束才隐藏并清理完成项。
    if (
      tasks.value.some((t) => isActiveStatus(t.status) || t.status === 'error')
    ) {
      collapsed.value = true
    } else {
      tasks.value = tasks.value.filter(
        (t) =>
          t.status !== 'done' &&
          t.status !== 'skipped' &&
          t.status !== 'cancelled',
      )
      visible.value = false
      collapsed.value = false
    }
  }

  /** 账号切换/登出：中止旧账号活动上传（服务层核对账号并清理 spool），移除旧账号任务。 */
  function handleAccountChange(currentAccountId: string) {
    let changed = false
    for (const task of tasks.value) {
      if (task.accountId === currentAccountId) continue
      if (isActiveStatus(task.status)) {
        const controller = controllers.get(task.id)
        gates.get(task.id)?.cancel()
        task.status = 'cancelled'
        task.error = ''
        controller?.abort()
        changed = true
      }
    }
    const before = tasks.value.length
    tasks.value = tasks.value.filter((t) => t.accountId === currentAccountId)
    if (tasks.value.length !== before) changed = true
    queuePaused.value = false
    bypassPaused.clear()
    history.value = readHistory(currentAccountId)
    if (!tasks.value.length) {
      visible.value = false
      collapsed.value = false
    }
    if (changed) pump()
  }

  // 登录/退出/切换账号都会同步 auth.token；token 续期时账号不变，不触发取消。
  watch(
    () => [auth.token, auth.user?.id] as const,
    () => {
      const current = authService.getCurrentUserId()
      if (current === knownAccountId) return
      knownAccountId = current
      handleAccountChange(current)
    },
    { flush: 'sync' },
  )

  return {
    tasks,
    history,
    visible,
    collapsed,
    concurrency,
    duplicatePolicy,
    queuePaused,
    enqueue,
    enqueueWithPaths,
    enqueueLocal,
    cancel,
    cancelAll,
    pause,
    resume,
    pauseAll,
    resumeAll,
    retry,
    retryAll,
    remove,
    clearFinished,
    clearCancelled,
    clearHistory,
    dismissHistory,
    visibleHistory,
    reuploadFromHistory,
    setConcurrency,
    setDuplicatePolicy,
    resolveConflict,
    close,
  }
})
