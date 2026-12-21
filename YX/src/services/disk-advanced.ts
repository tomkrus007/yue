/**
 * 云盘剩余 P2 能力服务（静态证据核对自原版 5.2.97 `link-module-document.umd.min.js`，未用生产账号联调）：
 *
 *   A6 空间菜单/空间信息
 *      GET  {panServerUri}/v1/space/menu
 *      GET  {panServerUri}/v1/space/{spaceId}/info
 *   D7 本地打开（下载到「下载目录/YX/本地打开」后交给系统默认应用）
 *   D6 本地编辑（下载打开 + 轮询本地修改稳定后自动回传：上传临时名→删除旧文件→重命名回原名；
 *      旧云端文件进入回收站，回传后文件 id 会变化）
 *   F4 知识化（加入 AI 知识库）
 *      POST {ragExtendUri}/pan/vectorized/vectorized
 *      JSON { traverseSubfolder, itemList: [{ id, type }], ownerId, type }
 *   F5 文件隔离区
 *      GET  {panSecurityUri}/v1/isolate/list?scanType=&limit=&offset=
 *      POST {panSecurityUri}/v1/isolate/file/delete       表单 isolateId
 *      POST {panSecurityUri}/v1/isolate/file/recalldelete 表单 isolateId
 *   F8 视频转码状态/预览
 *      POST {panConvertUri}/v1/videos/status
 *      JSON { fileId, toConvert: true }，分享时带 xShareId / xShareSign
 *      播放地址 {panConvertUri}/v1/videos/{fileId}/content（请求头带 Authorization 等）
 *   E7 邮件发送分享链接（客户端替代）
 *      旧 `/openapi/file/share/sendMail` 已退役；改为打开现有写信窗口预填分享链接/提取码
 *
 * 所有 HTTP 均走 `@tauri-apps/plugin-http` 的 fetch（不使用浏览器原生 fetch）；
 * 401 刷新 token 后重试一次；错误文案统一中文脱敏；下载链路全程核对发起账号。
 */
import { invoke } from '@tauri-apps/api/core'
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'
import { diskClient } from './disk-client'
import { downloadUrl, sharedDownloadUrl } from './disk-pan'
import { readResponse, type SavedDownload } from './im/transfers'
import { openComposeWindow, type ComposeSeed } from './composeWindow'
import { loadAccount, loadSignatureHtml } from './mail'
import {
  startLocalEditWatch,
  type LocalEditWatchCallbacks,
} from './disk-local-edit'

export {
  listLocalEditWatches,
  stopAllLocalEditWatches,
  stopLocalEditWatch,
} from './disk-local-edit'
export type {
  LocalEditWatchCallbacks,
  LocalEditWatchStatus,
  LocalEditWatchTarget,
} from './disk-local-edit'

/* ------------------------------------------------------------------ */
/* 通用请求、错误脱敏与配置检查                                         */
/* ------------------------------------------------------------------ */

type ServiceBase = 'pan' | 'security' | 'rag' | 'convert'

/** 本地打开文件的保存子目录（相对「下载目录/YX」） */
export const LOCAL_OPEN_SUBDIR = '本地打开'

function resolveBase(base: ServiceBase): string {
  const paths = getServerPaths()
  if (base === 'pan') {
    const b = String(paths.panServerUri || '')
      .trim()
      .replace(/\/+$/, '')
    if (!b) {
      throw new Error(
        '缺少 panServerUri（云盘服务地址未配置）；请重新登录以同步服务配置',
      )
    }
    return b
  }
  if (base === 'security') {
    const b = String(paths.panSecurityUri || '')
      .trim()
      .replace(/\/+$/, '')
    if (!b) {
      throw new Error(
        '缺少 panSecurityUri（文件隔离区服务地址未配置）；请重新登录以同步服务配置',
      )
    }
    return b
  }
  if (base === 'rag') {
    const b = String(paths.ragExtendUri || '')
      .trim()
      .replace(/\/+$/, '')
    if (!b) {
      throw new Error(
        '缺少 ragExtendUri（知识库服务地址未配置）；请重新登录以同步服务配置',
      )
    }
    return b
  }
  const b = String(paths.panConvertUri || '')
    .trim()
    .replace(/\/+$/, '')
  if (!b) {
    throw new Error(
      '缺少 panConvertUri（视频转码服务地址未配置）；请重新登录以同步服务配置',
    )
  }
  return b
}

/** 隔离区服务地址是否已由配置中心下发（供 UI 显示未配置提示） */
export function isIsolateConfigured(): boolean {
  return !!String(getServerPaths().panSecurityUri || '').trim()
}

/** 知识库服务地址是否已配置 */
export function isKnowledgeBaseConfigured(): boolean {
  return !!String(getServerPaths().ragExtendUri || '').trim()
}

/** 视频转码服务地址是否已配置 */
export function isVideoConvertConfigured(): boolean {
  return !!String(getServerPaths().panConvertUri || '').trim()
}

/** 错误文案脱敏：不暴露 token、Bearer 凭证与完整请求地址 */
function sanitizeText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[请求地址]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

