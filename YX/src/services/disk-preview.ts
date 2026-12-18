/**
 * 云盘预览能力判断（集中给 DiskView / 搜索结果 / 共享列表使用）。
 *
 * 规则：
 * - 目录不可预览（`type === 'D'` 返回 false）。
 * - 权限：`permissions.previewable !== false`（缺省视为允许，显式 false 禁用）。
 * - 扩展名：`PREVIEW_EXTENSIONS` 为可预览范围，包含 OFFICE_EXT（Office/PDF/TXT/CSV/RTF）、
 *   常见文本与图片。
 *
 * 后端预览仍调用现有 `disk-pan.ts` 的 `previewUrl`（本文件原样转出，不重复实现）：
 *   GET {panServerUri}/v1/files/{fileId}/preview?access_token=
 * 原版文档模块的在线预览主要面向文档类；图片/文本等非文档类型后端可能返回 430601
 * （不支持预览）。T7 直接按 `canPreviewFile(file)` 显示「预览」按钮即可；若后端返回
 * 430601，由调用方（store/DiskView 错误条）展示映射后的中文原因。
 * 若后续联调确认非文档类一定不支持、需要收窄按钮范围，改用 `canServerPreviewFile(file)`
 * （只保留 OFFICE_EXT 文档类）；`isServerPreviewExt` / `getPreviewKind` 可用于分流提示。
 */
import { OFFICE_EXT } from './pan-client'
import type { DiskFile } from './disk-client'

/** 继续复用 disk-pan.ts 的预览地址接口（共享文件走 sharedPreviewUrl） */
export { previewUrl, sharedPreviewUrl } from './disk-pan'

/** 后端文档预览已知范围：与在线编辑一致的 Office/PDF/TXT/CSV/RTF */
export const SERVER_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set(OFFICE_EXT)

/** 常见文本类扩展名（是否由服务端支持待联调，可能返回 430601） */
export const TEXT_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'markdown',
  'log',
  'json',
  'xml',
  'html',
  'htm',
])

/** 常见图片扩展名（当前走服务端 preview 可能返回 430601；后续可接客户端预览） */
export const IMAGE_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'bmp',
  'webp',
  'svg',
])

/** 全部显示预览入口的扩展名集合：文档 + 文本 + 图片 */
export const PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  ...SERVER_PREVIEW_EXTENSIONS,
  ...TEXT_PREVIEW_EXTENSIONS,
  ...IMAGE_PREVIEW_EXTENSIONS,
])

/** 取文件名扩展名（小写、不带点；无扩展名返回空串） */
export function getFileExtension(name: string): string {
  const value = String(name || '').trim()
  const dot = value.lastIndexOf('.')
  if (dot < 0 || dot === value.length - 1) return ''
  return value.slice(dot + 1).toLowerCase()
}

/** 按文件名判断是否属于可预览扩展名（权限由调用方另行判断） */
export function canPreviewName(name: string): boolean {
  const ext = getFileExtension(name)
  return !!ext && PREVIEW_EXTENSIONS.has(ext)
}

/** 兼容 DiskFile / PanDiskItem / 搜索结果等结构 */
export interface PreviewableFile {
  type?: string
  name?: string
  ext?: string
  permissions?: Record<string, boolean>
}

function normalizedExt(file: PreviewableFile): string {
  const ext = String(file.ext || '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase()
  return ext || getFileExtension(file.name || '')
}

/** 是否显示「预览」入口：非目录、有预览权限、扩展名在可预览集合内 */
export function canPreviewFile(
  file: PreviewableFile | DiskFile | null | undefined,
): boolean {
  if (!file) return false
  if (file.type === 'D') return false
  if (file.permissions?.previewable === false) return false
  const ext = normalizedExt(file as PreviewableFile)
  return !!ext && PREVIEW_EXTENSIONS.has(ext)
}

/** 扩展名是否属于已知的后端文档预览范围（OFFICE_EXT，含 PDF） */
export function isServerPreviewExt(ext: string): boolean {
  const normalized = String(ext || '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase()
  return SERVER_PREVIEW_EXTENSIONS.has(normalized)
}

/** 只对后端文档预览范围显示入口的保守版本（需要收窄时替换 canPreviewFile） */
export function canServerPreviewFile(
  file: PreviewableFile | DiskFile | null | undefined,
): boolean {
  if (!file || !canPreviewFile(file)) return false
  return SERVER_PREVIEW_EXTENSIONS.has(normalizedExt(file as PreviewableFile))
}

export type PreviewKind = 'document' | 'text' | 'image' | 'none'

/** 预览类型分流：document 走服务端；text/image 可能 430601 或后续客户端预览 */
export function getPreviewKind(
  file: PreviewableFile | DiskFile | null | undefined,
): PreviewKind {
  if (!file) return 'none'
  const ext = normalizedExt(file as PreviewableFile)
  if (!ext) return 'none'
  if (SERVER_PREVIEW_EXTENSIONS.has(ext)) return 'document'
  if (TEXT_PREVIEW_EXTENSIONS.has(ext)) return 'text'
  if (IMAGE_PREVIEW_EXTENSIONS.has(ext)) return 'image'
  return 'none'
}
