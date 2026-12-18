/**
 * 云盘「同步到本地」双向模式 —— 上传与远端删除动作执行器。
 *
 * 处理 Rust `disk_sync_prepare_plan` 返回的新动作：
 *   - create_remote_dir：确保远端目录存在；
 *   - upload_new_file：上传本地新增文件到父目录；
 *   - upload_replace_file：以临时文件名上传后删除旧文件、再重命名回原名
 *     （现有 `store/putFile + share/document` 没有已验证的覆盖接口）；
 *   - delete_remote / delete_remote_dir：把本地删除同步到云端。
 *
 * 所有 HTTP 均复用 `disk-pan.ts` / `disk-upload.ts`（内部走 plugin-http 与 Rust 流式链路），
 * 每个异步阶段都核对发起账号与取消信号，错误经 `sanitizeSyncError` 脱敏。
 */
import { authService } from './auth'
import {
  actionKind,
  actionRelPath,
  actionRemoteId,
  actionSize,
  sanitizeSyncError,
  type SyncAction,
  type SyncTask,
} from './disk-sync'
import {
  createDirectoryResolver,
  deleteFiles,
  deleteItem,
  listDir,
  renameItem,
  type PanDiskItem,
} from './disk-pan'
import {
  scanLocalUploadPaths,
  uploadLocalFileToDir,
  type LocalUploadEntry,
} from './disk-upload'

export interface SyncUploadContext {
  accountId: string
  signal: AbortSignal
  onProgress?: (pct: number) => void
  /** 同一次同步运行内复用的目录解析器（由 store 按任务创建并传入） */
  resolver?: (relativeFilePath: string) => Promise<string>
}

type DirectoryResolver = (relativeFilePath: string) => Promise<string>

const FIND_UPLOADED_ATTEMPTS = 4
const MAX_NAME_LENGTH = 255
const DIR_PLACEHOLDER = '__yx_sync_dir__'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function ensureActive(accountId: string, signal: AbortSignal): void {
  if (signal.aborted) throw new Error('同步已取消')
  if (!accountId || authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，同步已取消')
  }
}

function wrapError(prefix: string, error: unknown): Error {
  return new Error(prefix + sanitizeSyncError(error, '云端操作失败'))
}

/** 校验 relPath（远端计划已校验，这里再做一次防御），返回按 `/` 拆分的路径段 */
function relPathParts(relPath: string): string[] {
  const raw = String(relPath ?? '')
  if (!raw.trim()) throw new Error('同步动作缺少相对路径')
  if (raw.includes('\0')) throw new Error('同步路径不合法')
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('同步路径不合法')
  }
  const parts = normalized.split('/').filter((part) => part.length > 0)
  if (!parts.length) throw new Error('同步动作缺少相对路径')
  for (const part of parts) {
    if (part === '.' || part === '..') throw new Error('同步路径不合法')
  }
  return parts
}

/** 拼接本地路径，兼容 base 使用 `\` 或 `/` 分隔符 */
function joinLocalPath(base: string, parts: string[]): string {
  const trimmed = String(base ?? '').trim().replace(/[\\/]+$/, '')
  if (!trimmed) throw new Error('同步任务缺少本地目录')
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/'
  return [trimmed, ...parts].join(sep)
}

/** 生成保留扩展名的临时云端文件名（只含合法字符，长度不超过 255） */
function makeTempUploadName(baseName: string): string {
  const dot = baseName.lastIndexOf('.')
  const hasExt = dot > 0 && dot < baseName.length - 1
  const stem = hasExt ? baseName.slice(0, dot) : baseName
  let ext = hasExt ? baseName.slice(dot) : ''
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const suffix = `.yx-sync-${token}`
  if (suffix.length + ext.length + 1 > MAX_NAME_LENGTH) {
    ext = ext.slice(0, Math.max(0, MAX_NAME_LENGTH - suffix.length - 1))
  }
  const maxStem = Math.max(1, MAX_NAME_LENGTH - suffix.length - ext.length)
  return `${stem.slice(0, maxStem)}${suffix}${ext}`
}