/** 把服务端/网络英文错误映射成可读中文；无法识别时返回空串 */
function chineseMessage(raw: unknown): string {
  const text = sanitizeText(raw)
  if (!text) return ''
  if (/parameter parsing failed|params?\.?invalid/i.test(text)) {
    return '请求参数不正确，请稍后重试'
  }
  if (/[\u4e00-\u9fa5]/.test(text)) return text
  if (
    /unauthori[sz]ed|invalid[_\s-]?token|token.*(expired|invalid)/i.test(text)
  ) {
    return '登录状态已过期，请重新登录'
  }
  if (/forbidden|permission denied/i.test(text)) return '没有权限执行该操作'
  if (/not\s*found/i.test(text)) return '资源不存在或已被删除'
  if (
    /error sending request|failed to fetch|fetch failed|networkerror|connection refused|connection reset|timed out|timeout|dns error|tls handshake/i.test(
      text,
    )
  ) {
    return '无法连接服务，请检查网络后重试'
  }
  return ''
}

function buildErrorMessage(
  status: number,
  json: unknown,
  text: string,
  action: string,
): string {
  const isObject =
    json !== null && typeof json === 'object' && !Array.isArray(json)
  const obj = isObject ? (json as Record<string, unknown>) : null
  const code = obj ? Number(obj.code) : NaN
  if (code === 401 || status === 401) return '登录状态已过期，请重新登录'
  if (code === 403 || status === 403) return '没有权限执行该操作'
  if (code === 404 || status === 404) return '接口不可用或资源已不存在'
  const raw = obj
    ? obj.message ?? obj.msg ?? obj.err ?? obj.error ?? obj.error_description
    : ''
  const message = chineseMessage(raw) || chineseMessage(text)
  if (message) return `${action}失败：${message}`
  if (status >= 500) {
    return `${action}失败：服务暂时不可用（HTTP ${status}），请稍后重试`
  }
  if (Number.isFinite(code) && code !== 200) {
    return `${action}失败（错误码 ${code}）`
  }
  return `${action}失败（HTTP ${status}）`
}

function networkError(action: string, err: unknown): Error {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const message = chineseMessage(raw)
  if (message) {
    return new Error(
      message.startsWith(action) || /^登录状态|^账号已切换/.test(message)
        ? message
        : `${action}失败：${message}`,
    )
  }
  return new Error(`${action}失败：无法连接服务，请检查网络后重试`)
}

interface AdvancedRequestOptions {
  method: 'GET' | 'POST'
  base: ServiceBase
  path: string
  query?: Record<string, string | number | boolean | undefined | null>
  body?: Record<string, unknown>
  form?: Record<string, string>
  headers?: Record<string, string>
  action: string
  /** 401 刷新后只重试一次 */
  retried?: boolean
  /** 发起请求时的账号；异步返回后核对，避免切号后串数据 */
  accountId?: string
}

async function requestJson<T = any>(
  options: AdvancedRequestOptions,
): Promise<T> {
  const accountId = options.accountId ?? authService.getCurrentUserId()
  const token = authService.getAccessToken()
  if (!token) throw new Error('未登录或登录已过期，请重新登录')
  const base = resolveBase(options.base)

  const buildUrl = (currentToken: string): string => {
    const params = new URLSearchParams()
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined || value === null || String(value) === '') {
          continue
        }
        params.set(key, String(value))
      }
    }
    // 与现有 pan 服务保持一致：Authorization 与 query access_token 同时携带。
    params.set('access_token', currentToken)
    const query = params.toString()
    return (
      base +
      options.path +
      (options.path.includes('?') ? '&' : '?') +
      query
    )
  }

  const baseHeaders: Record<string, string> = { ...(options.headers || {}) }
  let body: string | undefined
  if (options.form !== undefined) {
    if (!baseHeaders['Content-Type']) {
      baseHeaders['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
    }
    body = new URLSearchParams(options.form).toString()
  } else if (options.body !== undefined) {
    if (!baseHeaders['Content-Type']) {
      baseHeaders['Content-Type'] = 'application/json'
    }
    body = JSON.stringify(options.body)
  }

  const doFetch = (currentToken: string) =>
    fetch(buildUrl(currentToken), {
      method: options.method,
      headers: {
        ...baseHeaders,
        Authorization: 'Bearer ' + currentToken,
      },
      body,
    })

  let resp: Response
  try {
    resp = await doFetch(token)
  } catch (err: unknown) {
    if (authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，操作已取消')
    }
    throw networkError(options.action, err)
  }

  if (authService.getCurrentUserId() !== accountId) {
    await resp.body?.cancel().catch(() => {})
    throw new Error('账号已切换，操作已取消')
  }

  if (resp.status === 401 && !options.retried) {
    await resp.body?.cancel().catch(() => {})
    const fresh = await authService.refreshToken()
    if (!fresh) throw new Error('登录状态已过期，请重新登录')
    if (authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，操作已取消')
    }
    return requestJson<T>({
      ...options,
      retried: true,
      accountId,
    })
  }

  let text = ''
  try {
    text = await resp.text()
  } catch (err: unknown) {
    if (authService.getCurrentUserId() !== accountId) {
      throw new Error('账号已切换，操作已取消')
    }
    throw networkError(options.action, err)
  }
  if (authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，操作已取消')
  }

  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应在下方统一报错 */
  }

  const isObject =
    json !== null && typeof json === 'object' && !Array.isArray(json)
  const obj = isObject ? (json as Record<string, unknown>) : null
  const hasCode = !!obj && 'code' in obj
  const code = obj ? Number(obj.code) : NaN
  const failed =
    !resp.ok ||
    json === null ||
    (hasCode && code !== 200) ||
    (obj !== null && obj.success === false)
  if (failed) {
    throw new Error(
      buildErrorMessage(resp.status, json, text, options.action),
    )
  }
  return json as T
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function pickNumber(
  row: Record<string, unknown>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const n = toFiniteNumber(row[key])
    if (n !== undefined) return n
  }
  return undefined
}

