/**
 * 云盘杂项文件能力（panServerUri，/pan/v1）：
 *   C2  新建空白协作文档  POST /v1/files/create/blank
 *   C11 文件/目录属性      GET  /v1/files/{fileId}/info
 *                         GET  /v1/directories/{dirId}/info
 *                         GET  /v1/directories/{dirId}/statistics
 *   C14 快捷链接           GET  /v1/share/{resourceId}/shortcut
 *   D3  打包下载           GET  /v1/sign/download/zip
 *
 * 协议依据原版 `link-module-document.umd.min.js`：
 * - `createEmptyFile`：POST JSON `{ name: "<name>.<doc|xls|ppt>", dirId }`（分享目录可带 `xShareId` 头），
 *   响应 `data` 为新建文件对象（兼容字符串 id）。
 * - `getFileInfos` / `getFolderInfo`：分别 GET `/v1/files/{fileId}/info`、
 *   `/v1/directories/{folderId}/info`，返回 `data` 对象；常见字段：
 *   `paths/type/size/creatorBy/creator.name/createdAt/updatorBy/modifier.name/updatedAt`。
 * - `getDirStatistics`：GET `/v1/directories/{dirId}/statistics`，返回 `data`
 *   `{ totalSize, totalFileNum, totalDirNum }`。
 * - `getShortCut`：GET `/v1/share/{resourceId}/shortcut`，`resourceId` 必须带 `F`/`D` 前缀，
 *   返回 `data` 链接字符串（兼容对象字段）。
 * - `downloadZipPreCheck` / `downloadZip`：先带 `Authorization: Bearer`、`x-verify-tag: true`
 *   （分享场景再带 `x-share-id` / `x-share-sign`）GET 预检查
 *   `/v1/sign/download/zip?resourceIds=Fid1;Did2`；通过后由前端拼接最终下载地址
 *   `?resourceIds=...&accessToken=<token>`（注意是驼峰 `accessToken`，不是 `access_token`）。
 *   `resourceIds` 每项都带 `F`/`D` 前缀，用 `;` 连接。
 *
 * 所有 HTTP 均走 `@tauri-apps/plugin-http`，不直接使用浏览器 fetch；401 刷新 token 后重试一次。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'

function base(): string {
  const b = String(getServerPaths().panServerUri || '').replace(/\/+$/, '')
  if (!b) throw new Error('缺少云盘服务地址（panServerUri）')
  return b
}

function withToken(path: string, token: string): string {
  return (
    base() +
    path +
    (path.includes('?') ? '&' : '?') +
    'access_token=' +
    encodeURIComponent(token)
  )
}

/** 服务端消息脱敏：只保留可读中文，英文内部错误统一转成中文提示。 */
function sanitizeMessage(raw: unknown): string {
  const text = String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
  if (!text) return ''
  if (/parameter parsing failed|params?\.?invalid/i.test(text)) {
    return '请求参数不正确，请稍后重试'
  }
  if (/[\u4e00-\u9fa5]/.test(text)) return text.slice(0, 200)
  if (/unauthori[sz]ed|invalid[_\s-]?token|token.*(expired|invalid)/i.test(text)) {
    return '登录已过期，请重新登录'
  }
  if (/forbidden|permission denied/i.test(text)) return '没有权限执行该操作'
  if (/not\s*found/i.test(text)) return '资源不存在或已被删除'
  return ''
}

function errorFromResponse(status: number, json: any, text: string): string {
  const code = json && typeof json === 'object' ? Number(json.code) : NaN
  if (code === 401 || status === 401) return '登录已过期，请重新登录'
  if (code === 403 || status === 403) return '没有权限执行该操作'
  if (code === 404 || status === 404) return '资源不存在或已被删除'
  const raw =
    json && typeof json === 'object'
      ? json.message || json.msg || json.error || json.err
      : ''
  const sanitized = sanitizeMessage(raw) || sanitizeMessage(text)
  if (sanitized) return sanitized
  if (status >= 500) return '云盘服务暂时不可用，请稍后重试'
  return `云盘请求失败（HTTP ${status}）`
}

