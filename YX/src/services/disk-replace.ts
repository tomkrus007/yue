/**
 * 云盘本地编辑安全替换（D6 回传）。
 *
 * 现有上传链路 `POST {storeUri}/store/putFile` + `POST {storeUri}/v2/{fileId}/share/document`
 * 只能新建文件、无法指定 fileId 覆盖旧文件；而删除文件接口（`POST {panServerUri}/v1/files/delete`）
 * 与重命名接口（`POST {panServerUri}/v1/files/rename`）已知可用。
 *
 * 因此这里采用「上传临时名 → 删除旧文件 → 重命名回原名」策略：
 *   1. 先把本地文件以 `原名.yx-upload-<ts><原扩展名>` 的临时名上传到同一目录，避免先删旧文件
 *      导致上传失败丢文件；上传失败/找不到新文件时尽量清理临时文件；
 *   2. 找到新文件后调用 `deleteFiles([oldFileId])` 删除旧文件（旧文件进入回收站，可恢复），
 *      新旧文件 id 不同，不会在旧文件尚未删除前发生重名冲突；
 *   3. 再调用 `renameItem` 把新文件改回原名。
 *
 * 已知限制：原版覆盖式更新保留文件 id 与历史版本，依赖本机 Go 服务与未公开的
 * `/v2/pan/upload` 覆盖协议；这里回传后云端文件 id 会变化，旧版本以「回收站里的旧文件」形式保留。
 *
 * 全程核对发起账号与 AbortSignal；错误文案统一中文脱敏，不暴露 URL / token。
 */
import { invoke } from '@tauri-apps/api/core'
import { authService } from './auth'
import { deleteFiles, listDir, renameItem, type PanDiskItem } from './disk-pan'
import { uploadLocalFileToDir, type LocalUploadEntry } from './disk-upload'

export interface ReplaceRemoteFileInput {
  /** 目标云端目录 id（不能为空） */
  dirId: string
  /** 旧云端文件 id；为空表示文件已不存在，直接把临时文件重命名回原名 */
  oldFileId?: string
  /** 原文件名（回传后的最终名称） */
  name: string
  /** 本地文件绝对路径 */
  localPath: string
  /** 本地文件大小；缺省时通过 Rust local_file_stat 读取 */
  size?: number
  /** 发起时的账号 id；缺省取当前登录账号，全程核对 */
  accountId?: string
  /** 取消信号；停止监听/账号切换时中止上传与后续请求 */
  signal?: AbortSignal
  /** 上传进度 0–100 */
  onProgress?: (pct: number) => void
}

export interface ReplaceRemoteFileResult {
  /** 新云端文件 id（与旧文件 id 不同） */
  id: string
  /** 回传后的文件名 */
  name: string
  /** 被删除旧文件的 id；删除后进入回收站可恢复 */
  trashedOldId?: string
}

interface LocalFileStat {
  size: number
  mtime: number
}

const FIND_ATTEMPTS = 5
const FIND_DELAY_MS = 400

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 错误脱敏：不暴露 token、Bearer 凭证与完整请求地址 */
export function sanitizeReplaceError(
  error: unknown,
  fallback = '操作失败',
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error == null
          ? ''
          : String(error)
  const text = raw
    .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[请求地址]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  if (!text) return fallback
  if (/[\u4e00-\u9fa5]/.test(text)) return text
  if (/unauthori[sz]ed|invalid[_\s-]?token|token.*(expired|invalid)/i.test(text)) {
    return '登录状态已过期，请重新登录'
  }
  if (/forbidden|permission denied/i.test(text)) {
    return '没有权限执行该操作'
  }
  if (/not\s*found/i.test(text)) {
    return '资源不存在或已被删除'
  }
  if (
    /error sending request|failed to fetch|fetch failed|networkerror|connection refused|connection reset|timed out|timeout|dns error|tls handshake/i.test(
      text,
    )
  ) {
    return '无法连接服务，请检查网络后重试'
  }
  return text || fallback
}