function pickString(
  row: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}

function toTimeValue(value: unknown): number | string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return null
}

function normalizeBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    return s === 'true' || s === '1' || s === 'yes'
  }
  return false
}

function normalizeOptionalBool(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined
  return normalizeBool(value)
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

/* ------------------------------------------------------------------ */
/* A6 空间菜单 / 空间信息                                               */
/* ------------------------------------------------------------------ */

export interface DiskSpaceMenuItem {
  id: string
  code: string
  name: string
  icon?: string
  iconHover?: string | null
  canShow?: boolean
  showDivider?: boolean
  isNav?: boolean
  isRoot?: boolean
  pageUrl?: string
  sort?: number
  /** 原版部分空间把子项放在 childItems，这里统一归一为 children（保留原始字段） */
  children?: DiskSpaceMenuItem[]
  [key: string]: unknown
}

export interface DiskSpaceInfo {
  id?: string
  rootId?: string
  code?: string
  name?: string
  type?: string
  permissions?: Record<string, boolean>
  children?: DiskSpaceInfo[]
  [key: string]: unknown
}

function normalizeSpaceMenuItem(raw: unknown): DiskSpaceMenuItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id =
    r.id !== undefined && r.id !== null
      ? String(r.id)
      : r.spaceId !== undefined && r.spaceId !== null
        ? String(r.spaceId)
        : ''
  const code =
    typeof r.code === 'string'
      ? r.code
      : r.code !== undefined && r.code !== null
        ? String(r.code)
        : ''
  const name =
    pickString(r, ['name', 'title', 'label']) || code || id || '未命名'
  const icon = pickString(r, ['icon'])
  const pageUrl = pickString(r, ['pageUrl'])
  const rawChildren = Array.isArray(r.children)
    ? r.children
    : Array.isArray(r.childItems)
      ? r.childItems
      : undefined
  const children = rawChildren
    ? rawChildren
        .map(normalizeSpaceMenuItem)
        .filter((item): item is DiskSpaceMenuItem => !!item)
    : undefined
  const canShow = normalizeOptionalBool(r.canShow)
  const showDivider = normalizeOptionalBool(r.showDivider)
  const isNav = normalizeOptionalBool(r.isNav)
  const isRoot = normalizeOptionalBool(r.isRoot)
  const sort = pickNumber(r, ['sort', 'order', 'sortOrder'])
  const item: DiskSpaceMenuItem = {
    ...r,
    id,
    code,
    name,
  }
  if (icon) item.icon = icon
  if (pageUrl) item.pageUrl = pageUrl
  if (canShow !== undefined) item.canShow = canShow
  if (showDivider !== undefined) item.showDivider = showDivider
  if (isNav !== undefined) item.isNav = isNav
  if (isRoot !== undefined) item.isRoot = isRoot
  if (sort !== undefined) item.sort = sort
  if (children) item.children = children
  return item
}

/**
 * 规范化 `/v1/space/menu` 的 data：原版多数按数组处理，个别分支兼容
 * `{ listInfo: [...] }` 之类的包装对象；同时保留原始字段，便于集成方读取
 * 官方菜单顺序、名称、可见性（canShow）与自定义页面地址（pageUrl）。
 */
export function normalizeSpaceMenu(data: unknown): DiskSpaceMenuItem[] {
  let rows: unknown[] = []
  if (Array.isArray(data)) {
    rows = data
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    const candidate =
      obj.listInfo ??
      obj.items ??
      obj.list ??
      obj.menus ??
      obj.navigators ??
      obj.data
    if (Array.isArray(candidate)) rows = candidate
  }
  return rows
    .map(normalizeSpaceMenuItem)
    .filter((item): item is DiskSpaceMenuItem => !!item)
}

/**
 * 获取空间菜单（原版 getSpaceMenu：GET /v1/space/menu）。
 * 返回规范化后的菜单项列表（每项保留服务端原始字段）。
 */
export async function getSpaceMenu(): Promise<DiskSpaceMenuItem[]> {
  const json = await requestJson<Record<string, unknown>>({
    method: 'GET',
    base: 'pan',
    path: '/v1/space/menu',
    action: '加载空间菜单',
  })
  return normalizeSpaceMenu(json?.data ?? json)
}

function normalizeSpaceInfo(data: unknown): DiskSpaceInfo {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const r = data as Record<string, unknown>
  const info: DiskSpaceInfo = { ...r }
  const id = pickString(r, ['id', 'spaceId'])
  const rootId = pickString(r, ['rootId', 'id'])
  const code = pickString(r, ['code', 'spaceCode'])
  const name = pickString(r, ['name', 'title'])
  const type = pickString(r, ['type', 'spaceType'])
  if (id) info.id = id
  if (rootId) info.rootId = rootId
  if (code) info.code = code
  if (name) info.name = name
  if (type) info.type = type
  if (r.permissions && typeof r.permissions === 'object' && !Array.isArray(r.permissions)) {
    info.permissions = { ...(r.permissions as Record<string, boolean>) }
  }
  if (Array.isArray(r.children)) {
    info.children = r.children
      .map(normalizeSpaceInfo)
      .filter((child) => Object.keys(child).length > 0)
  }
  return info
}

