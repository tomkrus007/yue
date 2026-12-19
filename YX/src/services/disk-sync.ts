/**
 * 云盘「同步到本地」前端引擎（单向下行镜像 MVP）。
 *
 * 职责：
 *   1. 递归拉取远端目录树（复用 `disk-pan.ts` 的 `listDir`，只取元数据）；
 *   2. 封装 §6.3.3 的 Rust `disk_sync_*` 命令（JSON 全部 camelCase）；
 *   3. 文件下载执行器：候选地址（旧 openapi stream → pan sign fallback）、
 *      401 刷新、原始字节 IPC 分片写入、账号会话与取消检查、错误脱敏。
 *
 * 约束：
 *   - 所有 HTTP 必须走 `@tauri-apps/plugin-http` 的 fetch；
 *   - 分片字节必须通过 `invoke(cmd, Uint8Array, { headers })` 原始字节通道，
 *     绝不能塞进普通对象参数（否则会退化成数字数组走 JSON IPC）；
 *   - token 不落库，只从 `authService` 读取；
 *   - 下载/同步过程中的每个异步回调都要核对发起账号，避免账号切换后写错数据。
 */
import { invoke } from '@tauri-apps/api/core'
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { diskClient } from './disk-client'
import { downloadUrl, listDir, type PanDiskItem } from './disk-pan'
import { readResponse } from './im/transfers'

export type SyncTaskStatus =
  | 'idle'
  | 'syncing'
  | 'paused'
  | 'error'
  | 'abandoned'
  | (string & {})

export type SyncTaskMode = 'download_only' | 'bidirectional' | (string & {})

export type SyncConflictPolicy =
  | 'backup_and_overwrite'
  | 'skip'
  | 'local_overwrite_cloud'
  | (string & {})

/** 与 Rust `DEFAULT_IGNORE_PATTERNS` 保持一致；分号/逗号分隔的后缀、前缀或通配符。 */
export const DEFAULT_SYNC_IGNORE_PATTERNS =
  '.DS_Store;.saving;.partial;.download;.tmp;~$'

/** Rust `SyncTask`（`disk_sync.db` sync_tasks 行，JSON camelCase） */
export interface SyncTask {
  id: string
  accountId: string
  driveKind: string
  dirId: string
  dirName: string
  serverLabel: string
  localPath: string
  mode: SyncTaskMode
  conflictPolicy: SyncConflictPolicy
  /** 忽略规则（分号/逗号分隔）；旧后端可能缺省 */
  ignorePatterns?: string
  /** 跳过超过该大小的文件（MB）；null/0 表示不限 */
  maxFileSizeMb?: number | null
  status: SyncTaskStatus
  lastSyncAt?: number | null
  lastError?: string | null
  createdAt: number
  /** 兼容实现可能返回的暂停布尔字段；正常由 status === 'paused' 表示 */
  paused?: boolean
}

/**
 * 传给 `disk_sync_prepare_plan` 的远端条目（与 T1 Rust `SyncRemoteItem` 一一对应）。
 *
 * `type` 字段在 Rust 侧是 `#[serde(rename = "type", alias = "itemType")]`：
 * 同时发送 `type` 与 `itemType` 会触发 serde duplicate field，因此这里只保留 `type`。
 * 权限受限条目也必须保留并携带 `permissions`，由 Rust 标记 skipped 并保留本地文件。
 */
export interface SyncRemoteItem {
  id: string
  parentId: string | null
  name: string
  type: 'D' | 'F'
  size: number | null
  updatedAt: number | null
  permissions?: Record<string, boolean>
}

/** Rust `SyncAction`；T1 约定 camelCase，同时兼容文档示例里的 snake_case 字段。 */
export interface SyncAction {
  kind: string
  relPath?: string
  rel_path?: string
  remoteId?: string
  remote_id?: string
  fromRel?: string
  from_rel?: string
  toRel?: string
  to_rel?: string
  size?: number | null
  updatedAt?: number | null
  updated_at?: number | null
  localMtime?: number | null
  local_mtime?: number | null
  parentRemoteId?: string | null
  parent_remote_id?: string | null
  backupExisting?: boolean
  backup_existing?: boolean
  [key: string]: unknown
}

