/**
 * 云盘 / 团队文档上传。
 *
 * 官方客户端把文件先传到对象存储，再调用文档服务把存储文件挂到目标目录：
 *   1. POST {storeUri}/store/putFile?module=message&security=0   （multipart）
 *   2. POST {storeUri}/v2/{fileId}/share/document               （form: id + dirId）
 *
 * 不直接使用 pan 的 /v1/sign/upload，因为它返回的 S3 域名（zs3.yuexiu.com）
 * 在当前网络不可解析；store 链路与聊天附件相同，已验证可用。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { Channel, invoke } from '@tauri-apps/api/core'
import { authService } from './auth'
import { getServerPaths } from './config'
import { pickUploadedId, storeUploadCandidates, uploadToStore } from './im/media'

export interface LocalUploadEntry {
  /** 本机绝对路径，仅交给 Rust 流式读取，不经过 JS 文件内容通道 */
  path: string
  name: string
  /** 包含所选根目录名的相对路径，用于逐级创建云盘目录 */
  relativePath: string
  size: number
}

/** 在 Rust 后台线程递归扫描目录，不读取文件正文。 */
export function scanLocalUploadPaths(paths: string[]): Promise<LocalUploadEntry[]> {
  return invoke('store_upload_scan', { paths })
}

function storeBase(): string {
  const base = String(getServerPaths().storeUri || '').replace(/\/+$/, '')
  if (!base) throw new Error('缺少 storeUri（配置中心未下发存储地址）')
  return base
}

/** 把已上传到对象存储的文件挂到文档目录 */
export async function shareStoreFileToDocument(
  storeFileId: string,
  dirId: string,
): Promise<void> {
  if (!storeFileId || !dirId) throw new Error('缺少文件 id 或目标目录')
  const url =
    storeBase() +
    '/v2/' +
    encodeURIComponent(storeFileId) +
    '/share/document'
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + authService.getAccessToken(),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ id: storeFileId, dirId }).toString(),
  })
  const text = await resp.text()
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
  onProgress?: (pct: number) => void,
): Promise<string> {
  if (!entry.size) throw new Error('不能发送空文件')
  const urls = storeUploadCandidates()
  if (!urls.length) throw new Error('缺少 storeUri（配置中心没下发存储地址）')

  let lastErr: Error | null = null
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const channel = new Channel<{ sent: number; total: number }>()
        channel.onmessage = (progress) => {
          if (progress.total > 0) onProgress?.(Math.floor((progress.sent / progress.total) * 100))
        }
        const response = await invoke<UploadResponse>('store_upload_path', {
          path: entry.path,
          url,
          token: authService.getAccessToken(),
          fileName: entry.name,
          onProgress: channel,
        })
        if (response.status === 401) {
          if (attempt === 0 && (await authService.refreshToken())) continue
          lastErr = new Error('登录已过期，请重新登录')
          break
        }
        if (response.status === 0 || response.status === 302) throw new Error('被重定向到登录页')
        if (response.status < 200 || response.status >= 300) throw new Error('HTTP ' + response.status)
        return parseUploadResult(response.text)
      } catch (error: any) {
        lastErr = error instanceof Error ? error : new Error(String(error))
        break
      }
    }
  }
  throw lastErr || new Error('上传失败')
}

/** 上传目录扫描出的一个本地文件到已解析的云盘目录。 */
export async function uploadLocalFileToDir(
  entry: LocalUploadEntry,
  dirId: string,
  onProgress?: (pct: number) => void,
): Promise<void> {
  if (!dirId) throw new Error('请先进入一个目录')
  const storeFileId = await uploadPathToStore(entry, onProgress)
  await shareStoreFileToDocument(storeFileId, dirId)
}

/** 上传一个文件到指定文档目录 */
export async function uploadFileToDir(
  file: File,
  dirId: string,
  onProgress?: (pct: number) => void,
): Promise<void> {
  if (!file) throw new Error('未选择文件')
  if (!dirId) throw new Error('请先进入一个目录')
  const storeFileId = await uploadToStore(file, onProgress)
  await shareStoreFileToDocument(storeFileId, dirId)
}