/**
 * 获取空间信息（原版 getSpaceInfo：GET /v1/space/{spaceId}/info）。
 * 原版个人空间会用空 spaceId 请求（`/v1/space//info`），这里保留该行为。
 */
export async function getSpaceInfo(spaceId: string): Promise<DiskSpaceInfo> {
  const id = String(spaceId ?? '').trim()
  const json = await requestJson<Record<string, unknown>>({
    method: 'GET',
    base: 'pan',
    path: `/v1/space/${encodeURIComponent(id)}/info`,
    action: '加载空间信息',
  })
  return normalizeSpaceInfo(json?.data)
}

/* ------------------------------------------------------------------ */
/* D7 本地打开 / D6 本地编辑（下载打开 + 自动回传监听）                  */
/* ------------------------------------------------------------------ */

export interface LocalOpenFileInput {
  id: string
  name: string
  /** 传 'D' 会直接报错：本地打开只支持单个文件 */
  type?: 'F' | 'D'
  /** 浏览「共享给我」等分享目录时传入，取下载地址要带分享头 */
  shareId?: string
  /** 文件所属云端目录 id（普通盘目录），本地编辑回传时作为目标目录 */
  dirId?: string
  /** 云端修改时间（可选，便于调用方传上下文） */
  updatedAt?: number
}

export interface LocalOpenProgress {
  received: number
  total?: number
}

export interface LocalOpenOptions {
  /** 取消信号；账号切换时也会中止并清理未完成文件 */
  signal?: AbortSignal
  /** 自定义单文件下载地址解析（团队文档等只认特定入口时使用） */
  resolveUrl?: (fileId: string) => Promise<string> | string
  onProgress?: (progress: LocalOpenProgress) => void
  /** 本地编辑自动回传成功回调 */
  onLocalEditSaved?: LocalEditWatchCallbacks['onSaved']
  /** 本地编辑自动回传失败回调（错误已脱敏） */
  onLocalEditError?: LocalEditWatchCallbacks['onError']
  /** 本地编辑监听状态变化回调 */
  onLocalEditStatus?: LocalEditWatchCallbacks['onStatus']
}

export interface LocalOpenResult {
  /** 已保存到本地的文件绝对路径 */
  path: string
  /** 文件所在本地目录（绝对路径，便于后续“打开所在文件夹”） */
  folder?: string
}

export interface LocalEditOpenResult extends LocalOpenResult {
  /** 是否已开启本地编辑自动回传监听（有 dirId 且非共享文件时为 true） */
  canUploadBack: boolean
  /** 已开启的监听 id（canUploadBack 为 true 时存在） */
  watchId?: string
  /** 不能自动回传的原因说明（canUploadBack 为 false 时存在） */
  reason?: string
}

/**
 * 缺少云端目录上下文（或共享文件）时的降级说明。
 * 正常情况下本地编辑会自动监听并回传；只有共享文件/未带 dirId 等缺少上下文时才降级为只下载打开。
 */
export const LOCAL_EDIT_NO_UPLOAD_REASON =
  '缺少文件所属云端目录信息，无法开启本地编辑自动回传；请在云盘目录中打开该文件后再编辑。'

function ensureActiveAccount(accountId: string, signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('操作已取消')
  if (authService.getCurrentUserId() !== accountId) {
    throw new Error('账号已切换，下载已取消')
  }
}

function localErrorText(error: unknown, fallback = '操作失败'): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : fallback
  return sanitizeText(message) || fallback
}

async function requestWithAuth(
  resolveUrl: () => Promise<string> | string,
  signal: AbortSignal,
  accountId: string,
): Promise<Response> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    ensureActiveAccount(accountId, signal)
    const url = await resolveUrl()
    ensureActiveAccount(accountId, signal)
    let response: Response
    try {
      // 不要带 Accept-Encoding：plugin-http 会按 fetch 规范丢掉该头，带了只会在控制台刷警告。
      response = await fetch(url, { signal })
    } catch (error) {
      if (signal.aborted) throw new Error('操作已取消')
      if (authService.getCurrentUserId() !== accountId) {
        throw new Error('账号已切换，下载已取消')
      }
      const message = chineseMessage(
        error instanceof Error ? error.message : String(error ?? ''),
      )
      throw new Error(message || '无法连接下载服务，请检查网络后重试')
    }
    if (response.status !== 401 || attempt === 2) return response
    await response.body?.cancel().catch(() => {})
    ensureActiveAccount(accountId, signal)
    if (!(await authService.refreshToken())) {
      throw new Error('登录已过期，请重新登录')
    }
    ensureActiveAccount(accountId, signal)
  }
  throw new Error('下载失败')
}

async function responseError(response: Response): Promise<string> {
  let detail = ''
  try {
    detail = sanitizeText(await response.text())
  } catch {
    /* 正文不可读时只报状态码 */
  }
  return detail ? `HTTP ${response.status}：${detail}` : `HTTP ${response.status}`
}