export interface SyncActionError {
  actionIndex?: number
  kind?: string
  relPath?: string | null
  rel_path?: string | null
  remoteId?: string | null
  remote_id?: string | null
  error?: string
  message?: string
  [key: string]: unknown
}

/** T1 `SyncConflict`（camelCase） */
export interface SyncConflict {
  remoteId: string
  relPath: string
  reason: string
  /** backup_and_overwrite | skip | blocked */
  policy: string
}

/** T1 `SyncPlan`（camelCase）；不再丢弃 conflicts/downloadCount/unchangedCount/filtered */
export interface SyncFilteredItem {
  remoteId: string
  relPath: string
  reason: string
}

export interface SyncPlan {
  taskId: string
  actions: SyncAction[]
  conflicts: SyncConflict[]
  downloadCount: number
  /** 需要上传到云端的文件动作数（旧后端缺省时由前端从 actions 统计） */
  uploadCount?: number
  /** 需要删除/同步删除到云端的动作数（旧后端缺省时由前端从 actions 统计） */
  remoteDeleteCount?: number
  unchangedCount: number
  /** 按忽略规则/大小上限过滤跳过的文件数（保留本地已有文件，不算远端删除） */
  filteredCount: number
  filtered: SyncFilteredItem[]
}

export interface SyncReconcileResult {
  taskId: string
  entryCount: number
  removedCount: number
}

export type SyncLocalScanReport = Record<string, unknown>

/** 远端同步根目录已删除/无权限：调用方应调用 `disk_sync_mark_abandoned` */
export class SyncRootInvalidError extends Error {
  readonly rootInvalid = true

  constructor(message = '远端同步目录不存在或无权访问') {
    super(message)
    this.name = 'SyncRootInvalidError'
  }
}

export function isSyncRootInvalidError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { rootInvalid?: boolean }).rootInvalid === true
  )
}

export const SYNC_MAX_DEPTH = 32
export const SYNC_MAX_ITEMS = 10000
const LIST_ATTEMPTS = 3

/** 全局下载限速配置（KB/s，0/空表示不限）；与传输设置/云盘下载共用同一个 key */
export const DOWNLOAD_RATE_STORAGE_KEY = 'yx.transfer.downloadRateKbps'

