/**
 * 云盘 / 团队文档上传。
 *
 * 官方客户端把文件先传到对象存储，再调用文档服务把存储文件挂到目标目录：
 *   1. POST {storeUri}/store/putFile?module=message&security=0   （multipart）
 *   2. POST {storeUri}/v2/{fileId}/share/document               （form: id + dirId）
 *
 * 不直接使用 pan 的 /v1/sign/upload，因为它返回的 S3 域名（zs3.yuexiu.com）
 * 在当前网络不可解析；store 链路与聊天附件相同，已验证可用。
 *
 * 上传全程使用 Rust 流式链路（store_upload_begin/chunk/commit/cancel 或
 * store_upload_path），File 分片通过 invoke(cmd, Uint8Array, { headers }) 原始字节通道
 * 写入临时文件，不能改成普通对象参数（否则会退化成 JSON 数字数组）。
 *
 * 重名冲突：上传前先调 pan `POST /v1/files/upload/valid`（430031 视为同名），失败时回退
 * listDir 比较同名条目，再按 duplicatePolicy（询问/覆盖/跳过/自动重命名）处理。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { Channel, invoke } from '@tauri-apps/api/core'
import { authService } from './auth'
import { getServerPaths } from './config'
import { pickUploadedId, storeUploadCandidates } from './im/media'
import { createFolder, deleteFiles, listDir, renameItem, type PanDiskItem } from './disk-pan'
import { getUploadRateBytesPerSec } from './transferSettings'

export interface LocalUploadEntry {
  /** 本机绝对路径，仅交给 Rust 流式读取，不经过 JS 文件内容通道 */
  path: string
  name: string
  /** 包含所选根目录名的相对路径，用于逐级创建云盘目录 */
  relativePath: string
  size: number
}

/** 暂停闸门：上传分片循环在写下一片 / commit 前等待恢复，恢复后从当前 offset 继续。 */
export interface UploadPauseGate {
  /** 暂停时等待恢复；signal 取消时以取消错误拒绝。未暂停时立即 resolve。 */
  wait(signal?: AbortSignal): Promise<void>
}

export type UploadDuplicatePolicy = 'ask' | 'overwrite' | 'skip' | 'rename'
export type UploadConflictDecision = 'overwrite' | 'skip' | 'rename'

export interface UploadConflictContext {
  /** 本次上传文件名 */
  name: string
  /** 目标目录 id */
  dirId: string
  /** 云端已存在的同名条目名称 */
  existingName: string
  existingId?: string
  existingType?: 'D' | 'F'
  size?: number
}

/** 用户选择跳过同名文件时抛出的特定错误，store 捕获后标记为 skipped 而非失败。 */
export class UploadSkippedError extends Error {
  readonly skipped = true
  constructor(message = '已跳过同名文件') {
    super(message)
    this.name = 'UploadSkippedError'
  }
}

export function isUploadSkippedError(error: unknown): error is UploadSkippedError {
  if (!error || typeof error !== 'object') return false
  return (
    error instanceof UploadSkippedError ||
    (error as { name?: unknown }).name === 'UploadSkippedError' ||
    (error as { skipped?: unknown }).skipped === true
  )
}

export interface UploadTransferOptions {
  /** 取消/中止信号：用户取消或账号切换时中止当前分片、网络上传并清理 spool */
  signal?: AbortSignal
  /** 发起上传时的账号 id；默认取当前登录账号，上传全程核对，避免切换账号后继续写入 */
  accountId?: string
  /**
   * 暂停闸门：File 分片链路在写下一片前、commit 前等待。
   * 本地路径直传由 Rust 在流式 body 内实际暂停/继续，不需要该闸门。
   */
  pauseGate?: UploadPauseGate
  /** 重名处理策略，默认 ask（调用 onConflict，无回调时兜底自动重命名） */
  duplicatePolicy?: UploadDuplicatePolicy
  /** ask 策略下等待用户选择 */
  onConflict?: (ctx: UploadConflictContext) => Promise<UploadConflictDecision>
  /**
   * 本次任务在 Rust 侧的稳定控制 id：File 链路复用为 spool id；
   * 路径链路首个网络尝试使用，之后重试会分配新 id 并通过 onUploadId 通知。
   */
  uploadId?: string
  /** Rust 流式上传 id 分配/变化时回调，供 store 调用 pause/resume/set_rate_limit */
  onUploadId?: (id: string) => void
  /** 当前是否处于暂停态：流开始前先给 Rust 预置暂停，避免起步抢跑 */
  isPaused?: () => boolean
}

