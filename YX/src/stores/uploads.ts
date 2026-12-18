import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import {
  uploadFileToDir,
  uploadLocalFileToDir,
  type LocalUploadEntry,
  type UploadPauseGate,
} from '../services/disk-upload'
import { createDirectoryResolver } from '../services/disk-pan'
import { authService } from '../services/auth'
import { useAuthStore } from './auth'

export type UploadStatus =
  | 'queued'
  | 'uploading'
  | 'saving'
  | 'paused'
  | 'done'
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
  resolveDirId?: () => Promise<string>
  status: UploadStatus
  /** 上传进度 0-100 */
  progress: number
  /** 文件大小（字节），用于总进度与展示；目录扫描/File 均可拿到 */
  size: number
  /** 发起上传时的账号 id，上传全程核对，账号切换/登出时中止该账号任务 */
  accountId: string
  error: string
  /** File 分片链路可暂停；本地路径直传由 Rust 流式读取，活动时不可暂停 */
  source: UploadSource
  createdAt: number
  finishedAt?: number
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
  status: 'done' | 'error' | 'cancelled'
  error: string
  source: UploadSource
  /** 仅本地路径上传可重建；File 任务重启后需重新选择文件 */
  localPath?: string
  localName?: string
  relativePath?: string
  createdAt: number
  finishedAt: number
}

const CONCURRENCY_KEY = 'yx.upload.concurrency'
const HISTORY_PREFIX = 'yx.upload.history.'
const MIN_CONCURRENCY = 1
const MAX_CONCURRENCY = 4
const DEFAULT_CONCURRENCY = 2
const MAX_HISTORY = 50

function clampConcurrency(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CONCURRENCY
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(value)))
}

function readConcurrency(): number {
  try {
    const raw = Number(localStorage.getItem(CONCURRENCY_KEY))
    if (Number.isFinite(raw) && raw >= MIN_CONCURRENCY && raw <= MAX_CONCURRENCY) {
      return clampConcurrency(raw)
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_CONCURRENCY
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
      if (status !== 'done' && status !== 'error' && status !== 'cancelled') continue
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
    status === 'paused'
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
  const concurrency = ref(readConcurrency())
  /** 队列级暂停：暂停后不再自动启动 queued 任务；单独「继续」的任务通过 bypass 放行 */
  const queuePaused = ref(false)
  let seq = 0
  let active = 0
  const controllers = new Map<string, AbortController>()
  const gates = new Map<string, PauseGate>()
  const bypassPaused = new Set<string>()

  const auth = useAuthStore()
  let knownAccountId = authService.getCurrentUserId()
  history.value = readHistory(knownAccountId)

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
    const resolveDirectory = createDirectoryResolver(dirId)
    const now = Date.now()
    for (const { file, relativePath } of items) {
      const rel = relativePath || file.name
      tasks.value.push({
        id: newTaskId(),
        name: rel,
        dirId,
        dirLabel,
        file,
        resolveDirId: () => resolveDirectory(rel),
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
    const resolveDirectory = createDirectoryResolver(dirId)
    const now = Date.now()
    for (const file of files) {
      tasks.value.push({
        id: newTaskId(),
        name: file.relativePath,
        dirId,
        dirLabel,
        localFile: file,
        resolveDirId: () => resolveDirectory(file.relativePath),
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

  function run(task: UploadTask) {
    if (task.status !== 'queued') return
    bypassPaused.delete(task.id)
    task.status = 'uploading'
    task.progress = 0
    task.error = ''
    task.finishedAt = undefined
    active += 1
    const controller = new AbortController()
    controllers.set(task.id, controller)
    gates.set(task.id, new PauseGate())
    void execute(task, controller).finally(() => {
      if (controllers.get(task.id) === controller) controllers.delete(task.id)
      gates.delete(task.id)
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
        if (stopped() || task.status === 'paused') return
        task.progress = Math.max(0, Math.min(99, Math.round(pct)))
        if (pct >= 100 && task.status === 'uploading') task.status = 'saving'
      }
      const targetDirId = task.resolveDirId
        ? await awaitWithSignal(task.resolveDirId(), signal)
        : task.dirId
      if (stopped()) throw new Error('上传已取消')
      if (!targetDirId) throw new Error('请先进入一个目录')
      if (task.file && gate) {
        await gate.wait(signal)
        if (stopped()) throw new Error('上传已取消')
      }
      const options = {
        signal,
        accountId: task.accountId,
        // 本地路径直传在 Rust 流式读取文件，不支持暂停；只有 File 分片链路挂闸门。
        pauseGate: task.file && !task.localFile ? gate : undefined,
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
      if (task.status === 'paused') {
        // 暂停等待期间如果因非取消原因失败（如 spool 已被清理），按失败保留可重试。
        finalizeTask(task, 'error', errorText(e))
        return
      }
      finalizeTask(task, 'error', errorText(e))
    }
  }

  /** 取消等待中、暂停中或进行中的任务；活动任务的 spool 由服务层 finally 调用 Rust 清理。 */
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
   * - 本地路径直传 uploading/saving：Rust 正在流式发送请求体，不支持安全暂停，直接忽略；
   * - saving（正在 commit/share）：暂不可暂停。
   */
  function pause(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task) return
    if (task.status === 'queued') {
      task.status = 'paused'
      return
    }
    if (task.status !== 'uploading') return
    if (task.localFile || !task.file) return
    const gate = gates.get(id)
    if (!gate || !controllers.has(id)) return
    gate.pause()
    task.status = 'paused'
  }

  /** 任务级继续：活动任务恢复闸门从当前 offset 继续；排队任务重新进入队列。 */
  function resume(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || task.status !== 'paused') return
    if (controllers.has(task.id)) {
      task.status = 'uploading'
      gates.get(task.id)?.resume()
      return
    }
    task.status = 'queued'
    if (queuePaused.value) bypassPaused.add(task.id)
    pump()
  }

  /** 队列级暂停：不再启动排队任务；可暂停的进行中 File 任务同步暂停。 */
  function pauseAll() {
    queuePaused.value = true
    for (const task of [...tasks.value]) {
      if (task.status === 'uploading' && task.file && !task.localFile) {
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
    const removed = new Set(
      tasks.value.filter((t) => t.status === 'done').map((t) => t.id),
    )
    tasks.value = tasks.value.filter((t) => t.status !== 'done')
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
    const next = clampConcurrency(value)
    concurrency.value = next
    try {
      localStorage.setItem(CONCURRENCY_KEY, String(next))
    } catch {
      /* ignore */
    }
    pump()
  }

  function close() {
    // 有进行中、暂停或失败任务时只收起，避免把进度/可重试项藏掉；全部结束才隐藏并清理完成项。
    if (
      tasks.value.some((t) => isActiveStatus(t.status) || t.status === 'error')
    ) {
      collapsed.value = true
    } else {
      tasks.value = tasks.value.filter(
        (t) => t.status !== 'done' && t.status !== 'cancelled',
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
    close,
  }
})