/** 读取下载限速（KB/s）；无配置或非法值返回 0 表示不限速 */
export function getDownloadRateKbps(): number {
  try {
    if (typeof localStorage === 'undefined') return 0
    const raw = localStorage.getItem(DOWNLOAD_RATE_STORAGE_KEY)
    if (raw === null || !raw.trim()) return 0
    const value = Number(raw)
    if (Number.isFinite(value) && value > 0) return value
  } catch {
    /* ignore */
  }
  return 0
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 限速等待：分段 sleep 并在每段前核对取消/账号，避免限速期间切换账号仍在等待 */
async function throttleWait(
  ms: number,
  accountId: string,
  signal: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    ensureAccount(accountId, signal)
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    await sleep(Math.min(remaining, 100))
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string' && error.trim()) return error
  if (error == null) return ''
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** 错误脱敏：去掉 URL、access_token 与 Bearer 凭证，限制长度，供 UI 直接展示 */
export function sanitizeSyncError(error: unknown, fallback = '同步失败'): string {
  const raw = errorMessage(error)
  if (!raw.trim()) return fallback
  if (/command\s+\S+\s+not\s+found/i.test(raw)) {
    return '同步服务暂不可用，请更新客户端后重试'
  }
  if (/HTTP\s*401\b|\b401\b|认证已过期|unauthorized/i.test(raw)) {
    return '登录状态已失效，请重新登录'
  }
  if (
    /error sending request|failed to fetch|fetch failed|networkerror|connection refused|connection reset|timed out|timeout|dns error|tls handshake/i.test(
      raw,
    )
  ) {
    return '网络连接失败，请检查网络后重试'
  }
  const text = raw
    .replace(/https?:\/\/[^\s)]+/gi, '[请求地址]')
    .replace(/([?&]access_token=)[^&\s)]+/gi, '$1***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, 200) || fallback
}

function ensureAccount(accountId: string, signal: AbortSignal): void {
  if (signal.aborted) throw new Error('同步已取消')
  if (!accountId || authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，同步已取消')
  }
}

const INVALID_ROOT_PATTERN =
  /HTTP\s*40[34]\b|\b40[34]\b|not\s*found|forbidden|access\s*denied|不存在|已删除|无权|无权限|权限不足|insufficient.*permission/i
const AUTH_ERROR_PATTERN = /HTTP\s*401|\b401\b|认证|未授权|token|登录/i

function isInvalidRootMessage(message: string): boolean {
  return INVALID_ROOT_PATTERN.test(message)
}

async function listDirWithRetry(
  dirId: string,
  accountId: string,
  signal: AbortSignal,
): Promise<PanDiskItem[]> {
  let lastError: unknown = null
  let refreshed = false
  for (let attempt = 1; attempt <= LIST_ATTEMPTS; attempt += 1) {
    ensureAccount(accountId, signal)
    try {
      const items = await listDir(dirId)
      ensureAccount(accountId, signal)
      if (items.length || attempt >= 2) return items
    } catch (error) {
      if (signal.aborted || authService.getCurrentUserId() !== accountId) throw error
      lastError = error
      // disk-pan 的 requestRaw 不处理 401：这里补一次刷新并重放当前目录请求。
      if (!refreshed && AUTH_ERROR_PATTERN.test(errorMessage(error))) {
        refreshed = true
        ensureAccount(accountId, signal)
        const fresh = await authService.refreshToken()
        ensureAccount(accountId, signal)
        if (!fresh) throw new Error('认证已过期，请重新登录')
        attempt -= 1
        continue
      }
      if (attempt === LIST_ATTEMPTS) throw error
    }
    await sleep(attempt === 1 ? 250 : 500)
    ensureAccount(accountId, signal)
  }
  if (lastError) throw lastError
  return []
}

export interface RemoteTreeOptions {
  signal?: AbortSignal
  /** 发起时的账号 id；缺省取当前账号。每次请求前后都会核对 */
  accountId?: string
  maxDepth?: number
  maxItems?: number
  /** 每扫描完一个目录回调一次已发现条目数 */
  onProgress?: (count: number) => void
}

/**
 * 递归拉取远端目录树（广度优先）。
 *
 * - `permissions.readable === false` 的目录与 `permissions.downloadable === false` 的文件
 *   仍作为条目返回并带上 `permissions`，但不递归其子目录、不下载；Rust 会据此标记
 *   skipped 并保留本地已有文件，若直接跳过条目会被误判成远端已删除。
 * - 自己维护 parentId / relPath，按 id 去重防环；
 * - 深度上限 32 层、条目上限 10000 项；
 * - 根目录 404/无权限抛 `SyncRootInvalidError`，由上层标记任务失效且不动本地文件。
 */
export async function fetchRemoteTree(
  rootDirId: string,
  options: RemoteTreeOptions = {},
): Promise<SyncRemoteItem[]> {
  const rootId = String(rootDirId || '')
  if (!rootId) throw new SyncRootInvalidError()
  const accountId = options.accountId ?? authService.getCurrentUserId()
  const signal = options.signal ?? new AbortController().signal
  const maxDepth = options.maxDepth ?? SYNC_MAX_DEPTH
  const maxItems = options.maxItems ?? SYNC_MAX_ITEMS

  const items: SyncRemoteItem[] = []
  const seenItems = new Set<string>()
  const seenDirs = new Set<string>([rootId])
  const queue: Array<{ id: string; relPath: string; depth: number }> = [
    { id: rootId, relPath: '', depth: 0 },
  ]

  while (queue.length) {
    ensureAccount(accountId, signal)
    const dir = queue.shift()!
    let children: PanDiskItem[]
    try {
      children = await listDirWithRetry(dir.id, accountId, signal)
    } catch (error) {
      if (dir.depth === 0 && isInvalidRootMessage(errorMessage(error))) {
        throw new SyncRootInvalidError()
      }
      throw error
    }

    for (const item of children) {
      ensureAccount(accountId, signal)
      const id = String(item?.id || '')
      if (!id || id === rootId || seenItems.has(id)) continue
      const isDir = item.type === 'D'
      const readableDenied = isDir && item.permissions?.readable === false
      if (items.length >= maxItems) {
        throw new Error(`同步目录条目过多（超过 ${maxItems} 项），已停止扫描`)
      }
      const name = String(item.name || '') || (isDir ? '未命名文件夹' : '未命名文件')
      const relPath = dir.relPath ? `${dir.relPath}/${name}` : name
      const parentRemoteId = dir.depth === 0 ? null : dir.id
      const itemType: 'D' | 'F' = isDir ? 'D' : 'F'
      const size =
        typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? item.size
          : null
      const updatedAt =
        typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
          ? item.updatedAt
          : null
      const permissions =
        item.permissions &&
        typeof item.permissions === 'object' &&
        !Array.isArray(item.permissions)
          ? { ...item.permissions }
          : undefined
      seenItems.add(id)
      items.push({
        id,
        parentId: parentRemoteId,
        name,
        type: itemType,
        size,
        updatedAt,
        ...(permissions ? { permissions } : {}),
      })
      if (isDir) {
        if (dir.depth + 1 > maxDepth) {
          throw new Error(`同步目录层级过深（超过 ${maxDepth} 层），已停止扫描`)
        }
        // 无读取权限的目录不递归子目录；条目本身已保留给 Rust 标记 skipped。
        if (!readableDenied && !seenDirs.has(id)) {
          seenDirs.add(id)
          queue.push({ id, relPath, depth: dir.depth + 1 })
        }
      }
    }
    options.onProgress?.(items.length)
  }
  return items
}

/* ============ Rust 命令封装（§6.3.3） ============ */

export function listSyncTasks(accountId: string): Promise<SyncTask[]> {
  return invoke<SyncTask[]>('disk_sync_list_tasks', { accountId })
}

export const SYNC_MODE_DOWNLOAD_ONLY: SyncTaskMode = 'download_only'
export const SYNC_MODE_BIDIRECTIONAL: SyncTaskMode = 'bidirectional'

export function normalizeSyncMode(mode?: string | null): 'download_only' | 'bidirectional' {
  return String(mode || '').trim() === 'bidirectional'
    ? 'bidirectional'
    : 'download_only'
}

export function normalizeSyncConflictPolicy(
  policy?: string | null,
): 'backup_and_overwrite' | 'skip' | 'local_overwrite_cloud' {
  const value = String(policy || '').trim()
  if (value === 'skip' || value === 'local_overwrite_cloud') return value
  return 'backup_and_overwrite'
}

export interface AddSyncTaskInput {
  accountId: string
  driveKind: string
  dirId: string
  dirName: string
  serverLabel: string
  baseDir?: string | null
  /** download_only（默认）| bidirectional；调用 Rust 时始终显式传值 */
  mode?: string
  ignorePatterns?: string
  maxFileSizeMb?: number | null
}

export function addSyncTask(input: AddSyncTaskInput): Promise<SyncTask> {
  const mode = normalizeSyncMode(input.mode)
  return invoke<SyncTask>('disk_sync_add_task', {
    accountId: input.accountId,
    driveKind: input.driveKind,
    dirId: input.dirId,
    dirName: input.dirName,
    serverLabel: input.serverLabel,
    baseDir: input.baseDir ?? null,
    mode,
    ignorePatterns: input.ignorePatterns ?? null,
    maxFileSizeMb: input.maxFileSizeMb ?? null,
  })
}

export interface SyncTaskPatch {
  paused?: boolean
  conflictPolicy?: SyncConflictPolicy | string
  mode?: SyncTaskMode
  localName?: string
  ignorePatterns?: string
  maxFileSizeMb?: number | null
}

export function updateSyncTask(
  taskId: string,
  accountId: string,
  patch: SyncTaskPatch,
): Promise<SyncTask> {
  return invoke<SyncTask>('disk_sync_update_task', { taskId, accountId, patch })
}

export function removeSyncTask(
  taskId: string,
  accountId: string,
  deleteLocal: boolean,
): Promise<void> {
  return invoke('disk_sync_remove_task', { taskId, accountId, deleteLocal })
}

export function openSyncFolder(taskId: string, accountId: string): Promise<void> {
  return invoke('disk_sync_open_folder', { taskId, accountId })
}

export function revealSyncFile(
  taskId: string,
  accountId: string,
  relPath: string,
): Promise<void> {
  return invoke('disk_sync_reveal_file', { taskId, accountId, relPath })
}

export async function prepareSyncPlan(
  taskId: string,
  accountId: string,
  remoteItems: SyncRemoteItem[],
): Promise<SyncPlan> {
  const countAction = (actions: SyncAction[], kinds: string[]): number =>
    actions.filter((action) => {
      const kind = String(action?.kind ?? '')
      return kinds.includes(kind)
    }).length
  const plan = await invoke<Partial<SyncPlan> | SyncAction[] | null>(
    'disk_sync_prepare_plan',
    { taskId, accountId, remoteItems },
  )
  if (Array.isArray(plan)) {
    return {
      taskId,
      actions: plan,
      conflicts: [],
      downloadCount: countAction(plan, ['download_file']),
      uploadCount: countAction(plan, ['upload_new_file', 'upload_replace_file']),
      remoteDeleteCount: countAction(plan, ['delete_remote', 'delete_remote_dir']),
      unchangedCount: 0,
      filteredCount: 0,
      filtered: [],
    }
  }
  const actions = Array.isArray(plan?.actions) ? plan.actions : []
  const filtered = Array.isArray(plan?.filtered) ? plan.filtered : []
  return {
    taskId: typeof plan?.taskId === 'string' ? plan.taskId : taskId,
    actions,
    conflicts: Array.isArray(plan?.conflicts) ? plan.conflicts : [],
    downloadCount:
      typeof plan?.downloadCount === 'number'
        ? plan.downloadCount
        : countAction(actions, ['download_file']),
    uploadCount:
      typeof plan?.uploadCount === 'number'
        ? plan.uploadCount
        : countAction(actions, ['upload_new_file', 'upload_replace_file']),
    remoteDeleteCount:
      typeof plan?.remoteDeleteCount === 'number'
        ? plan.remoteDeleteCount
        : countAction(actions, ['delete_remote', 'delete_remote_dir']),
    unchangedCount:
      typeof plan?.unchangedCount === 'number' ? plan.unchangedCount : 0,
    filteredCount:
      typeof plan?.filteredCount === 'number'
        ? plan.filteredCount
        : filtered.length,
    filtered,
  }
}

export async function applySyncStructural(
  taskId: string,
  accountId: string,
  actions: SyncAction[],
): Promise<SyncActionError[]> {
  const result = await invoke<SyncActionError[]>('disk_sync_apply_structural', {
    taskId,
    accountId,
    actions,
  })
  return Array.isArray(result) ? result : []
}

export async function reconcileSyncEntries(
  taskId: string,
  accountId: string,
  remoteItems: SyncRemoteItem[],
): Promise<SyncReconcileResult> {
  const result = await invoke<Partial<SyncReconcileResult> | null>(
    'disk_sync_reconcile_entries',
    { taskId, accountId, remoteItems },
  )
  return {
    taskId: typeof result?.taskId === 'string' ? result.taskId : taskId,
    entryCount:
      typeof result?.entryCount === 'number' && Number.isFinite(result.entryCount)
        ? result.entryCount
        : 0,
    removedCount:
      typeof result?.removedCount === 'number' && Number.isFinite(result.removedCount)
        ? result.removedCount
        : 0,
  }
}

export function scanSyncLocal(
  taskId: string,
  accountId: string,
): Promise<SyncLocalScanReport> {
  return invoke<SyncLocalScanReport>('disk_sync_scan_local', { taskId, accountId })
}

export function setSyncStatus(
  taskId: string,
  accountId: string,
  status: SyncTaskStatus,
  lastError: string | null = null,
): Promise<void> {
  return invoke('disk_sync_set_status', { taskId, accountId, status, lastError })
}

export function markSyncAbandoned(taskId: string, accountId: string): Promise<void> {
  return invoke('disk_sync_mark_abandoned', { taskId, accountId })
}

/* ============ 计划动作读取（兼容 camelCase / snake_case） ============ */

export function actionKind(action: SyncAction): string {
  return String(action?.kind ?? '')
}

export function actionRelPath(action: SyncAction): string {
  return String(action.relPath ?? action.rel_path ?? '')
}

export function actionRemoteId(action: SyncAction): string {
  return String(action.remoteId ?? action.remote_id ?? '')
}

export function actionSize(action: SyncAction): number | null {
  const value = action.size
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null
}

export function actionUpdatedAt(action: SyncAction): number | null {
  const value = action.updatedAt ?? action.updated_at
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function actionLocalMtime(action: SyncAction): number | null {
  const value = action.localMtime ?? action.local_mtime
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function actionErrorName(item: SyncActionError): string {
  return String(
    item?.relPath ??
      item?.rel_path ??
      item?.remoteId ??
      item?.remote_id ??
      '目录结构同步',
  )
}

export function actionErrorText(item: SyncActionError): string {
  if (item && typeof item === 'object') {
    const value = item.error ?? item.message
    if (typeof value === 'string' && value.trim()) return value
  }
  return errorMessage(item) || '结构同步失败'
}

/* ============ 文件下载执行器 ============ */

export interface SyncDownloadTarget {
  remoteId: string
  relPath: string
  size?: number | null
  updatedAt?: number | null
}

export interface DownloadSyncFileOptions {
  accountId: string
  taskId: string
  target: SyncDownloadTarget
  signal: AbortSignal
  onProgress?: (written: number, total?: number) => void
  /**
   * 本次下载限速（KB/s，0 表示不限）；缺省读取 localStorage
   * `yx.transfer.downloadRateKbps`（与传输设置 `transferSettings.ts` 一致：1 KB/s = 1024 B/s）。
   * 用于测试/调用方显式覆盖。
   */
  rateLimitKbps?: number
}

async function resolveUrlWithRefresh(
  resolve: () => Promise<string> | string,
  signal: AbortSignal,
  accountId: string,
): Promise<string> {
  try {
    return await resolve()
  } catch (error) {
    const message = errorMessage(error)
    if (!AUTH_ERROR_PATTERN.test(message)) throw error
    ensureAccount(accountId, signal)
    const fresh = await authService.refreshToken()
    ensureAccount(accountId, signal)
    if (!fresh) throw new Error('认证已过期，请重新登录')
    return await resolve()
  }
}

/**
 * 取下载地址后发起请求；401 时刷新 token 并重新取地址（stream 地址里带旧 token）。
 * 刷新前后都核对发起账号，避免旧账号请求借用新账号凭据。
 */
async function requestWithAuth(
  resolveUrl: () => Promise<string> | string,
  signal: AbortSignal,
  accountId: string,
): Promise<Response> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    ensureAccount(accountId, signal)
    const url = await resolveUrlWithRefresh(resolveUrl, signal, accountId)
    ensureAccount(accountId, signal)
    let response: Response
    try {
      // 不要带 Accept-Encoding：plugin-http 会按 fetch 规范丢掉该头，带了只会刷警告。
      response = await fetch(url, { signal })
    } catch (error) {
      if (signal.aborted) throw new Error('同步已取消')
      if (authService.getCurrentUserId() !== accountId) {
        throw new Error('账号已切换，同步已取消')
      }
      throw error
    }
    if (signal.aborted || authService.getCurrentUserId() !== accountId) {
      await response.body?.cancel().catch(() => {})
      ensureAccount(accountId, signal)
    }
    if (response.status !== 401 || attempt === 2) return response
    await response.body?.cancel().catch(() => {})
    const fresh = await authService.refreshToken()
    ensureAccount(accountId, signal)
    if (!fresh) throw new Error('认证已过期，请重新登录')
  }
  throw new Error('下载失败')
}

/** 失败响应转成可读原因（带上服务端返回的短正文，便于区分 403/404/签名过期） */
async function responseError(response: Response): Promise<string> {
  let detail = ''
  try {
    detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 120)
  } catch {
    /* 正文不可读时只报状态码 */
  }
  const clean = detail ? sanitizeSyncError(detail, '') : ''
  return clean ? `HTTP ${response.status}：${clean}` : `HTTP ${response.status}`
}

