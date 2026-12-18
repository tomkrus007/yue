/**
 * 本地编辑监听（D6）：轮询本地文件 size/mtime，检测到修改并稳定后自动回传云端。
 *
 * - 通过 Rust 命令 `local_file_stat` 读取本地普通文件的 size/mtime（Unix 毫秒）；
 * - 首次成功读取记录基线；之后 size 或 mtime 变化且稳定（debounce）后触发回传；
 * - 同一 watch 同时只允许一个上传，上传期间继续轮询；若文件又有变化，上传成功后按最新
 *   文件内容再次触发回传（dirty 通过「最新观测状态 != 基线」自然表达）；
 * - 成功后把 currentRemoteId 更新为新文件 id，后续覆盖删除新 id、返回再下一个新 id；
 * - 失败保留 watch，回调 onError 并进入 3 秒冷却重试；文件临时不存在只忽略本轮轮询；
 * - 监听 authService.onSessionChange：账号变化/登出时停止全部 watch 并中止上传；
 * - 应用卸载（beforeunload/pagehide）时清理全部 watch 与定时器。
 *
 * 本模块不引用 disk-advanced，避免循环依赖；openFileForLocalEdit 在此之上封装。
 */
import { invoke } from '@tauri-apps/api/core'
import { authService } from './auth'
import {
  replaceRemoteFileFromLocal,
  sanitizeReplaceError,
} from './disk-replace'

export interface LocalEditWatchTarget {
  /** 云端文件 id（首次回传时删除的旧文件 id） */
  fileId: string
  /** 文件显示名（也作为回传后的最终名称） */
  name: string
  /** 云端目录 id（回传目标目录） */
  dirId: string
  /** 本地文件绝对路径 */
  path: string
  /** 初始本地大小（可选，仅作记录；基线由首次轮询得到） */
  size?: number
  /** 云端修改时间（可选） */
  updatedAt?: number
  /** 发起时的账号 id；缺省取当前登录账号 */
  accountId?: string
}

export type LocalEditWatchStatus =
  | 'watching'
  | 'uploading'
  | 'saved'
  | 'error'
  | 'stopped'

export interface LocalEditWatchCallbacks {
  onSaved?: (payload: {
    watchId: string
    name: string
    newFileId: string
    trashedOldId?: string
  }) => void
  onError?: (payload: {
    watchId: string
    name: string
    error: string
  }) => void
  onStatus?: (payload: {
    watchId: string
    name: string
    status: LocalEditWatchStatus
  }) => void
}

export interface LocalEditWatchOptions {
  /** 轮询间隔（毫秒），默认 1000，最小 300 */
  pollMs?: number
  /** 修改稳定等待（毫秒），默认 800，最小 200 */
  debounceMs?: number
}

export interface LocalEditWatchHandle {
  watchId: string
  stop: () => void
}

interface LocalFileStat {
  size: number
  mtime: number
}

interface LocalEditWatchEntry {
  watchId: string
  currentRemoteId: string
  name: string
  dirId: string
  path: string
  accountId: string
  callbacks: LocalEditWatchCallbacks
  pollMs: number
  debounceMs: number
  timer: ReturnType<typeof setTimeout> | null
  stopped: boolean
  uploading: boolean
  uploadAbort: AbortController | null
  baseline: LocalFileStat | null
  lastSeen: LocalFileStat | null
  /** 最近一次观测到 file stat 变化的时间 */
  lastChangeAt: number
  /** 失败重试冷却截止时间 */
  retryAfter: number
}

const DEFAULT_POLL_MS = 1000
const DEFAULT_DEBOUNCE_MS = 800
const RETRY_COOLDOWN_MS = 3000

const watches = new Map<string, LocalEditWatchEntry>()
let sessionUnsub: (() => void) | null = null
let watchedAccountId = ''
let unloadBound = false