/**
 * 按候选地址依次尝试：自己的文件先旧 openapi stream，再 pan 签名地址；
 * 共享文件只认带分享头的签名接口。401 在 requestWithAuth 内刷新并重新取地址。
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
      if (signal.aborted || authService.getCurrentUserId() !== accountId) {
        throw error
      }
      const message = localErrorText(error, '')
      if (
        message.includes('登录已过期') ||
        message.includes('操作已取消') ||
        message.includes('账号已切换')
      ) {
        throw error
      }
      lastError = error
    }
  }
  throw new Error(localErrorText(lastError, '下载失败'))
}

function localDownloadCandidates(
  file: LocalOpenFileInput,
  options: LocalOpenOptions,
): Array<() => Promise<string> | string> {
  if (file.shareId) {
    return [() => sharedDownloadUrl(file.id, file.shareId!)]
  }
  if (options.resolveUrl) return [() => options.resolveUrl!(file.id)]
  return [
    () => diskClient.getDownloadUrl(file.id),
    () => downloadUrl(file.id),
  ]
}

function parentDir(filePath: string): string | undefined {
  const text = String(filePath || '')
  const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
  if (index < 0) return undefined
  if (index === 0) return text.slice(0, 1)
  return text.slice(0, index)
}

/**
 * 本地打开单个云盘文件（D7）：
 * 1. 通过现有 plugin-http + 下载候选地址流式保存到「下载目录/YX/本地打开」，
 *    复用 Rust `attachment_download_begin/chunk/commit/cancel`（自动处理安全文件名、
 *    同名不覆盖与临时文件清理）；
 * 2. 复用已注册的 Rust `attachment_download_open` 命令交给系统默认应用打开
 *    （plugin-opener 的 `opener:default` 权限未包含 `open_path`，前端 `openPath` 会被拦截）；
 * 3. 返回 `{ path, folder }`。目录或未登录/切号会给出中文错误。
 */
export async function openFileLocally(
  file: LocalOpenFileInput,
  options: LocalOpenOptions = {},
): Promise<LocalOpenResult> {
  const id = String(file?.id ?? '').trim()
  if (!id) throw new Error('缺少文件 ID')
  if (file?.type === 'D') throw new Error('仅支持本地打开文件，不支持目录')
  const name = String(file?.name ?? '').trim() || '文件'
  if (!authService.getAccessToken()) {
    throw new Error('未登录或登录已过期，请重新登录')
  }
  const accountId = authService.getCurrentUserId()
  const signal = options.signal ?? new AbortController().signal
  ensureActiveAccount(accountId, signal)

  const input: LocalOpenFileInput = { ...file, id, name }
  const response = await requestFirstOk(
    localDownloadCandidates(input, options),
    signal,
    accountId,
  )

  const length = response.headers.get('content-length')
  const total =
    length !== null &&
    !response.headers.get('content-encoding') &&
    Number.isFinite(Number(length)) &&
    Number(length) >= 0
      ? Number(length)
      : undefined
  const downloadId = crypto.randomUUID()
  let begun = false
  let committed = false
  try {
    ensureActiveAccount(accountId, signal)
    await invoke('attachment_download_begin', {
      id: downloadId,
      name,
      total: total ?? null,
      subdir: LOCAL_OPEN_SUBDIR,
    })
    begun = true
    let written = 0
    options.onProgress?.({ received: 0, total })
    await readResponse(response, signal, async (bytes) => {
      ensureActiveAccount(accountId, signal)
      written = await invoke<number>('attachment_download_chunk', bytes, {
        headers: {
          'x-download-id': downloadId,
          'x-download-offset': String(written),
        },
      })
      ensureActiveAccount(accountId, signal)
      options.onProgress?.({ received: written, total })
    })
    ensureActiveAccount(accountId, signal)
    const saved = await invoke<SavedDownload>('attachment_download_commit', {
      id: downloadId,
    })
    committed = true
    ensureActiveAccount(accountId, signal)
    try {
      await invoke('attachment_download_open', { id: saved.id || downloadId })
    } catch (error) {
      throw new Error(
        `文件已保存，但无法用系统默认应用打开（可在「下载目录/YX/${LOCAL_OPEN_SUBDIR}」中手动打开）：${localErrorText(error, '打开失败')}`,
      )
    }
    return {
      path: saved.path,
      folder: parentDir(saved.path),
    }
  } catch (error) {
    if (begun && !committed) {
      await invoke('attachment_download_cancel', { id: downloadId }).catch(
        () => {},
      )
    }
    throw new Error(localErrorText(error, '下载失败'))
  } finally {
    if (response.body && !response.body.locked) {
      await response.body.cancel().catch(() => {})
    }
  }
}

/**
 * 本地编辑（D6）：先下载并在本地打开，再启动监听自动回传。
 * - 普通盘目录（file.dirId 非空且非共享文件）：启动 startLocalEditWatch，返回
 *   `{ canUploadBack: true, watchId }`；本地保存后通过「上传临时名→删除旧文件→重命名回原名」
 *   回传，旧云端文件进入回收站（新文件 id 会变化）。
 * - 共享文件或缺少 dirId：仍下载并打开，返回 `canUploadBack: false` 与明确原因。
 */
export async function openFileForLocalEdit(
  file: LocalOpenFileInput,
  options: LocalOpenOptions = {},
): Promise<LocalEditOpenResult> {
  const opened = await openFileLocally(file, options)
  const name = String(file?.name ?? '').trim() || '文件'
  if (file?.shareId) {
    return {
      ...opened,
      canUploadBack: false,
      reason: '共享文件不支持本地编辑自动回传；请先转存到自己的云盘目录后再编辑。',
    }
  }
  const dirId = String(file?.dirId ?? '').trim()
  if (!dirId) {
    return { ...opened, canUploadBack: false, reason: LOCAL_EDIT_NO_UPLOAD_REASON }
  }
  const accountId = authService.getCurrentUserId()
  if (!accountId || !authService.getAccessToken()) {
    return {
      ...opened,
      canUploadBack: false,
      reason: '未登录或登录已过期，无法开启本地编辑自动回传。',
    }
  }
  try {
    const watch = startLocalEditWatch(
      {
        fileId: String(file.id).trim(),
        name,
        dirId,
        path: opened.path,
        updatedAt: file.updatedAt,
        accountId,
      },
      {
        onSaved: options.onLocalEditSaved,
        onError: options.onLocalEditError,
        onStatus: options.onLocalEditStatus,
      },
    )
    return { ...opened, canUploadBack: true, watchId: watch.watchId }
  } catch (error) {
    return {
      ...opened,
      canUploadBack: false,
      reason: `开启本地编辑监听失败：${localErrorText(error, '未知错误')}`,
    }
  }
}