function networkErrorMessage(err: unknown): string {
  const msg = String((err as any)?.message || err || '')
  const sanitized = sanitizeMessage(msg)
  return sanitized || '无法连接云盘服务，请检查网络后重试'
}

function isBusinessError(json: any): boolean {
  if (!json || typeof json !== 'object') return false
  if (json.success === false) return true
  if (
    json.code !== undefined &&
    json.code !== null &&
    Number(json.code) !== 200
  ) {
    return true
  }
  return false
}

async function requestRaw(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<{ json: any; data: any }> {
  let token = authService.getAccessToken()
  if (!token) throw new Error('登录已过期，请重新登录')

  const doFetch = (t: string) =>
    fetch(withToken(path, t), {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(headers || {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })

  let resp: Awaited<ReturnType<typeof fetch>>
  try {
    resp = await doFetch(token)
    if (resp.status === 401) {
      const fresh = await authService.refreshToken()
      if (!fresh) throw new Error('登录已过期，请重新登录')
      token = fresh
      resp = await doFetch(token)
    }
  } catch (err: unknown) {
    if (err instanceof Error && /登录已过期/.test(err.message)) throw err
    throw new Error(networkErrorMessage(err))
  }

  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应 */
  }
  if (!resp.ok || !json || Number(json.code) !== 200) {
    if (resp.ok && (!json || typeof json !== 'object')) {
      throw new Error('云盘返回了无法识别的响应，请稍后重试')
    }
    throw new Error(errorFromResponse(resp.status, json, text))
  }
  return { json, data: json.data }
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<T> {
  const { data } = await requestRaw(method, path, body, headers)
  return data as T
}

/* ============ C2 新建空白协作文档 ============ */

export type BlankDocKind = 'doc' | 'xls' | 'ppt'

export interface BlankDocKindOption {
  kind: BlankDocKind
  label: string
  /** 原版 createEmptyFile 使用的扩展名（doc/xls/ppt） */
  extension: string
  /** 弹窗名称默认值（不含扩展名） */
  defaultBaseName: string
}

export const BLANK_DOC_KINDS: readonly BlankDocKindOption[] = [
  { kind: 'doc', label: '文档', extension: 'doc', defaultBaseName: '未命名文档' },
  { kind: 'xls', label: '表格', extension: 'xls', defaultBaseName: '未命名表格' },
  { kind: 'ppt', label: '演示', extension: 'ppt', defaultBaseName: '未命名演示' },
]

const BLANK_KIND_EXTENSIONS: Record<BlankDocKind, string[]> = {
  doc: ['doc', 'docx'],
  xls: ['xls', 'xlsx'],
  ppt: ['ppt', 'pptx'],
}

export function isBlankDocKind(value: string): value is BlankDocKind {
  return value === 'doc' || value === 'xls' || value === 'ppt'
}

function validateFileName(name: string): string {
  const value = String(name ?? '').trim()
  if (!value) throw new Error('文件名不能为空')
  if (value === '.' || value === '..') throw new Error('文件名不合法')
  if (/[\\/:*?"<>|]/.test(value)) {
    throw new Error('文件名不能包含 \\ / : * ? " < > | 等字符')
  }
  if (value.length > 255) throw new Error('文件名不能超过 255 个字符')
  return value
}

/**
 * 生成空白协作文档的完整文件名并校验。
 * - 自动补 `.doc` / `.xls` / `.ppt`；
 * - 已带同类型后缀（如 `.doc` 或 `.docx`）时不重复追加；
 * - 拒绝空名、非法字符、`.`/`..` 与超过 255 字符的名称。
 */
export function blankFileName(kind: BlankDocKind, baseName: string): string {
  if (!isBlankDocKind(kind)) throw new Error('不支持的文档类型')
  let value = String(baseName ?? '').trim()
  // 去掉末尾多余的点（如「报告.」→「报告」）
  value = value.replace(/[.．]+$/, '').trim()
  if (!value) throw new Error('名称不能为空')
  if (value === '.' || value === '..') throw new Error('名称不合法')
  if (/[\\/:*?"<>|]/.test(value)) {
    throw new Error('名称不能包含 \\ / : * ? " < > | 等字符')
  }
  const lower = value.toLowerCase()
  const hasMatchingExt = BLANK_KIND_EXTENSIONS[kind].some((ext) =>
    lower.endsWith('.' + ext),
  )
  if (!hasMatchingExt) value = `${value}.${kind}`
  if (value.length > 255) throw new Error('名称不能超过 255 个字符')
  return value
}

/** 创建空白协作文档后的返回（兼容服务端 data 为字符串 id 或文件对象） */
export interface BlankFileResult {
  id?: string
  name?: string
  type?: 'F' | 'D'
  [key: string]: unknown
}

/**
 * 新建空白协作文档/表格/演示。
 * 原版请求：POST /v1/files/create/blank，JSON `{ name, dirId }`；
 * `name` 需要包含扩展名（用 `blankFileName(kind, base)` 生成）。
 */
export async function createBlankFile(
  dirId: string,
  fileName: string,
  options?: { shareId?: string },
): Promise<BlankFileResult> {
  const parentId = String(dirId ?? '').trim()
  if (!parentId) throw new Error('缺少目标目录')
  const name = validateFileName(fileName)
  const headers = options?.shareId ? { xShareId: options.shareId } : undefined
  const data = await request<unknown>(
    'POST',
    '/v1/files/create/blank',
    { name, dirId: parentId },
    headers,
  )
  const raw: Record<string, unknown> =
    typeof data === 'string'
      ? { id: data }
      : data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {}
  const id = raw.id ?? raw.fileId ?? raw.resourceId
  const result: BlankFileResult = {
    ...raw,
    name: String(raw.name || name),
    type: raw.type === 'D' ? 'D' : 'F',
  }
  if (id !== undefined && id !== null && String(id)) {
    result.id = String(id)
  }
  return result
}

/* ============ C11 文件属性与目录统计 ============ */

/** 宽松的文件/目录信息（字段允许缺失，具体字段以服务端为准） */
export interface DiskFileInfo {
  id?: string
  name?: string
  type?: string
  resourceType?: string
  size?: number | string | null
  fileSize?: number | string | null
  path?: string
  paths?: string | string[] | null
  parentId?: string
  parentName?: string
  creatorBy?: string
  creatorName?: string
  creator?: { id?: string; name?: string } | string | null
  createdAt?: number | string | null
  createAt?: number | string | null
  createTime?: number | string | null
  updatorBy?: string
  updaterBy?: string
  modifier?: { id?: string; name?: string } | string | null
  updatedAt?: number | string | null
  updateAt?: number | string | null
  downloadCount?: number | string | null
  downloadTimes?: number | string | null
  previewCount?: number | string | null
  previewTimes?: number | string | null
  fileExt?: string
  extension?: string
  [key: string]: unknown
}

/** 宽松的目录统计（原版字段：totalSize / totalFileNum / totalDirNum） */
export interface DiskDirStatistics {
  totalSize?: number | null
  totalFileNum?: number | null
  totalDirNum?: number | null
  [key: string]: unknown
}

function toLooseObject(data: unknown): Record<string, unknown> {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>
  }
  if (typeof data === 'string') {
    const trimmed = data.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        /* 非 JSON 字符串 */
      }
    }
  }
  return {}
}

function toNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

/** 文件属性：GET /v1/files/{fileId}/info */
export async function fileInfo(fileId: string): Promise<DiskFileInfo> {
  const id = String(fileId ?? '').trim()
  if (!id) throw new Error('缺少文件 ID')
  const data = await request<unknown>(
    'GET',
    `/v1/files/${encodeURIComponent(id)}/info`,
  )
  return toLooseObject(data) as DiskFileInfo
}

/** 目录属性：GET /v1/directories/{dirId}/info */
export async function folderInfo(dirId: string): Promise<DiskFileInfo> {
  const id = String(dirId ?? '').trim()
  if (!id) throw new Error('缺少目录 ID')
  const data = await request<unknown>(
    'GET',
    `/v1/directories/${encodeURIComponent(id)}/info`,
  )
  return toLooseObject(data) as DiskFileInfo
}

/** 目录统计：GET /v1/directories/{dirId}/statistics */
export async function dirStatistics(dirId: string): Promise<DiskDirStatistics> {
  const id = String(dirId ?? '').trim()
  if (!id) throw new Error('缺少目录 ID')
  const data = await request<unknown>(
    'GET',
    `/v1/directories/${encodeURIComponent(id)}/statistics`,
  )
  const raw = toLooseObject(data)
  return {
    ...raw,
    totalSize: toNumberOrNull(
      raw.totalSize ?? raw.size ?? raw.totalFileSize,
    ),
    totalFileNum: toNumberOrNull(
      raw.totalFileNum ?? raw.fileNum ?? raw.fileCount ?? raw.totalFileCount,
    ),
    totalDirNum: toNumberOrNull(
      raw.totalDirNum ??
        raw.dirNum ??
        raw.dirCount ??
        raw.totalDirCount ??
        raw.folderCount ??
        raw.totalFolderNum,
    ),
  }
}

/* ============ C14 快捷链接 ============ */

/**
 * 快捷链接的资源标识：原版 createItemLink 固定为 `F<id>` / `D<id>`。
 * 已带正确前缀时不重复追加。
 */
export function shortcutResourceId(id: string, type: 'F' | 'D'): string {
  const value = String(id ?? '').trim()
  if (!value) throw new Error('缺少资源 ID')
  const prefix = type === 'D' ? 'D' : 'F'
  return value.startsWith(prefix) ? value : prefix + value
}

function extractUrl(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text || text.startsWith('{') || text.startsWith('[')) return ''
    if (/^https?:\/\//i.test(text)) return text
    if (text.startsWith('//')) return 'https:' + text
    if (text.startsWith('/') || text.startsWith('./')) {
      try {
        return new URL(text, base() + '/').href
      } catch {
        return text
      }
    }
    return text
  }
  if (typeof value === 'object' && depth < 2) {
    const obj = value as Record<string, unknown>
    for (const key of [
      'url',
      'link',
      'shortcut',
      'shortCut',
      'shortcutUrl',
      'shortcutLink',
      'shortUrl',
      'shortLink',
      'href',
      'value',
      'data',
      'result',
    ]) {
      const found = extractUrl(obj[key], depth + 1)
      if (found) return found
    }
  }
  return ''
}

/**
 * 获取快捷链接（不创建外链，有权限的人可访问）。
 * 原版：GET /v1/share/{resourceId}/shortcut，resourceId 带 F/D 前缀；
 * 响应 `data` 为链接字符串（兼容对象字段 url/link/shortcut 等）。
 */
export async function shortcutLink(resourceId: string): Promise<string> {
  const rid = String(resourceId ?? '').trim()
  if (!rid) throw new Error('缺少资源 ID')
  const data = await request<unknown>(
    'GET',
    `/v1/share/${encodeURIComponent(rid)}/shortcut`,
  )
  const url = extractUrl(data)
  if (!url) throw new Error('服务端未返回快捷链接')
  return url
}

/* ============ D3 打包下载 ============ */

/** 打包下载的资源标识：原版固定 `F<id>` / `D<id>` */
export function zipResourceId(id: string, type: 'F' | 'D'): string {
  return shortcutResourceId(id, type)
}

export interface ZipDownloadOptions {
  token?: string
  /** 分享场景下的分享 id / 签名 */
  shareId?: string
  shareSign?: string
}

function normalizeResourceIds(resourceIds: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(resourceIds) ? resourceIds : []) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (!out.length) throw new Error('请选择要打包下载的文件或目录')
  return out
}

