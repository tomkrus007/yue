/**
 * 网盘目录下载：递归列出目录树，逐个文件走 plugin-http 流式写盘。
 *
 * pan 只有单文件的 `/v1/sign/download?fileId=`，没有打包下载接口，因此由前端
 * 遍历目录，把整棵树保存到「下载目录/YX/<目录名>/…」。写盘复用聊天附件的
 * 分片下载命令（`attachment_download_*`），通过 `subdir` 参数落到对应子目录。
 *
 * 自己的文件走 `{openapi}/stream/download`（302 到 S3，已有单文件下载同一入口）；
 * 共享给我的目录必须带分享头换签名地址，与单文件下载保持一致。
 */
import { invoke } from '@tauri-apps/api/core'
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { diskClient } from './disk-client'
import { listDir, listSharedDir, sharedDownloadUrl, downloadUrl, type PanDiskItem } from './disk-pan'
import { readResponse } from './im/transfers'
import { getDownloadRateBytesPerSec } from './transferSettings'

export interface DiskDownloadProgress {
  /** 已完成的文件数 */
  done: number
  /** 文件总数（目录遍历完成后才有值） */
  total: number
  /** 当前文件已写字节 */
  received: number
  /** 当前文件名，空串表示两个文件之间 */
  current: string
  /** 已失败的文件数 */
  failed: number
}

export interface DiskDownloadResult {
  /** 落地的相对目录（下载目录下），用于完成后打开 */
  folder: string
  files: number
  failed: Array<{ name: string; error: string }>
}

export interface DiskDownloadOptions {
  /** 浏览共享目录时传入，列目录与取下载地址都要带分享头 */
  shareId?: string
  /** 自定义单文件下载地址解析（团队文档只认 pan 签名接口时使用） */
  resolveUrl?: (fileId: string) => Promise<string> | string
  signal: AbortSignal
  /** 目录遍历中每发现一批文件回调一次 */
  onFound?: (count: number) => void
  onProgress?: (progress: DiskDownloadProgress) => void
}

interface DiskTreeFile {
  id: string
  name: string
  /** 相对目录（含根目录名） */
  subdir: string
}

const LIST_ATTEMPTS = 3

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 可被 AbortSignal 立即打断的 sleep，用于下载限速等待。 */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('下载已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('下载已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 按 `yx.transfer.downloadRateKbps` 对当前文件累计写入字节节流：
 * 每写一块后按「已写字节 / 限速」减去已耗时补 sleep；等待分段进行，随时响应取消与限速变更。
 */
async function throttleDownload(
  written: number,
  startedAt: number,
  signal: AbortSignal,
): Promise<void> {
  while (true) {
    if (signal.aborted) throw new Error('下载已取消')
    const rate = getDownloadRateBytesPerSec()
    if (rate <= 0) return
    const expectedMs = (written * 1000) / rate
    const delay = expectedMs - (Date.now() - startedAt)
    if (delay <= 0) return
    await sleepAbortable(Math.min(delay, 100), signal)
  }
}

function errorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : '下载失败'
  // plugin-http 的网络错误会带完整请求地址（含 access_token），不能原样显示。
  return String(message).replace(/https?:\/\/[^\s)]+/g, '[请求地址]')
}

function ensureAccount(accountId: string, signal: AbortSignal): void {
  if (signal.aborted) throw new Error('下载已取消')
  if (authService.getCurrentUserId() !== accountId) throw new Error('账号已切换，下载已取消')
}