/* ------------------------------------------------------------------ */
/* F4 知识化                                                           */
/* ------------------------------------------------------------------ */

export interface VectorizeFileItem {
  id: string
  type: string
}

export interface VectorizeOptions {
  /** 是否遍历子目录，默认 true */
  traverseSubfolder?: boolean
  /** 原版：文件为 1，目录空间为 2；默认 1 */
  type?: number
}

/** 原版成功回调把响应本身当数组；这里兼容数组或对象包装 */
export type VectorizeResult = unknown[] | Record<string, unknown>

/**
 * 添加文件/目录到 AI 知识库（原版 vectorizedFile：POST {ragExtendUri}/pan/vectorized/vectorized）。
 * 请求体：`{ traverseSubfolder: true, itemList: [{ id, type }], ownerId, type: 1 }`。
 * 未配置 `ragExtendUri` 时抛出明确中文错误；返回兼容数组/对象。
 */
export async function vectorizeFiles(
  items: Array<{ id: string; type: string }>,
  ownerId: string,
  options: VectorizeOptions = {},
): Promise<VectorizeResult> {
  const owner = String(ownerId ?? '').trim()
  if (!owner) throw new Error('缺少知识库归属用户（ownerId）')
  const list: VectorizeFileItem[] = []
  for (const item of Array.isArray(items) ? items : []) {
    const id = String(item?.id ?? '').trim()
    const type = String(item?.type ?? '').trim()
    if (!id || !type) {
      throw new Error('知识化条目缺少 id 或 type')
    }
    list.push({ id, type })
  }
  if (!list.length) throw new Error('请选择要知识化的文件或目录')
  const type =
    typeof options.type === 'number' && Number.isFinite(options.type)
      ? options.type
      : 1
  const body = {
    traverseSubfolder: options.traverseSubfolder !== false,
    itemList: list,
    ownerId: owner,
    type,
  }
  const json = await requestJson<unknown>({
    method: 'POST',
    base: 'rag',
    path: '/pan/vectorized/vectorized',
    body,
    action: '添加知识库',
  })
  if (Array.isArray(json)) return json
  if (json && typeof json === 'object') {
    const obj = json as Record<string, unknown>
    if ('data' in obj) {
      const data = obj.data
      if (Array.isArray(data)) return data
      if (data && typeof data === 'object') {
        return data as Record<string, unknown>
      }
    }
    if (
      ('message' in obj || 'msg' in obj) &&
      !('data' in obj) &&
      !('code' in obj)
    ) {
      const message = chineseMessage(obj.message ?? obj.msg)
      if (message) throw new Error(`添加知识库失败：${message}`)
    }
    return obj
  }
  throw new Error('知识化服务返回了无法识别的响应')
}

/* ------------------------------------------------------------------ */
/* F5 文件隔离区                                                       */
/* ------------------------------------------------------------------ */

export interface DiskIsolateItem {
  /** 隔离记录 id（原版删除/撤回删除提交的 isolateId） */
  isolateId: string
  id: string
  fileName: string
  filePath: string
  /** 敏感词/病毒等隔离原因（原版字段 reason） */
  reason?: string
  /** 隔离时间（原版字段 scanTime） */
  scanTime: number | string | null
  size?: number
  sizeText?: string
  /** 文件类型/后缀（字段待联调，按常见别名归一） */
  type?: string
  status?: string | number
  statusText?: string
  deleted: boolean
  scanType?: number | string
  [key: string]: unknown
}

export interface IsolateListOptions {
  /** 原版：1 = 敏感词隔离，0 = 病毒文件隔离；默认 1 */
  scanType?: number
  limit?: number
  offset?: number
}

export interface IsolateListResult {
  items: DiskIsolateItem[]
  total: number
  scanType: number
  limit: number
  offset: number
}

export type IsolateIdPayload =
  | string
  | number
  | { isolateId?: string | number; id?: string | number }