/** 单次写入临时文件的分片大小：决定内存峰值，与文件大小无关。 */
const SPOOL_CHUNK = 8 * 1024 * 1024
/** 写临时文件占进度条的比重，其余留给真正的网络上传。 */
const SPOOL_WEIGHT = 5
/** pan 重名校验业务码：目标路径存在同名项目 */
const CONFLICT_CODE = 430031

/** 在 Rust 后台线程递归扫描目录，不读取文件正文。 */
export function scanLocalUploadPaths(paths: string[]): Promise<LocalUploadEntry[]> {
  return invoke('store_upload_scan', { paths })
}

function storeBase(): string {
  const base = String(getServerPaths().storeUri || '').replace(/\/+$/, '')
  if (!base) throw new Error('缺少 storeUri（配置中心未下发存储地址）')
  return base
}

function panBase(): string {
  const base = String(getServerPaths().panServerUri || '').replace(/\/+$/, '')
  if (!base) throw new Error('缺少 panServerUri')
  return base
}

function ensureUploadActive(accountId: string, signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('上传已取消')
  if (authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，上传已取消')
  }
}

function newUploadId(): string {
  return `u${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 让不可中止的 Promise（如 Tauri invoke）在信号触发时立即返回失败。
 * 被放弃的 Promise 仍挂上 catch，避免中止后产生未处理的 rejection。
 */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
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

async function fetchActive(
  url: string,
  init: RequestInit,
  accountId: string,
  signal?: AbortSignal,
): Promise<Response> {
  ensureUploadActive(accountId, signal)
  let response: Response
  try {
    response = await fetch(url, { ...init, signal })
  } catch (error) {
    if (signal?.aborted) throw new Error('上传已取消')
    if (authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，上传已取消')
    }
    throw error instanceof Error ? error : new Error(String(error))
  }
  ensureUploadActive(accountId, signal)
  return response
}

/** 把已上传到对象存储的文件挂到文档目录 */
export async function shareStoreFileToDocument(
  storeFileId: string,
  dirId: string,
  options: UploadTransferOptions = {},
): Promise<void> {
  if (!storeFileId || !dirId) throw new Error('缺少文件 id 或目标目录')
  const accountId = options.accountId ?? authService.getCurrentUserId()
  ensureUploadActive(accountId, options.signal)
  const url =
    storeBase() +
    '/v2/' +
    encodeURIComponent(storeFileId) +
    '/share/document'
  const resp = await fetchActive(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + authService.getAccessToken(),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ id: storeFileId, dirId }).toString(),
    },
    accountId,
    options.signal,
  )
  const text = await resp.text()
  ensureUploadActive(accountId, options.signal)
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应 */
  }
  if (!resp.ok || !json || json.code !== 200) {
    throw new Error(
      (json && (json.message || json.msg)) ||
        `保存到云盘失败: HTTP ${resp.status} ${text.slice(0, 120)}`,
    )
  }
}

/* ============ 重名冲突检测与策略 ============ */

export interface UploadConflictResult {
  conflict: boolean
  existing?: PanDiskItem
  existingName: string
  /** valid = 命中服务端重名校验；list = 回退目录列表比对 */
  via: 'valid' | 'list'
}

export interface CheckUploadConflictOptions {
  accountId?: string
  signal?: AbortSignal
}

/** 调用 `POST {panServerUri}/v1/files/upload/valid`；返回 null 表示接口不可用需回退目录列表。 */
async function fetchUploadValid(
  dirId: string,
  name: string,
  size: number,
  accountId: string,
  signal?: AbortSignal,
): Promise<boolean | null> {
  let base = ''
  try {
    base = panBase()
  } catch {
    return null
  }
  const doFetch = (token: string) => {
    const q = new URLSearchParams({ access_token: token })
    return fetch(`${base}/v1/files/upload/valid?${q.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({ dirId, name, size }),
      signal,
    })
  }
  try {
    ensureUploadActive(accountId, signal)
    let resp = await doFetch(authService.getAccessToken())
    if (resp.status === 401) {
      await resp.body?.cancel().catch(() => {})
      ensureUploadActive(accountId, signal)
      const fresh = await authService.refreshToken()
      ensureUploadActive(accountId, signal)
      if (!fresh) return null
      resp = await doFetch(fresh)
    }
    const text = await resp.text()
    ensureUploadActive(accountId, signal)
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      /* 非 JSON 响应走目录回退 */
    }
    if (!json || typeof json !== 'object') return null
    const code = Number(json.code)
    if (code === CONFLICT_CODE) return true
    if (!resp.ok) return null
    if (code === 200 || code === 0) {
      const data = json.data
      if (data === true || data?.exists === true || data?.conflict === true) return true
      return false
    }
    return null
  } catch (error) {
    if (signal?.aborted) throw new Error('上传已取消')
    if (authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，上传已取消')
    }
    // 网络/接口失败时回退目录列表比对
    return null
  }
}