/** 根目录名会成为落地的子目录名，先去掉路径分隔符与非法字符 */
function safeFolderName(name: string): string {
  const leaf = String(name || '').split(/[\\/]/).pop() || ''
  const cleaned = leaf.replace(/[:*?"<>|\u0000-\u001f]/g, '').trim().replace(/^\.+$/, '')
  return cleaned || '云盘下载'
}

/** 服务端偶发对同一目录返回空数组，空目录多查一次再认定为空 */
async function listDirWithRetry(
  dirId: string,
  shareId: string | undefined,
): Promise<PanDiskItem[]> {
  let lastError: unknown = null
  for (let attempt = 1; attempt <= LIST_ATTEMPTS; attempt += 1) {
    try {
      const items = shareId
        ? await listSharedDir(dirId, shareId)
        : await listDir(dirId)
      if (items.length || attempt >= 2) return items
    } catch (error) {
      lastError = error
      if (attempt === LIST_ATTEMPTS) throw error
    }
    await sleep(attempt === 1 ? 250 : 500)
  }
  if (lastError) throw lastError
  return []
}

/** 广度优先遍历目录树，产出「相对目录 + 文件」清单 */
async function collectFiles(
  rootId: string,
  rootName: string,
  shareId: string | undefined,
  signal: AbortSignal,
  accountId: string,
  onFound: (count: number) => void,
): Promise<DiskTreeFile[]> {
  const files: DiskTreeFile[] = []
  const queue: Array<{ id: string; subdir: string }> = [{ id: rootId, subdir: rootName }]
  const seen = new Set<string>()
  while (queue.length) {
    ensureAccount(accountId, signal)
    const dir = queue.shift()!
    if (!dir.id || seen.has(dir.id)) continue
    seen.add(dir.id)
    const items = await listDirWithRetry(dir.id, shareId)
    for (const item of items) {
      if (!item.id) continue
      if (item.type === 'D') {
        if (item.permissions?.readable === false) continue
        queue.push({ id: item.id, subdir: `${dir.subdir}/${item.name}` })
      } else {
        if (item.permissions?.downloadable === false) continue
        files.push({ id: item.id, name: item.name || '文件', subdir: dir.subdir })
      }
    }
    onFound(files.length)
  }
  return files
}

/** 取下载地址后发起请求；401 时刷新 token 并重新取地址（stream 地址里带旧 token） */
async function requestWithAuth(
  resolveUrl: () => Promise<string> | string,
  signal: AbortSignal,
  accountId: string,
): Promise<Response> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const url = await resolveUrl()
    ensureAccount(accountId, signal)
    // 不要带 Accept-Encoding：plugin-http 会按 fetch 规范丢掉该头，带了只会在控制台刷警告。
    const response = await fetch(url, { signal })
    if (response.status !== 401 || attempt === 2) return response
    await response.body?.cancel().catch(() => {})
    if (!(await authService.refreshToken())) throw new Error('认证已过期，请重新登录')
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
  return detail ? `HTTP ${response.status}：${detail}` : `HTTP ${response.status}`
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
      if (signal.aborted || authService.getCurrentUserId() !== accountId) throw error
      if (errorText(error).includes('认证已过期')) throw error
      lastError = error
    }
  }
  throw new Error(errorText(lastError))
}

/** 下载候选地址：共享文件只认签名接口；自己的文件先 openapi，再 pan 签名地址 */
function downloadCandidates(
  file: DiskTreeFile,
  options: DiskDownloadOptions,
): Array<() => Promise<string> | string> {
  if (options.shareId) {
    return [() => sharedDownloadUrl(file.id, options.shareId!)]
  }
  if (options.resolveUrl) return [() => options.resolveUrl!(file.id)]
  return [
    () => diskClient.getDownloadUrl(file.id),
    () => downloadUrl(file.id),
  ]
}

async function downloadFile(
  file: DiskTreeFile,
  options: DiskDownloadOptions,
  accountId: string,
  onBytes: (received: number, total?: number) => void,
): Promise<void> {
  const response = await requestFirstOk(
    downloadCandidates(file, options),
    options.signal,
    accountId,
  )
  const length = response.headers.get('content-length')
  const total =
    length !== null && !response.headers.get('content-encoding') &&
    Number.isFinite(Number(length)) && Number(length) >= 0
      ? Number(length)
      : undefined
  const id = crypto.randomUUID()
  await invoke('attachment_download_begin', {
    id,
    name: file.name,
    total: total ?? null,
    subdir: file.subdir,
  })
  try {
    let written = 0
    const startedAt = Date.now()
    onBytes(0, total)
    await readResponse(response, options.signal, async (bytes) => {
      ensureAccount(accountId, options.signal)
      written = await invoke<number>('attachment_download_chunk', bytes, {
        headers: { 'x-download-id': id, 'x-download-offset': String(written) },
      })
      await throttleDownload(written, startedAt, options.signal)
      ensureAccount(accountId, options.signal)
      onBytes(written, total)
    })
    ensureAccount(accountId, options.signal)
    await invoke('attachment_download_commit', { id })
  } catch (error) {
    await invoke('attachment_download_cancel', { id }).catch(() => {})
    throw error
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => {})
  }
}

/** 下载整个目录：先遍历，再逐个文件保存；单个文件失败不中断整棵树 */
export async function downloadDiskTree(
  root: { id: string; name: string },
  options: DiskDownloadOptions,
): Promise<DiskDownloadResult> {
  const accountId = authService.getCurrentUserId()
  const folder = safeFolderName(root.name)
  const files = await collectFiles(
    root.id,
    folder,
    options.shareId,
    options.signal,
    accountId,
    (count) => options.onFound?.(count),
  )
  const failed: Array<{ name: string; error: string }> = []
  let done = 0
  options.onProgress?.({ done, total: files.length, received: 0, current: '', failed: 0 })
  for (const file of files) {
    ensureAccount(accountId, options.signal)
    try {
      await downloadFile(file, options, accountId, (received) => {
        options.onProgress?.({
          done,
          total: files.length,
          received,
          current: file.name,
          failed: failed.length,
        })
      })
      done += 1
    } catch (error) {
      if (options.signal.aborted || authService.getCurrentUserId() !== accountId) throw error
      failed.push({ name: `${file.subdir}/${file.name}`, error: errorText(error) })
    }
    options.onProgress?.({
      done,
      total: files.length,
      received: 0,
      current: '',
      failed: failed.length,
    })
  }
  return { folder, files: done, failed }
}