/**
 * 按候选地址依次尝试：先用旧 openapi 的 stream（与单文件下载一致），
 * 失败再退回 pan 签名地址（部分网络只能访问其中之一）。
 */
async function requestFirstOk(
  candidates: Array<() => Promise<string> | string>,
  signal: AbortSignal,
  accountId: string,
): Promise<Response> {
  let lastError: unknown = null
  for (const resolve of candidates) {
    try {
      const response = await requestWithAuth(resolve, signal, accountId)
      if (response.ok) return response
      lastError = new Error(await responseError(response))
    } catch (error) {
      if (signal.aborted) throw new Error('同步已取消')
      if (authService.getCurrentUserId() !== accountId) {
        throw new Error('账号已切换，同步已取消')
      }
      if (errorMessage(error).includes('认证已过期')) throw error
      lastError = error
    }
  }
  throw new Error(sanitizeSyncError(lastError, '下载失败'))
}

function downloadCandidates(remoteId: string): Array<() => Promise<string> | string> {
  return [
    () => diskClient.getDownloadUrl(remoteId),
    () => downloadUrl(remoteId),
  ]
}

/**
 * 下载单个同步文件：`disk_sync_file_begin` → 流式分片（原始字节 IPC）→ commit。
 * 失败/取消调用 `disk_sync_file_cancel` 清理临时文件，错误信息脱敏后抛出。
 */