/**
 * 检查目标目录下是否已存在同名条目。
 * 优先使用服务端校验接口（430031 同名冲突），其他非 200/网络失败时回退 listDir 比对。
 */
export async function checkUploadConflict(
  dirId: string,
  name: string,
  size: number,
  options: CheckUploadConflictOptions = {},
): Promise<UploadConflictResult> {
  const accountId = options.accountId ?? authService.getCurrentUserId()
  ensureUploadActive(accountId, options.signal)
  if (!String(getServerPaths().panServerUri || '').trim()) {
    return { conflict: false, existingName: name, via: 'list' }
  }
  const valid = await fetchUploadValid(dirId, name, size, accountId, options.signal)
  if (valid === false) {
    return { conflict: false, existingName: name, via: 'valid' }
  }
  if (valid === true) {
    let existing: PanDiskItem | undefined
    try {
      const items = await listDir(dirId)
      ensureUploadActive(accountId, options.signal)
      existing = items.find((item) => item.name === name)
    } catch (error) {
      ensureUploadActive(accountId, options.signal)
      /* 保留冲突结论，仅缺少旧条目元数据 */
    }
    return {
      conflict: true,
      existing,
      existingName: existing?.name || name,
      via: 'valid',
    }
  }
  const items = await listDir(dirId)
  ensureUploadActive(accountId, options.signal)
  const existing = items.find((item) => item.name === name)
  return existing
    ? { conflict: true, existing, existingName: existing.name, via: 'list' }
    : { conflict: false, existingName: name, via: 'list' }
}

function splitExtension(name: string): [string, string] {
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1) return [name, '']
  return [name.slice(0, index), name.slice(index)]
}

/** 在已有名称集合里生成不重名名称：`name (1).ext` / 目录 `name (1)`。 */
export function buildUniqueUploadName(
  originalName: string,
  existingNames: Set<string>,
  forDirectory = false,
): string {
  if (!existingNames.has(originalName)) return originalName
  const [base, ext] = forDirectory ? [originalName, ''] : splitExtension(originalName)
  for (let i = 1; i < 10000; i += 1) {
    const candidate = `${base} (${i})${ext}`
    if (!existingNames.has(candidate)) return candidate
  }
  return `${base} (${Date.now()})${ext}`
}

function buildTempUploadName(originalName: string, existingNames: Set<string>): string {
  const [base, ext] = splitExtension(originalName)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const stamp = `${Date.now().toString(36)}${attempt ? `-${attempt}` : ''}${Math.random()
      .toString(36)
      .slice(2, 6)}`
    const candidate = `${base}.yx-upload-${stamp}${ext}`
    if (!existingNames.has(candidate)) return candidate
  }
  throw new Error('无法生成临时文件名')
}

function normalizeDecision(value: unknown): UploadConflictDecision {
  return value === 'overwrite' || value === 'skip' || value === 'rename' ? value : 'rename'
}

async function resolveConflictDecision(
  info: UploadConflictContext,
  options: UploadTransferOptions,
): Promise<UploadConflictDecision> {
  const policy = options.duplicatePolicy || 'ask'
  if (policy === 'overwrite' || policy === 'skip' || policy === 'rename') return policy
  if (options.onConflict) return normalizeDecision(await options.onConflict(info))
  // 直接调用且没有交互回调时自动重命名，避免静默覆盖或跳过。
  return 'rename'
}