async function buildUploadEntry(
  task: SyncTask,
  relPath: string,
  parts: string[],
  uploadName: string,
  action: SyncAction,
  accountId: string,
  signal: AbortSignal,
): Promise<LocalUploadEntry> {
  ensureActive(accountId, signal)
  const localPath = joinLocalPath(task.localPath, parts)
  let size = actionSize(action) ?? 0
  if (!size) {
    // 计划里缺 size（旧后端/异常）时尝试从本地扫描补一次；0 字节文件链路不支持。
    try {
      const scanned = await scanLocalUploadPaths([localPath])
      ensureActive(accountId, signal)
      const matched = scanned.find((item) => item.path === localPath) ?? scanned[0]
      if (matched && typeof matched.size === 'number' && matched.size > 0) {
        size = matched.size
      }
    } catch (error) {
      if (signal.aborted || authService.getCurrentUserId() !== accountId) throw error
    }
  }
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(
      size === 0 ? '暂不支持同步空文件' : '同步文件大小无效',
    )
  }
  return {
    path: localPath,
    name: uploadName,
    relativePath: relPath,
    size,
  }
}

async function findUploadedFileId(
  parentDirId: string,
  tempName: string,
  accountId: string,
  signal: AbortSignal,
): Promise<string> {
  let lastError: unknown = null
  for (let attempt = 1; attempt <= FIND_UPLOADED_ATTEMPTS; attempt += 1) {
    ensureActive(accountId, signal)
    try {
      const items = await listDir(parentDirId)
      ensureActive(accountId, signal)
      const found = items.find(
        (item) =>
          item &&
          item.type === 'F' &&
          String(item.name || '') === tempName &&
          !!item.id,
      )
      if (found?.id) return String(found.id)
    } catch (error) {
      if (signal.aborted || authService.getCurrentUserId() !== accountId) {
        throw error
      }
      lastError = error
    }
    if (attempt < FIND_UPLOADED_ATTEMPTS) {
      await sleep(attempt === 1 ? 250 : 500)
    }
  }
  if (lastError) throw lastError
  throw new Error('上传完成但未能在云端目录中找到新文件')
}

async function createRemoteDir(
  relPath: string,
  resolver: DirectoryResolver,
  accountId: string,
  signal: AbortSignal,
): Promise<void> {
  const parts = relPathParts(relPath)
  ensureActive(accountId, signal)
  // resolver 接收文件路径并弹出最后一段；追加占位段即可确保 relPath 目录本身存在。
  const dirId = await resolver([...parts, DIR_PLACEHOLDER].join('/'))
  ensureActive(accountId, signal)
  if (!dirId) throw new Error('创建云端目录失败')
}

async function uploadNewFile(
  task: SyncTask,
  action: SyncAction,
  ctx: SyncUploadContext,
  resolver: DirectoryResolver,
  accountId: string,
  signal: AbortSignal,
): Promise<void> {
  const relPath = actionRelPath(action)
  const parts = relPathParts(relPath)
  const baseName = parts[parts.length - 1]!
  const parentDirId = await resolver(relPath)
  ensureActive(accountId, signal)
  if (!parentDirId) throw new Error('无法确定云端目标目录')
  const entry = await buildUploadEntry(
    task,
    relPath,
    parts,
    baseName,
    action,
    accountId,
    signal,
  )
  await uploadLocalFileToDir(entry, parentDirId, ctx.onProgress, {
    accountId,
    signal,
  })
  ensureActive(accountId, signal)
}