function clampMs(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

function reportCallbackError(label: string, error: unknown): void {
  console.error(`[本地编辑] ${label} 回调异常`, error)
}

function emitStatus(
  entry: LocalEditWatchEntry,
  status: LocalEditWatchStatus,
): void {
  if (entry.stopped && status !== 'stopped') return
  try {
    entry.callbacks.onStatus?.({
      watchId: entry.watchId,
      name: entry.name,
      status,
    })
  } catch (error) {
    reportCallbackError('onStatus', error)
  }
}

function bindSession(accountId: string): void {
  watchedAccountId = accountId
  if (!unloadBound && typeof window !== 'undefined') {
    unloadBound = true
    window.addEventListener('beforeunload', () => stopAllLocalEditWatches())
    window.addEventListener('pagehide', () => stopAllLocalEditWatches())
  }
  if (sessionUnsub) return
  sessionUnsub = authService.onSessionChange(() => {
    const current = authService.getCurrentUserId()
    const token = authService.getAccessToken()
    if (!token || !current || current !== watchedAccountId) {
      stopAllLocalEditWatches()
    }
  })
}

/** 停止单个监听：清理定时器、中止进行中的上传，并回调 onStatus('stopped')。 */
export function stopLocalEditWatch(watchId: string): void {
  const entry = watches.get(watchId)
  if (!entry) return
  watches.delete(watchId)
  if (entry.stopped) return
  entry.stopped = true
  if (entry.timer !== null) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  const controller = entry.uploadAbort
  entry.uploadAbort = null
  try {
    controller?.abort()
  } catch {
    /* ignore */
  }
  try {
    entry.callbacks.onStatus?.({
      watchId: entry.watchId,
      name: entry.name,
      status: 'stopped',
    })
  } catch (error) {
    reportCallbackError('onStatus', error)
  }
  if (watches.size === 0 && sessionUnsub) {
    const unsub = sessionUnsub
    sessionUnsub = null
    watchedAccountId = ''
    unsub()
  }
}

/** 停止全部监听（账号切换/登出/应用卸载）。 */
export function stopAllLocalEditWatches(): void {
  for (const watchId of Array.from(watches.keys())) {
    stopLocalEditWatch(watchId)
  }
  if (sessionUnsub) {
    const unsub = sessionUnsub
    sessionUnsub = null
    unsub()
  }
  watchedAccountId = ''
}

/** 当前仍在监听的 watchId 列表。 */
export function listLocalEditWatches(): string[] {
  return Array.from(watches.keys())
}

function scheduleNext(entry: LocalEditWatchEntry): void {
  if (entry.stopped) return
  entry.timer = setTimeout(() => {
    entry.timer = null
    void poll(entry)
  }, entry.pollMs)
}

async function poll(entry: LocalEditWatchEntry): Promise<void> {
  if (entry.stopped) return
  let stat: LocalFileStat | null = null
  try {
    stat = await invoke<LocalFileStat | null>('local_file_stat', {
      path: entry.path,
    })
  } catch {
    // 文件临时不存在/被编辑器占用/命令暂不可用都只忽略本轮，不报错也不停止。
    stat = null
  }
  if (entry.stopped) return
  if (
    stat &&
    typeof stat.size === 'number' &&
    Number.isFinite(stat.size) &&
    typeof stat.mtime === 'number' &&
    Number.isFinite(stat.mtime)
  ) {
    handleStat(entry, { size: stat.size, mtime: stat.mtime })
  }
  scheduleNext(entry)
}

function handleStat(entry: LocalEditWatchEntry, stat: LocalFileStat): void {
  const now = Date.now()
  if (!entry.baseline || !entry.lastSeen) {
    entry.baseline = { ...stat }
    entry.lastSeen = { ...stat }
    entry.lastChangeAt = now
    return
  }
  const seenChanged =
    stat.size !== entry.lastSeen.size || stat.mtime !== entry.lastSeen.mtime
  if (seenChanged) {
    entry.lastSeen = { ...stat }
    entry.lastChangeAt = now
  }
  const differsFromBaseline =
    stat.size !== entry.baseline.size || stat.mtime !== entry.baseline.mtime
  if (!differsFromBaseline) {
    // 文件恢复到已回传版本：上传中不改基线，由上传完成逻辑决定是否再来一轮。
    return
  }
  if (entry.uploading) return
  if (now < entry.retryAfter) return
  if (now - entry.lastChangeAt < entry.debounceMs) return
  // 连续一次轮询 size/mtime 未变且超过 debounce：认为编辑器写完，开始回传。
  void runUpload(entry, stat)
}

async function runUpload(
  entry: LocalEditWatchEntry,
  stat: LocalFileStat,
): Promise<void> {
  if (entry.stopped || entry.uploading) return
  entry.uploading = true
  const controller = new AbortController()
  entry.uploadAbort = controller
  emitStatus(entry, 'uploading')
  const previousRemoteId = entry.currentRemoteId
  try {
    const result = await replaceRemoteFileFromLocal({
      dirId: entry.dirId,
      oldFileId: previousRemoteId,
      name: entry.name,
      localPath: entry.path,
      size: stat.size,
      accountId: entry.accountId,
      signal: controller.signal,
    })
    if (entry.stopped) return
    entry.currentRemoteId = result.id
    entry.baseline = { ...stat }
    if (
      entry.lastSeen &&
      (entry.lastSeen.size !== stat.size || entry.lastSeen.mtime !== stat.mtime)
    ) {
      // 上传期间文件又有修改：等一次 debounce 后再按最新文件继续回传。
      entry.lastChangeAt = Date.now()
    }
    entry.retryAfter = 0
    try {
      entry.callbacks.onSaved?.({
        watchId: entry.watchId,
        name: result.name,
        newFileId: result.id,
        ...(result.trashedOldId ? { trashedOldId: result.trashedOldId } : {}),
      })
    } catch (error) {
      reportCallbackError('onSaved', error)
    }
    emitStatus(entry, 'saved')
  } catch (error) {
    if (entry.stopped) return
    const message = sanitizeReplaceError(error, '自动回传失败')
    if (/账号已切换/.test(message)) {
      stopLocalEditWatch(entry.watchId)
      return
    }
    if (/操作已取消|上传已取消/.test(message)) return
    entry.retryAfter = Date.now() + RETRY_COOLDOWN_MS
    try {
      entry.callbacks.onError?.({
        watchId: entry.watchId,
        name: entry.name,
        error: message,
      })
    } catch (callbackError) {
      reportCallbackError('onError', callbackError)
    }
    emitStatus(entry, 'error')
  } finally {
    if (entry.uploadAbort === controller) entry.uploadAbort = null
    entry.uploading = false
  }
}

/**
 * 开始监听一个本地编辑文件：首次轮询记录基线，后续修改稳定后自动调用
 * replaceRemoteFileFromLocal 回传。返回 watchId 与 stop()。
 */
export function startLocalEditWatch(
  target: LocalEditWatchTarget,
  callbacks: LocalEditWatchCallbacks = {},
  options: LocalEditWatchOptions = {},
): LocalEditWatchHandle {
  const fileId = String(target?.fileId ?? '').trim()
  const name = String(target?.name ?? '').trim() || '文件'
  const dirId = String(target?.dirId ?? '').trim()
  const path = String(target?.path ?? '').trim()
  if (!fileId) throw new Error('缺少云端文件 ID，无法开启本地编辑监听')
  if (!dirId) throw new Error('缺少云端目录 ID，无法开启本地编辑监听')
  if (!path) throw new Error('缺少本地文件路径，无法开启本地编辑监听')
  if (!authService.getAccessToken()) {
    throw new Error('未登录或登录已过期，请重新登录')
  }
  const accountId =
    String(target.accountId ?? '').trim() || authService.getCurrentUserId()
  if (!accountId) throw new Error('未登录或登录已过期，请重新登录')
  if (authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，操作已取消')
  }
  const pollMs = clampMs(options.pollMs, 300, 60000, DEFAULT_POLL_MS)
  const debounceMs = clampMs(options.debounceMs, 200, 10000, DEFAULT_DEBOUNCE_MS)
  const watchId = `le-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`
  const entry: LocalEditWatchEntry = {
    watchId,
    currentRemoteId: fileId,
    name,
    dirId,
    path,
    accountId,
    callbacks,
    pollMs,
    debounceMs,
    timer: null,
    stopped: false,
    uploading: false,
    uploadAbort: null,
    baseline: null,
    lastSeen: null,
    lastChangeAt: 0,
    retryAfter: 0,
  }
  watches.set(watchId, entry)
  bindSession(accountId)
  emitStatus(entry, 'watching')
  void poll(entry)
  return {
    watchId,
    stop: () => stopLocalEditWatch(watchId),
  }
}