async function pickUniqueUploadName(
  dirId: string,
  originalName: string,
  size: number,
  isDirectory: boolean,
  accountId: string,
  options: UploadTransferOptions,
  knownExistingName?: string,
): Promise<string> {
  let names: Set<string> | null = null
  try {
    const items = await listDir(dirId)
    ensureUploadActive(accountId, options.signal)
    names = new Set(items.map((item) => item.name).filter(Boolean))
  } catch {
    ensureUploadActive(accountId, options.signal)
    names = null
  }
  if (names) {
    if (knownExistingName) names.add(knownExistingName)
    return buildUniqueUploadName(originalName, names, isDirectory)
  }
  // listDir 不可用时退回 valid 接口逐个探测。
  const [base, ext] = isDirectory ? [originalName, ''] : splitExtension(originalName)
  for (let i = 1; i <= 99; i += 1) {
    const candidate = `${base} (${i})${ext}`
    const check = await checkUploadConflict(dirId, candidate, size, {
      accountId,
      signal: options.signal,
    })
    if (!check.conflict) return candidate
  }
  return buildUniqueUploadName(originalName, new Set([originalName]), isDirectory)
}

interface PreparedUploadTarget {
  uploadName: string
  overwrite?: { oldItemId: string; originalName: string }
}

/** 上传前检测同名并执行策略；skip 抛 UploadSkippedError，overwrite 返回临时名与待替换旧条目。 */
async function prepareUploadTarget(
  dirId: string,
  originalName: string,
  size: number,
  accountId: string,
  options: UploadTransferOptions,
): Promise<PreparedUploadTarget> {
  const conflict = await checkUploadConflict(dirId, originalName, size, {
    accountId,
    signal: options.signal,
  })
  if (!conflict.conflict) return { uploadName: originalName }
  const info: UploadConflictContext = {
    name: originalName,
    dirId,
    existingName: conflict.existingName || conflict.existing?.name || originalName,
    existingId: conflict.existing?.id || undefined,
    existingType: conflict.existing?.type,
    size,
  }
  const decision = await resolveConflictDecision(info, options)
  ensureUploadActive(accountId, options.signal)
  if (decision === 'skip') throw new UploadSkippedError('已跳过同名文件')
  if (decision === 'rename') {
    const uploadName = await pickUniqueUploadName(
      dirId,
      originalName,
      size,
      false,
      accountId,
      options,
      info.existingName,
    )
    return { uploadName }
  }
  // overwrite：安全替换旧文件，先以临时名上传，再删除旧文件并重命名回原名。
  let existing = conflict.existing
  let items: PanDiskItem[] | null = null
  if (!existing) {
    items = await listDir(dirId)
    ensureUploadActive(accountId, options.signal)
    existing = items.find((item) => item.name === originalName)
  }
  if (!existing) return { uploadName: originalName }
  if (existing.type === 'D') {
    throw new Error(`目标路径中存在同名文件夹「${originalName}」，无法覆盖为文件`)
  }
  if (!existing.id) throw new Error('同名文件缺少标识，无法覆盖')
  if (!items) {
    try {
      items = await listDir(dirId)
      ensureUploadActive(accountId, options.signal)
    } catch {
      ensureUploadActive(accountId, options.signal)
      items = null
    }
  }
  const names = new Set<string>((items || []).map((item) => item.name))
  names.add(originalName)
  const tempName = buildTempUploadName(originalName, names)
  return {
    uploadName: tempName,
    overwrite: { oldItemId: existing.id, originalName },
  }
}

/**
 * 带冲突策略的目录解析器：按相对路径逐级创建目录，同批任务共享缓存。
 * - 同名目录 + skip：抛出 UploadSkippedError；
 * - 同名目录 + rename：创建不重名目录（如「目录 (1)」）；
 * - 同名目录 + overwrite：合并到已有目录，不递归删除目录；
 * - ask：通过 options.onConflict 询问，无回调时默认 rename。
 */