async function uploadReplaceFile(
  task: SyncTask,
  action: SyncAction,
  ctx: SyncUploadContext,
  resolver: DirectoryResolver,
  accountId: string,
  signal: AbortSignal,
): Promise<void> {
  const relPath = actionRelPath(action)
  const parts = relPathParts(relPath)
  const baseName = parts[parts.length - 1]!
  const oldRemoteId = actionRemoteId(action)
  if (!oldRemoteId) throw new Error('同步动作缺少云端文件标识')
  const parentDirId = await resolver(relPath)
  ensureActive(accountId, signal)
  if (!parentDirId) throw new Error('无法确定云端目标目录')

  const tempName = makeTempUploadName(baseName)
  const entry = await buildUploadEntry(
    task,
    relPath,
    parts,
    tempName,
    action,
    accountId,
    signal,
  )
  await uploadLocalFileToDir(entry, parentDirId, ctx.onProgress, {
    accountId,
    signal,
  })
  ensureActive(accountId, signal)

  let newId = ''
  try {
    newId = await findUploadedFileId(parentDirId, tempName, accountId, signal)
  } catch (error) {
    throw wrapError('上传新版本后查找云端文件失败：', error)
  }
  ensureActive(accountId, signal)

  try {
    await deleteFiles([oldRemoteId])
  } catch (error) {
    await deleteFiles([newId]).catch(() => {})
    throw wrapError('删除旧云端文件失败：', error)
  }
  ensureActive(accountId, signal)

  try {
    await renameItem(
      { id: newId, type: 'F', name: tempName } as PanDiskItem,
      baseName,
    )
  } catch (error) {
    await deleteFiles([newId]).catch(() => {})
    throw wrapError('覆盖云端文件后重命名失败：', error)
  }
  ensureActive(accountId, signal)
}

async function deleteRemoteFile(
  action: SyncAction,
  accountId: string,
  signal: AbortSignal,
): Promise<void> {
  const remoteId = actionRemoteId(action)
  if (!remoteId) throw new Error('同步动作缺少云端文件标识')
  ensureActive(accountId, signal)
  try {
    await deleteFiles([remoteId])
  } catch (error) {
    throw wrapError('删除云端文件失败：', error)
  }
  ensureActive(accountId, signal)
}

async function deleteRemoteDir(
  action: SyncAction,
  accountId: string,
  signal: AbortSignal,
): Promise<void> {
  const remoteId = actionRemoteId(action)
  if (!remoteId) throw new Error('同步动作缺少云端目录标识')
  ensureActive(accountId, signal)
  try {
    await deleteItem({ id: remoteId, type: 'D', name: '' } as PanDiskItem)
  } catch (error) {
    throw wrapError('删除云端目录失败：', error)
  }
  ensureActive(accountId, signal)
}

function fallbackForKind(kind: string): string {
  switch (kind) {
    case 'create_remote_dir':
      return '创建云端目录失败'
    case 'upload_new_file':
    case 'upload_replace_file':
      return '上传到云端失败'
    case 'delete_remote':
      return '删除云端文件失败'
    case 'delete_remote_dir':
      return '删除云端目录失败'
    default:
      return '同步到云端失败'
  }
}

/**
 * 执行一个双向模式的云端写动作。
 *
 * 调用方（store）按计划顺序逐个调用，单个动作失败由调用方记入失败明细，
 * 不应中断整次同步的其他动作。
 */
export async function executeSyncUploadAction(
  task: SyncTask,
  action: SyncAction,
  ctx: SyncUploadContext,
): Promise<void> {
  const kind = actionKind(action)
  const accountId = ctx.accountId || task.accountId
  const signal = ctx.signal
  ensureActive(accountId, signal)
  const resolver = ctx.resolver ?? createDirectoryResolver(task.dirId)
  try {
    switch (kind) {
      case 'create_remote_dir':
        await createRemoteDir(actionRelPath(action), resolver, accountId, signal)
        break
      case 'upload_new_file':
        await uploadNewFile(task, action, ctx, resolver, accountId, signal)
        break
      case 'upload_replace_file':
        await uploadReplaceFile(task, action, ctx, resolver, accountId, signal)
        break
      case 'delete_remote':
        await deleteRemoteFile(action, accountId, signal)
        break
      case 'delete_remote_dir':
        await deleteRemoteDir(action, accountId, signal)
        break
      default:
        throw new Error(`不支持的同步动作：${kind || '未知'}`)
    }
  } catch (error) {
    if (signal.aborted) throw new Error('同步已取消')
    if (!accountId || authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，同步已取消')
    }
    throw new Error(sanitizeSyncError(error, fallbackForKind(kind)))
  }
}