function isCancelOrSessionMessage(message: string): boolean {
  return /操作已取消|上传已取消|下载已取消|账号已切换/.test(message)
}

function wrapError(prefix: string, error: unknown): Error {
  const message = sanitizeReplaceError(error, '操作失败')
  if (message.startsWith(prefix) || isCancelOrSessionMessage(message)) {
    return new Error(message)
  }
  return new Error(`${prefix}：${message}`)
}

function ensureActive(accountId: string, signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('操作已取消')
  if (!accountId || authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，操作已取消')
  }
}

function buildTempName(name: string): string {
  const leaf = (String(name).split(/[\\/]/).pop() || '').trim() || '文件'
  const dot = leaf.lastIndexOf('.')
  const hasExt = dot > 0 && dot < leaf.length - 1
  const ext = hasExt ? leaf.slice(dot) : ''
  const stemRaw = hasExt ? leaf.slice(0, dot) : leaf
  const stem = stemRaw.slice(0, 120) || '文件'
  const unique = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  return `${stem}.yx-upload-${unique}${ext}`
}

async function findUploadedItem(
  dirId: string,
  tempName: string,
  accountId: string,
  signal?: AbortSignal,
): Promise<PanDiskItem | null> {
  let lastError: unknown = null
  let refreshed = false
  for (let attempt = 1; attempt <= FIND_ATTEMPTS; attempt += 1) {
    ensureActive(accountId, signal)
    try {
      // listDir 内部自动翻页拉全目录，避免大目录里新文件落在后续页被漏掉。
      const items = await listDir(dirId)
      ensureActive(accountId, signal)
      const found = items.find(
        (item) => item.type === 'F' && item.name === tempName && !!item.id,
      )
      if (found) return found
      lastError = null
    } catch (error) {
      ensureActive(accountId, signal)
      const message = sanitizeReplaceError(error, '')
      if (
        !refreshed &&
        /登录|401|unauthori[sz]ed|认证|token/i.test(message)
      ) {
        refreshed = true
        const fresh = await authService.refreshToken()
        ensureActive(accountId, signal)
        if (!fresh) throw new Error('登录状态已过期，请重新登录')
        attempt -= 1
        continue
      }
      lastError = error
      if (attempt === FIND_ATTEMPTS) throw error
    }
    if (attempt < FIND_ATTEMPTS) {
      await sleep(FIND_DELAY_MS)
      ensureActive(accountId, signal)
    }
  }
  if (lastError) throw lastError
  return null
}

/** 清理以临时名上传但未完成替换的云端文件（尽力而为，不跟随账号切换）。 */
async function cleanupRemoteTemp(
  dirId: string,
  tempName: string,
  accountId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
  try {
    const items = await listDir(dirId)
    if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
    const ids = items
      .filter((item) => item.type === 'F' && item.name === tempName && !!item.id)
      .map((item) => String(item.id))
    if (ids.length) await deleteFiles(ids)
  } catch {
    /* 清理失败不覆盖原始错误 */
  }
}

/** 清理已经找到的新文件 id（尽力而为）。 */
async function cleanupRemoteFile(
  fileId: string,
  accountId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!fileId) return
  if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
  try {
    await deleteFiles([fileId])
  } catch {
    /* 清理失败不覆盖原始错误 */
  }
}

/**
 * 用「上传临时名 → 删除旧文件 → 重命名回原名」把本地文件安全替换回云端目录。
 * 返回新文件 id 与被放入回收站的旧文件 id（若有）。
 */