export function createUploadDirectoryResolver(rootId: string) {
  const pending = new Map<string, Promise<string>>([['', Promise.resolve(rootId)]])

  async function createChild(
    parentId: string,
    name: string,
    options: UploadTransferOptions,
    accountId: string,
  ): Promise<string> {
    ensureUploadActive(accountId, options.signal)
    const items = await listDir(parentId)
    ensureUploadActive(accountId, options.signal)
    const existing = items.find((item) => item.type === 'D' && item.name === name)
    let targetName = name
    if (existing) {
      const decision = await resolveConflictDecision(
        {
          name,
          dirId: parentId,
          existingName: existing.name,
          existingId: existing.id,
          existingType: 'D',
        },
        options,
      )
      ensureUploadActive(accountId, options.signal)
      if (decision === 'skip') throw new UploadSkippedError('已跳过同名文件夹')
      if (decision === 'overwrite') return existing.id
      const existingNames = new Set(items.map((item) => item.name))
      targetName = buildUniqueUploadName(name, existingNames, true)
    }
    let createError: unknown = null
    try {
      const created = await createFolder(parentId, targetName)
      ensureUploadActive(accountId, options.signal)
      const id = typeof created === 'string' ? created : created?.id
      if (id) return String(id)
    } catch (error) {
      ensureUploadActive(accountId, options.signal)
      // 另一窗口/并发批次可能已抢先创建；重查后复用同名目录。
      createError = error
    }
    const afterCreate = await listDir(parentId)
    ensureUploadActive(accountId, options.signal)
    const found = afterCreate.find((item) => item.type === 'D' && item.name === targetName)
    if (found) return found.id
    if (createError) throw createError
    throw new Error(`创建目录「${targetName}」后未找到该目录`)
  }

  function ensureDir(
    relativeDir: string,
    options: UploadTransferOptions,
    accountId: string,
  ): Promise<string> {
    const cached = pending.get(relativeDir)
    if (cached) return cached
    const separator = relativeDir.lastIndexOf('/')
    const parentPath = separator < 0 ? '' : relativeDir.slice(0, separator)
    const name = separator < 0 ? relativeDir : relativeDir.slice(separator + 1)
    const promise = ensureDir(parentPath, options, accountId)
      .then((parentId) => createChild(parentId, name, options, accountId))
      .catch((error) => {
        // 失败（含跳过/取消）不永久缓存，便于重试时重新判断。
        if (pending.get(relativeDir) === promise) pending.delete(relativeDir)
        throw error
      })
    pending.set(relativeDir, promise)
    return promise
  }

  return (relativeFilePath: string, options: UploadTransferOptions = {}): Promise<string> => {
    const accountId = options.accountId ?? authService.getCurrentUserId()
    if (options.signal?.aborted) return Promise.reject(new Error('上传已取消'))
    const parts = relativeFilePath.split('/').filter(Boolean)
    parts.pop()
    return ensureDir(parts.join('/'), options, accountId)
  }
}

/* ============ 存储服务上传 ============ */

interface UploadResponse {
  status: number
  text: string
}

function parseUploadResult(text: string): string {
  let data: any = text
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    /* 保留原文 */
  }
  if (data && typeof data === 'object') {
    const code = data.code ?? data.statusCode
    if (code !== undefined && ![0, 200].includes(Number(code))) {
      throw new Error(data.message || data.msg || data.error_description || `上传失败（code ${code}）`)
    }
  }
  const id = pickUploadedId(data)
  if (!id) throw new Error('上传响应里没有文件 id')
  return id
}

async function applyUploadRateLimit(id: string): Promise<void> {
  const bytesPerSec = getUploadRateBytesPerSec()
  if (bytesPerSec > 0) {
    await invoke('store_upload_set_rate_limit', { id, bytesPerSec }).catch(() => {})
  }
}

async function applyInitialPause(id: string, options: UploadTransferOptions): Promise<void> {
  if (options.isPaused?.()) {
    await invoke('store_upload_pause', { id }).catch(() => {})
  }
}