/**
 * 拼接打包下载地址（原版 downloadZip 逻辑）：
 * `/v1/sign/download/zip?resourceIds=Fid1;Did2&accessToken=<token>`。
 * 注意 query 参数是 `accessToken`（驼峰），与普通 pan 接口的 `access_token` 不同。
 */
export function buildZipUrl(
  resourceIds: string[],
  options: ZipDownloadOptions = {},
): string {
  const ids = normalizeResourceIds(resourceIds)
  const token = options.token ?? authService.getAccessToken()
  const parts = [`resourceIds=${ids.map(encodeURIComponent).join(';')}`]
  if (token) parts.push('accessToken=' + encodeURIComponent(token))
  if (options.shareSign) {
    parts.push('shareSign=' + encodeURIComponent(options.shareSign))
  }
  if (options.shareId) {
    parts.push('shareId=' + encodeURIComponent(options.shareId))
  }
  return base() + '/v1/sign/download/zip?' + parts.join('&')
}

/**
 * 打包下载预检查并返回可打开的下载 URL。
 * 原版 downloadZipPreCheck：GET `/v1/sign/download/zip?resourceIds=...`，
 * 请求头带 `Authorization: Bearer <token>`、`x-verify-tag: true`（分享时带 x-share-id / x-share-sign）；
 * HTTP 200 后由 downloadZip 拼出带 `accessToken` 的最终地址。
 * `resourceIds` 需为带 F/D 前缀的标识（用 `zipResourceId(id, type)` 生成），多个用 `;` 连接。
 */