function normalizeIsolateItem(row: unknown): DiskIsolateItem | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const r = row as Record<string, unknown>
  const isolateId =
    pickString(r, ['isolateId', 'isolateID', 'id']) || ''
  if (!isolateId) return null
  const fileName =
    pickString(r, ['fileName', 'filename', 'name', 'resourceName']) ||
    '未命名文件'
  const filePath =
    pickString(r, ['filePath', 'filepath', 'path', 'originPath', 'dirPath']) ||
    ''
  const reason = pickString(r, [
    'reason',
    'sensitiveWord',
    'sensitiveWords',
    'virusName',
    'description',
    'remark',
  ])
  const statusRaw = r.status ?? r.state ?? r.isolateStatus ?? r.deleteStatus
  const status =
    typeof statusRaw === 'string' || typeof statusRaw === 'number'
      ? statusRaw
      : undefined
  const statusText = pickString(r, [
    'statusText',
    'statusName',
    'stateName',
    'isolateStatusName',
    'deleteStatusName',
  ])
  const statusDeleted =
    typeof status === 'string' && /deleted|已删除|待撤回/i.test(status)
  const deleted =
    normalizeBool(r.deleted ?? r.isDeleted) ||
    /已删除|待撤回/.test(statusText || '') ||
    statusDeleted
  const size = pickNumber(r, ['size', 'fileSize', 'length'])
  const sizeText = pickString(r, ['sizeText', 'fileSizeText', 'sizeDesc'])
  const type = pickString(r, [
    'type',
    'fileType',
    'resourceType',
    'extension',
    'ext',
  ])
  const scanTypeRaw = r.scanType
  const scanType =
    typeof scanTypeRaw === 'string' || typeof scanTypeRaw === 'number'
      ? scanTypeRaw
      : undefined
  const item: DiskIsolateItem = {
    ...r,
    isolateId,
    id: isolateId,
    fileName,
    filePath,
    scanTime: toTimeValue(
      r.scanTime ??
        r.isolateTime ??
        r.isolatedAt ??
        r.createdAt ??
        r.createTime ??
        r.createAt ??
        r.time ??
        r.updatedAt,
    ),
    deleted,
  }
  if (reason) item.reason = reason
  if (size !== undefined) item.size = size
  if (sizeText) item.sizeText = sizeText
  if (type) item.type = type
  if (status !== undefined) item.status = status
  if (statusText) item.statusText = statusText
  if (scanType !== undefined) item.scanType = scanType
  return item
}

/**
 * 隔离区列表（原版 getIsolateList：GET {panSecurityUri}/v1/isolate/list）。
 * 原版成功回调直接拿到完整响应（`data` 为数组、`total` 在顶层），这里同时兼容
 * `data` 为 `{ list/items, total }` 的分页包装。
 */
export async function listIsolateItems(
  options: IsolateListOptions = {},
): Promise<IsolateListResult> {
  const scanType = clampInt(options.scanType ?? 1, 0, 1)
  const limit = clampInt(options.limit ?? 10, 1, 200)
  const offset = Math.max(0, Math.trunc(options.offset ?? 0) || 0)
  const json = await requestJson<any>({
    method: 'GET',
    base: 'security',
    path: '/v1/isolate/list',
    query: { scanType, limit, offset },
    action: '加载隔离区列表',
  })
  const top = json && typeof json === 'object' && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : {}
  const data = top.data
  let rows: unknown[] = []
  if (Array.isArray(json)) {
    rows = json
  } else if (Array.isArray(data)) {
    rows = data
  } else if (data && typeof data === 'object' && !Array.isArray(data)) {
    const dataObj = data as Record<string, unknown>
    const candidate =
      dataObj.list ?? dataObj.items ?? dataObj.records ?? dataObj.rows
    if (Array.isArray(candidate)) rows = candidate
  } else if (Array.isArray(top.list)) {
    rows = top.list as unknown[]
  }
  const items = rows
    .map(normalizeIsolateItem)
    .filter((item): item is DiskIsolateItem => !!item)
  const totalValue =
    pickNumber(top, ['total', 'totalCount', 'count']) ??
    (data && typeof data === 'object' && !Array.isArray(data)
      ? pickNumber(data as Record<string, unknown>, [
          'total',
          'totalCount',
          'count',
        ])
      : undefined) ??
    items.length
  return {
    items,
    total: totalValue,
    scanType,
    limit,
    offset,
  }
}

function resolveIsolateId(payload: IsolateIdPayload): string {
  let raw: unknown = payload
  if (payload && typeof payload === 'object') {
    raw = payload.isolateId ?? payload.id
  }
  const id =
    typeof raw === 'string' || typeof raw === 'number'
      ? String(raw).trim()
      : ''
  if (!id) throw new Error('缺少隔离项 ID（isolateId）')
  return id
}

/** 删除隔离项（原版 deleteIsolateItem：POST 表单 `isolateId`） */
export async function deleteIsolateItem(
  payload: IsolateIdPayload,
): Promise<unknown> {
  const isolateId = resolveIsolateId(payload)
  const json = await requestJson<Record<string, unknown>>({
    method: 'POST',
    base: 'security',
    path: '/v1/isolate/file/delete',
    form: { isolateId },
    action: '删除隔离项',
  })
  return json?.data
}

/** 撤回删除隔离项（原版 recallDeleteIsolateItem：POST 表单 `isolateId`） */
export async function recallDeleteIsolateItem(
  payload: IsolateIdPayload,
): Promise<unknown> {
  const isolateId = resolveIsolateId(payload)
  const json = await requestJson<Record<string, unknown>>({
    method: 'POST',
    base: 'security',
    path: '/v1/isolate/file/recalldelete',
    form: { isolateId },
    action: '撤回删除隔离项',
  })
  return json?.data
}

/* ------------------------------------------------------------------ */
/* F8 视频转码状态 / 预览地址                                           */
/* ------------------------------------------------------------------ */

export interface DiskVideoStatus {
  /** 原版：2 = 转换完成可播放；0/1 = 转换中 */
  status: number
  ready: boolean
  converting: boolean
  message?: string
  raw: Record<string, unknown>
  [key: string]: unknown
}