export async function downloadSyncFile(
  options: DownloadSyncFileOptions,
): Promise<{ written: number }> {
  const { accountId, taskId, target, signal, onProgress } = options
  ensureAccount(accountId, signal)
  const rateOverride =
    options.rateLimitKbps !== undefined
      ? Number.isFinite(options.rateLimitKbps) && options.rateLimitKbps > 0
        ? options.rateLimitKbps
        : 0
      : null
  const remoteId = String(target.remoteId || '')
  const relPath = String(target.relPath || '')
  if (!remoteId || !relPath) throw new Error('同步动作缺少文件标识')
  const expectedSize =
    typeof target.size === 'number' && Number.isFinite(target.size) && target.size >= 0
      ? target.size
      : null
  const updatedAt =
    typeof target.updatedAt === 'number' && Number.isFinite(target.updatedAt)
      ? target.updatedAt
      : null

  let response: Response | undefined
  let transferId = ''
  try {
    response = await requestFirstOk(downloadCandidates(remoteId), signal, accountId)
    ensureAccount(accountId, signal)
    // 有 Content-Encoding 时 Content-Length 是传输压缩后的长度，不能拿来当进度总量；
    // 此时退回云端元数据 expectedSize（0 字节也按 0 处理）。
    // commit 仍严格校验写入字节数与 expectedSize：服务端若重编码导致大小不符会明确报错，
    // 不会静默写坏文件；0 字节文件在无分片时也能正常 commit。
    const length = response.headers.get('content-length')
    const headerTotal =
      length !== null &&
      !response.headers.get('content-encoding') &&
      Number.isFinite(Number(length)) &&
      Number(length) >= 0
        ? Number(length)
        : undefined
    const total = headerTotal ?? expectedSize ?? undefined

    transferId = await invoke<string>('disk_sync_file_begin', {
      taskId,
      accountId,
      remoteId,
      relPath,
      expectedSize,
      updatedAt,
    })
    if (!transferId) throw new Error('无法创建同步临时文件')
    ensureAccount(accountId, signal)

    let written = 0
    const throttleStart = Date.now()
    let throttleBytes = 0
    onProgress?.(0, total)
    await readResponse(response, signal, async (bytes) => {
      ensureAccount(accountId, signal)
      // 原始字节通道：字节数组作为 invoke 第二参数，不能塞进普通对象。
      const next = await invoke<number>('disk_sync_file_chunk', bytes, {
        headers: {
          'x-sync-id': transferId,
          'x-sync-offset': String(written),
        },
      })
      ensureAccount(accountId, signal)
      written =
        typeof next === 'number' && Number.isFinite(next)
          ? next
          : written + bytes.byteLength
      const rateKbps = rateOverride !== null ? rateOverride : getDownloadRateKbps()
      if (rateKbps > 0) {
        // 与 transferSettings 一致：单位 KB/s，1 KB/s = 1024 B/s；按累计字节补足应耗时。
        throttleBytes += bytes.byteLength
        const expectedMs = (throttleBytes * 1000) / (rateKbps * 1024)
        const waitMs = expectedMs - (Date.now() - throttleStart)
        if (waitMs > 0) await throttleWait(waitMs, accountId, signal)
      }
      onProgress?.(written, total)
    })

    ensureAccount(accountId, signal)
    await invoke('disk_sync_file_commit', { transferId, expectedSize })
    ensureAccount(accountId, signal)
    return { written }
  } catch (error) {
    if (transferId) {
      await invoke('disk_sync_file_cancel', { transferId }).catch(() => {})
    }
    if (signal.aborted) throw new Error('同步已取消')
    if (!accountId || authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，同步已取消')
    }
    throw new Error(sanitizeSyncError(error, '下载失败'))
  } finally {
    if (response?.body && !response.body.locked) {
      await response.body.cancel().catch(() => {})
    }
  }
}