/** Rust 直接从本地路径流式上传；与 File 分片链路使用相同的地址回退与续期策略。 */
async function uploadPathToStore(
  entry: LocalUploadEntry,
  fileName: string,
  onProgress: ((pct: number) => void) | undefined,
  accountId: string,
  options: UploadTransferOptions,
): Promise<string> {
  if (!entry.size) throw new Error('不能发送空文件')
  const urls = storeUploadCandidates()
  if (!urls.length) throw new Error('缺少 storeUri（配置中心没下发存储地址）')
  const signal = options.signal

  let lastErr: Error | null = null
  let attemptCount = 0
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const id =
        attemptCount === 0 && options.uploadId ? options.uploadId : newUploadId()
      attemptCount += 1
      try {
        ensureUploadActive(accountId, signal)
        options.onUploadId?.(id)
        await applyUploadRateLimit(id)
        await applyInitialPause(id, options)
        ensureUploadActive(accountId, signal)
        const channel = new Channel<{ sent: number; total: number }>()
        channel.onmessage = (progress) => {
          if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
          if (progress.total > 0) onProgress?.(Math.floor((progress.sent / progress.total) * 100))
        }
        const invocation = invoke<UploadResponse>('store_upload_path', {
          id,
          path: entry.path,
          url,
          token: authService.getAccessToken(),
          fileName,
          onProgress: channel,
        })
        const response = await raceWithAbort(invocation, signal)
        ensureUploadActive(accountId, signal)
        if (response.status === 401) {
          if (attempt === 0) {
            const fresh = await raceWithAbort(authService.refreshToken(), signal)
            ensureUploadActive(accountId, signal)
            if (fresh) continue
          }
          lastErr = new Error('登录已过期，请重新登录')
          break
        }
        if (response.status === 0 || response.status === 302) throw new Error('被重定向到登录页')
        if (response.status < 200 || response.status >= 300) throw new Error('HTTP ' + response.status)
        return parseUploadResult(response.text)
      } catch (error: any) {
        if (signal?.aborted) throw new Error('上传已取消')
        if (authService.getCurrentUserId() !== accountId) {
          throw new Error('账号已切换，上传已取消')
        }
        lastErr = error instanceof Error ? error : new Error(String(error))
        break
      } finally {
        // 成功或失败/取消都清理 Rust 侧 spool 或中止进行中的流式上传。
        await invoke('store_upload_cancel', { id }).catch(() => {})
      }
    }
  }
  throw lastErr || new Error('上传失败')
}

/** 暂停时在写下一片 / commit 前等待；恢复后调用方继续当前 offset，已写分片保留在 Rust spool。 */
async function waitWhilePaused(
  pauseGate: UploadPauseGate | undefined,
  signal: AbortSignal | undefined,
  accountId: string,
): Promise<void> {
  if (!pauseGate) return
  await pauseGate.wait(signal)
  ensureUploadActive(accountId, signal)
}

/** 前端按 8MB 分片写 Rust 临时文件，再由 Rust 流式上传；支持取消、暂停与账号核对。 */
async function uploadFileToStore(
  file: File,
  fileName: string,
  onProgress: ((pct: number) => void) | undefined,
  accountId: string,
  options: UploadTransferOptions,
): Promise<string> {
  if (!file || !file.size) throw new Error('不能发送空文件')
  const urls = storeUploadCandidates()
  if (!urls.length) throw new Error('缺少 storeUri（配置中心没下发存储地址）')
  const signal = options.signal
  const pauseGate = options.pauseGate

  const id = options.uploadId || newUploadId()
  const spoolPct = (pct: number) => Math.round((Math.min(100, pct) * SPOOL_WEIGHT) / 100)
  const commitPct = (pct: number) =>
    Math.round(SPOOL_WEIGHT + (Math.min(100, pct) * (100 - SPOOL_WEIGHT)) / 100)

  options.onUploadId?.(id)
  await applyUploadRateLimit(id)
  await applyInitialPause(id, options)
  await invoke('store_upload_begin', { id })
  try {
    ensureUploadActive(accountId, signal)
    for (let offset = 0; offset < file.size; offset += SPOOL_CHUNK) {
      ensureUploadActive(accountId, signal)
      // 暂停时停在当前 offset：不丢已写分片，也不继续读下一片。
      await waitWhilePaused(pauseGate, signal, accountId)
      const end = Math.min(offset + SPOOL_CHUNK, file.size)
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer())
      await waitWhilePaused(pauseGate, signal, accountId)
      ensureUploadActive(accountId, signal)
      // 原始字节通道：不要改成普通对象参数，否则会退化成 JSON 数字数组。
      await invoke('store_upload_chunk', bytes, {
        headers: { 'x-upload-id': id },
      })
      ensureUploadActive(accountId, signal)
      onProgress?.(spoolPct(Math.round((end / file.size) * 100)))
    }

    // 暂停时不能提交 commit；恢复后从已写好的 spool 继续。
    await waitWhilePaused(pauseGate, signal, accountId)
    let lastErr: Error | null = null
    for (const url of urls) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          ensureUploadActive(accountId, signal)
          await applyUploadRateLimit(id)
          await applyInitialPause(id, options)
          const channel = new Channel<{ sent: number; total: number }>()
          channel.onmessage = (p) => {
            if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
            if (p.total > 0) onProgress?.(commitPct(Math.floor((p.sent / p.total) * 100)))
          }
          const invocation = invoke<UploadResponse>('store_upload_commit', {
            id,
            url,
            token: authService.getAccessToken(),
            fileName,
            onProgress: channel,
          })
          const res = await raceWithAbort(invocation, signal)
          ensureUploadActive(accountId, signal)
          if (res.status === 401) {
            if (attempt === 0) {
              const fresh = await raceWithAbort(authService.refreshToken(), signal)
              ensureUploadActive(accountId, signal)
              if (fresh) continue
            }
            lastErr = new Error('登录已过期，请重新登录')
            break
          }
          if (res.status === 0 || res.status === 302) throw new Error('被重定向到登录页')
          if (res.status < 200 || res.status >= 300) throw new Error('HTTP ' + res.status)
          return parseUploadResult(res.text)
        } catch (err: any) {
          if (signal?.aborted) throw new Error('上传已取消')
          if (authService.getCurrentUserId() !== accountId) {
            throw new Error('账号已切换，上传已取消')
          }
          lastErr = err instanceof Error ? err : new Error(String(err))
          break
        }
      }
    }
    throw lastErr || new Error('上传失败')
  } finally {
    // 取消/失败/成功都通知 Rust 清理临时文件；取消时会同时中止进行中的流式上传。
    await invoke('store_upload_cancel', { id }).catch(() => {})
  }
}