/**
 * 查询视频转换状态（原版 getVideoStatus：POST {panConvertUri}/v1/videos/status）。
 * 请求体 `{ fileId, toConvert: true }`；分享场景带 `xShareId` / `xShareSign`。
 */
export async function getVideoStatus(
  fileId: string,
  shareId?: string,
  shareSign?: string,
): Promise<DiskVideoStatus> {
  const id = String(fileId ?? '').trim()
  if (!id) throw new Error('缺少视频文件 ID')
  const headers: Record<string, string> = {}
  if (shareSign) headers.xShareSign = shareSign
  if (shareId) headers.xShareId = shareId
  const json = await requestJson<any>({
    method: 'POST',
    base: 'convert',
    path: '/v1/videos/status',
    body: { fileId: id, toConvert: true },
    headers,
    action: '查询视频转换状态',
  })
  const data =
    json && typeof json === 'object' && !Array.isArray(json)
      ? 'data' in json
        ? json.data
        : json
      : json
  const raw =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {}
  const statusRaw =
    typeof data === 'number'
      ? data
      : raw.status ?? raw.videoStatus ?? raw.convertStatus
  const statusNum = Number(statusRaw)
  const status = Number.isFinite(statusNum) ? statusNum : 0
  const message = pickString(raw, [
    'message',
    'msg',
    'statusText',
    'statusName',
  ])
  return {
    ...raw,
    status,
    ready: status === 2,
    converting: status === 0 || status === 1,
    ...(message ? { message } : {}),
    raw,
  }
}

export interface VideoPreviewOptions {
  shareId?: string
  shareSign?: string
}

export interface VideoPreviewInfo {
  url: string
  /** 播放器/HLS 请求需要携带的请求头（原版 xhrSetup 同款） */
  headers: Record<string, string>
  requiresAuth: boolean
}

/**
 * 解析视频预览地址（原版 player.initPlayer）：`{panConvertUri}/v1/videos/{id}/content`。
 * 原版在 xhrSetup 里设置 `authorization: Bearer <token>`，分享时追加
 * `X-Share-Id` / `X-Share-Sign`。需先通过 getVideoStatus 确认 status === 2。
 */
export function resolveVideoPreview(
  fileId: string,
  options: VideoPreviewOptions = {},
): VideoPreviewInfo {
  const id = String(fileId ?? '').trim()
  if (!id) throw new Error('缺少视频文件 ID')
  const base = resolveBase('convert')
  const headers: Record<string, string> = {}
  const token = authService.getAccessToken()
  if (token) headers.Authorization = 'Bearer ' + token
  if (options.shareId) headers['X-Share-Id'] = options.shareId
  if (options.shareSign) headers['X-Share-Sign'] = options.shareSign
  return {
    url: `${base}/v1/videos/${encodeURIComponent(id)}/content`,
    headers,
    requiresAuth: true,
  }
}

/* ------------------------------------------------------------------ */
/* E7 邮件发送分享链接（客户端替代）                                    */
/* ------------------------------------------------------------------ */

export interface ShareLinkComposeOptions {
  subject?: string
  shareUrl: string
  /** 分享提取码（可选） */
  password?: string
  /** 预填收件人（可选） */
  to?: string
}

/** 说明：旧 `/openapi/file/share/sendMail` 已退役，改为打开现有写信窗口由用户确认发送 */
export const SHARE_LINK_COMPOSE_NOTE =
  '旧 /openapi/file/share/sendMail 已退役，这里改为打开现有写信窗口并预填分享链接/提取码，由用户确认后自行发送。'

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 组装分享链接邮件 HTML 正文（链接与提取码均做 HTML 转义） */
export function buildShareLinkEmailHtml(
  shareUrl: string,
  password?: string,
): string {
  const url = String(shareUrl ?? '').trim()
  if (!url) throw new Error('缺少分享链接')
  const lines = [
    '<p>您好：</p>',
    '<p>现分享一份文件给您，请通过以下链接访问：</p>',
    `<p><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></p>`,
  ]
  const pwd = String(password ?? '').trim()
  if (pwd) {
    lines.push(`<p>提取码：<strong>${escapeHtml(pwd)}</strong></p>`)
  }
  lines.push('<p>如链接无法打开，请复制完整链接到浏览器访问。</p>')
  return lines.join('')
}

/**
 * 用现有写信窗口发送分享链接（E7 客户端替代）：
 * 读取 `loadAccount()` 当前邮箱账号，组装含分享链接/提取码的 HTML 正文，
 * 调用 `openComposeWindow` 预填并返回新窗口 label。不调用已退役的旧接口。
 */
export async function openShareLinkCompose(
  options: ShareLinkComposeOptions,
): Promise<string> {
  const shareUrl = String(options?.shareUrl ?? '').trim()
  if (!shareUrl) throw new Error('缺少分享链接')
  const account = loadAccount()
  if (!account) {
    throw new Error('还没有配置邮箱账号，无法写信分享；请先在邮件中完成账号设置')
  }
  const body = buildShareLinkEmailHtml(shareUrl, options.password)
  const subject = String(options.subject ?? '').trim() || '文件分享'
  const seed: ComposeSeed = {
    title: '分享文件',
    account,
    signatureHtml: loadSignatureHtml(account.email),
    draftId: '',
    to: String(options.to ?? '').trim(),
    cc: '',
    bcc: '',
    subject,
    body,
    html: true,
    attachments: [],
    inReplyTo: '',
    references: [],
    savedHint: '',
  }
  return openComposeWindow(seed)
}