export async function replaceRemoteFileFromLocal(
  input: ReplaceRemoteFileInput,
): Promise<ReplaceRemoteFileResult> {
  const dirId = String(input?.dirId ?? '').trim()
  const originalName = String(input?.name ?? '').trim()
  const localPath = String(input?.localPath ?? '').trim()
  if (!dirId) throw new Error('缺少目标目录 ID')
  if (!originalName) throw new Error('缺少文件名')
  if (!localPath) throw new Error('缺少本地文件路径')
  if (!authService.getAccessToken()) {
    throw new Error('未登录或登录已过期，请重新登录')
  }
  const accountId =
    String(input.accountId ?? '').trim() || authService.getCurrentUserId()
  if (!accountId) throw new Error('未登录或登录已过期，请重新登录')
  const signal = input.signal
  ensureActive(accountId, signal)
  const oldFileId = String(input.oldFileId ?? '').trim()

  let size =
    typeof input.size === 'number' &&
    Number.isFinite(input.size) &&
    input.size > 0
      ? Math.trunc(input.size)
      : 0
  if (!size) {
    let stat: LocalFileStat | null = null
    try {
      stat = await invoke<LocalFileStat | null>('local_file_stat', {
        path: localPath,
      })
    } catch (error) {
      throw wrapError('读取本地文件失败', error)
    }
    ensureActive(accountId, signal)
    if (!stat) throw new Error('本地文件不存在或不是普通文件')
    size = Math.trunc(Number(stat.size) || 0)
  }
  if (size <= 0) throw new Error('不能上传空文件')

  const tempName = buildTempName(originalName)
  ensureActive(accountId, signal)
  const entry: LocalUploadEntry = {
    path: localPath,
    name: tempName,
    relativePath: tempName,
    size,
  }
  try {
    await uploadLocalFileToDir(
      entry,
      dirId,
      (pct) => {
        if (signal?.aborted || authService.getCurrentUserId() !== accountId) return
        const value = Number.isFinite(pct)
          ? Math.max(0, Math.min(100, Math.round(pct)))
          : 0
        input.onProgress?.(value)
      },
      { accountId, signal },
    )
  } catch (error) {
    const message = sanitizeReplaceError(error, '上传失败')
    if (!isCancelOrSessionMessage(message)) {
      await cleanupRemoteTemp(dirId, tempName, accountId, signal)
    }
    throw wrapError('上传临时文件失败', error)
  }
  ensureActive(accountId, signal)

  let uploaded: PanDiskItem | null = null
  try {
    uploaded = await findUploadedItem(dirId, tempName, accountId, signal)
  } catch (error) {
    const message = sanitizeReplaceError(error, '上传失败')
    if (!isCancelOrSessionMessage(message)) {
      await cleanupRemoteTemp(dirId, tempName, accountId, signal)
    }
    throw wrapError('查找新上传文件失败', error)
  }
  if (!uploaded) {
    await cleanupRemoteTemp(dirId, tempName, accountId, signal)
    throw new Error('上传完成但未在目标目录找到新文件，已取消本次替换')
  }
  const newId = String(uploaded.id)
  ensureActive(accountId, signal)
  input.onProgress?.(100)

  let trashedOldId: string | undefined
  if (oldFileId && oldFileId !== newId) {
    try {
      await deleteFiles([oldFileId])
    } catch (error) {
      await cleanupRemoteFile(newId, accountId, signal)
      throw wrapError('删除旧文件失败（旧文件仍保留）', error)
    }
    ensureActive(accountId, signal)
    trashedOldId = oldFileId
  }

  const tempItem: PanDiskItem = { id: newId, name: tempName, type: 'F' }
  try {
    await renameItem(tempItem, originalName)
  } catch (error) {
    await cleanupRemoteFile(newId, accountId, signal)
    if (trashedOldId) {
      throw wrapError('重命名新文件失败（旧文件已进入回收站可恢复）', error)
    }
    throw wrapError('重命名新文件失败，已清理临时文件', error)
  }
  ensureActive(accountId, signal)
  return {
    id: newId,
    name: originalName,
    ...(trashedOldId ? { trashedOldId } : {}),
  }
}