/** 挂到目录并完成 overwrite 的安全替换收尾。 */
async function finalizeUploadToDir(
  storeFileId: string,
  dirId: string,
  uploadName: string,
  options: UploadTransferOptions,
  accountId: string,
  overwrite?: { oldItemId: string; originalName: string },
): Promise<void> {
  await shareStoreFileToDocument(storeFileId, dirId, {
    signal: options.signal,
    accountId,
  })
  if (!overwrite) return
  ensureUploadActive(accountId, options.signal)
  const items = await listDir(dirId)
  ensureUploadActive(accountId, options.signal)
  const tempItem = items.find((item) => item.type === 'F' && item.name === uploadName)
  if (!tempItem?.id) {
    throw new Error('上传成功但未找到临时文件，无法完成覆盖')
  }
  try {
    await deleteFiles([overwrite.oldItemId])
    ensureUploadActive(accountId, options.signal)
    await renameItem(tempItem, overwrite.originalName)
    ensureUploadActive(accountId, options.signal)
  } catch (error) {
    // 删除/重命名失败时清理临时文件，避免目录里残留临时名文件。
    await deleteFiles([tempItem.id]).catch(() => {})
    throw error
  }
}

/** 上传目录扫描出的一个本地文件到已解析的云盘目录。 */
export async function uploadLocalFileToDir(
  entry: LocalUploadEntry,
  dirId: string,
  onProgress?: (pct: number) => void,
  options: UploadTransferOptions = {},
): Promise<void> {
  if (!dirId) throw new Error('请先进入一个目录')
  const accountId = options.accountId ?? authService.getCurrentUserId()
  ensureUploadActive(accountId, options.signal)
  const target = await prepareUploadTarget(dirId, entry.name, entry.size, accountId, options)
  ensureUploadActive(accountId, options.signal)
  const storeFileId = await uploadPathToStore(
    entry,
    target.uploadName,
    onProgress,
    accountId,
    options,
  )
  ensureUploadActive(accountId, options.signal)
  await finalizeUploadToDir(
    storeFileId,
    dirId,
    target.uploadName,
    options,
    accountId,
    target.overwrite,
  )
}

/** 上传一个文件到指定文档目录 */
export async function uploadFileToDir(
  file: File,
  dirId: string,
  onProgress?: (pct: number) => void,
  options: UploadTransferOptions = {},
): Promise<void> {
  if (!file) throw new Error('未选择文件')
  if (!dirId) throw new Error('请先进入一个目录')
  const accountId = options.accountId ?? authService.getCurrentUserId()
  ensureUploadActive(accountId, options.signal)
  const target = await prepareUploadTarget(dirId, file.name, file.size, accountId, options)
  ensureUploadActive(accountId, options.signal)
  const storeFileId = await uploadFileToStore(
    file,
    target.uploadName,
    onProgress,
    accountId,
    options,
  )
  ensureUploadActive(accountId, options.signal)
  await finalizeUploadToDir(
    storeFileId,
    dirId,
    target.uploadName,
    options,
    accountId,
    target.overwrite,
  )
}