export async function downloadZipUrl(
  resourceIds: string[],
  options: { shareId?: string; shareSign?: string } = {},
): Promise<string> {
  const ids = normalizeResourceIds(resourceIds)
  const precheckPath =
    '/v1/sign/download/zip?resourceIds=' +
    ids.map(encodeURIComponent).join(';')

  const doFetch = (token: string) => {
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + token,
      'x-verify-tag': 'true',
    }
    if (options.shareId) headers['x-share-id'] = options.shareId
    if (options.shareSign) headers['x-share-sign'] = options.shareSign
    return fetch(base() + precheckPath, { method: 'GET', headers })
  }

  let token = authService.getAccessToken()
  if (!token) throw new Error('登录已过期，请重新登录')
  let resp: Awaited<ReturnType<typeof fetch>>
  try {
    resp = await doFetch(token)
    if (resp.status === 401) {
      const fresh = await authService.refreshToken()
      if (!fresh) throw new Error('登录已过期，请重新登录')
      token = fresh
      resp = await doFetch(token)
    }
  } catch (err: unknown) {
    if (err instanceof Error && /登录已过期/.test(err.message)) throw err
    throw new Error(networkErrorMessage(err))
  }

  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应 */
  }
  if (!resp.ok) {
    throw new Error(errorFromResponse(resp.status, json, text))
  }
  if (json && typeof json === 'object') {
    if (isBusinessError(json)) {
      throw new Error(errorFromResponse(resp.status, json, text))
    }
    // 兼容服务端直接返回 JSON 链接
    const fromJson = extractUrl(json)
    if (fromJson && /^https?:\/\//i.test(fromJson)) return fromJson
  } else if (typeof text === 'string') {
    const trimmed = text.trim()
    if (/^https?:\/\//i.test(trimmed)) return trimmed
  }
  return buildZipUrl(ids, {
    token,
    shareId: options.shareId,
    shareSign: options.shareSign,
  })
}
