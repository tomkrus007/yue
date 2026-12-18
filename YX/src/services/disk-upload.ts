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
 */
import { fetch } from '@tauri-apps/plugin-http'
import { Channel, invoke } from '@tauri-apps/api/core'
import { authService } from './auth'
import { getServerPaths } from './config'
import { pickUploadedId, storeUploadCandidates } from './im/media'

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

export interface UploadTransferOptions {
  /** 取消/中止信号：用户取消或账号切换时中止当前分片、网络上传并清理 spool */
  signal?: AbortSignal
  /** 发起上传时的账号 id；默认取当前登录账号，上传全程核对，避免切换账号后继续写入 */
  accountId?: string
  /**
   * 暂停闸门：仅 File 分片链路使用（写下一片前、commit 前等待）。
   * 本地路径直传由 Rust 在 reqwest 流式 body 中读取文件，暂不支持暂停，
   * 因此 `uploadLocalFileToDir` 不使用该闸门。
   */
  pauseGate?: UploadPauseGate
}

/** 单次写入临时文件的分片大小：决定内存峰值，与文件大小无关。 */
const SPOOL_CHUNK = 8 * 1024 * 1024
/** 写临时文件占进度条的比重，其余留给真正的网络上传。 */
const SPOOL_WEIGHT = 5

/** 在 Rust 后台线程递归扫描目录，不读取文件正文。 */
export function scanLocalUploadPaths(paths: string[]): Promise<LocalUploadEntry[]> {
  return invoke('store_upload_scan', { paths })
}

function storeBase(): string {
  const base = String(getServerPaths().storeUri || '').replace(/\/+$/, '')
  if (!base) throw new Error('缺少 storeUri（配置中心未下发存储地址）')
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

/** Rust 直接从本地路径流式上传；与 File 分片链路使用相同的地址回退与续期策略。 */
async function uploadPathToStore(
  entry: LocalUploadEntry,
  onProgress: ((pct: number) => void) | undefined,
  accountId: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!entry.size) throw new Error('不能发送空文件')
  const urls = storeUploadCandidates()
  if (!urls.length) throw new Error('缺少 storeUri（配置中心没下发存储地址）')

  let lastErr: Error | null = null
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const id = newUploadId()
      try {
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
          fileName: entry.name,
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
  onProgress: ((pct: number) => void) | undefined,
  accountId: string,
  signal?: AbortSignal,
  pauseGate?: UploadPauseGate,
): Promise<string> {
  if (!file || !file.size) throw new Error('不能发送空文件')
  const urls = storeUploadCandidates()
  if (!urls.length) throw new Error('缺少 storeUri（配置中心没下发存储地址）')

  const id = newUploadId()
  const spoolPct = (pct: number) => Math.round((Math.min(100, pct) * SPOOL_WEIGHT) / 100)
  const commitPct = (pct: number) =>
    Math.round(SPOOL_WEIGHT + (Math.min(100, pct) * (100 - SPOOL_WEIGHT)) / 100)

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
          const channel = new Channel<{ sent: number; total: number }>()
          channel.onmessage = (p) => {
            if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
            if (p.total > 0) onProgress?.(commitPct(Math.floor((p.sent / p.total) * 100)))
          }
          const invocation = invoke<UploadResponse>('store_upload_commit', {
            id,
            url,
            token: authService.getAccessToken(),
            fileName: file.name,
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
  const storeFileId = await uploadPathToStore(entry, onProgress, accountId, options.signal)
  ensureUploadActive(accountId, options.signal)
  await shareStoreFileToDocument(storeFileId, dirId, {
    signal: options.signal,
    accountId,
  })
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
  const storeFileId = await uploadFileToStore(
    file,
    onProgress,
    accountId,
    options.signal,
    options.pauseGate,
  )
  ensureUploadActive(accountId, options.signal)
  await shareStoreFileToDocument(storeFileId, dirId, {
    signal: options.signal,
    accountId,
  })
}
