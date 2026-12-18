/**
 * 云盘分享增强接口（W4：E2/E4/E6/E8）。
 *
 * 原版证据（`link-module-document.umd.min.js`）：
 *   - 批量创建  POST {panServerUri}/v1/share/batch/create
 *               请求体与 /v1/share/create 同构（type/shareResources/days/previewLimit/
 *               downloadLimit/operationPerm/principalPermissions/expireDate/password/isForward）；
 *               `data` 为分享结果数组（每项含 id/resourceId/title/size/href/password…）。
 *   - 资源列表  GET  {panServerUri}/v1/share/resources?shareId=
 *               请求头 xShareId（全局拦截器再补 x-share-id）。
 *   - 打开分享页 GET {panServerUri}/v1/sharePage/{shareId}/open
 *               原版用 GET 传 JSON `{password}` 作为 data（jQuery 会拼到 query），并带
 *               xShareId / xShareUserId；Tauri Request 不允许 GET body，这里改用 query。
 *   - 转存      POST {panServerUri}/v1/share/transfer
 *               请求体 {shareLinkId, shareResources, whole, targetDirId}，请求头 xShareId。
 *   - 保存      POST {panServerUri}/v1/share/save（原版模块只登记了地址、未封装调用；
 *               按转存同构载荷实现：{shareLinkId, shareResources, targetDirId[, whole]}）。
 *
 * 注意：bundle 里的 `folderListInMyShare` / `fileListInMyShare` 只是右键菜单配置数组，
 * 不是接口路径；分享目录内的子项列表仍走 `/v1/directories/{dirId}/items`（原版
 * `fileList` 对「我的共享」不带头、对「共享给我」带 xShareId）。详见 listMyShareChildren。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'
import {
  createShare,
  listDir,
  listSharedDir,
  type PanDiskItem,
  type PanShareInput,
  type PanShareLinkInfo,
  type PanShareResource,
  type PanShareType,
} from './disk-pan'

function base(): string {
  const b = String(getServerPaths().panServerUri || '').replace(/\/+$/, '')
  if (!b) throw new Error('缺少 panServerUri')
  return b
}

function withToken(path: string): string {
  const token = authService.getAccessToken()
  return (
    base() +
    path +
    (path.includes('?') ? '&' : '?') +
    'access_token=' +
    encodeURIComponent(token)
  )
}

/** 统一把云盘业务错误/HTTP 错误转成可读中文提示 */
function panErrorMessage(status: number, json: any, text: string): string {
  const raw = String((json && (json.message || json.error || json.err)) || '').trim()
  const code = json ? Number(json.code) : NaN
  if (code === 401 || status === 401) return '登录已过期，请先重新登录'
  if (code === 403 || status === 403) return '没有权限执行该操作'
  if (code === 404 || status === 404) return '资源不存在或已被删除'
  if (code === 45111001 || /insufficient operation permission/i.test(raw)) {
    return '没有操作权限'
  }
  if (/login|未登录|请先登录|not\s*logged/i.test(raw)) {
    return '请先登录后再进行此操作'
  }
  if (/parameter parsing failed|params?\.?invalid/i.test(raw)) {
    return '请求参数不正确，请稍后重试'
  }
  if (/密码|password|提取码/i.test(raw) && /错|error|invalid|fail/i.test(raw)) {
    return raw || '提取码不正确'
  }
  if (raw) return raw
  if (status >= 500) return '云盘服务暂时不可用，请稍后重试'
  if (text) return `云盘请求失败（HTTP ${status}）：${text.slice(0, 120)}`
  return `云盘请求失败（HTTP ${status}）`
}

async function requestRaw(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<any> {
  const token = authService.getAccessToken()
  let resp: Awaited<ReturnType<typeof fetch>>
  try {
    resp = await fetch(withToken(path), {
      method,
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(headers || {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (err: any) {
    const msg = String(err?.message || err || '')
    throw new Error(
      /[\u4e00-\u9fa5]/.test(msg) ? msg : '无法连接云盘服务，请检查网络后重试',
    )
  }
  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应 */
  }
  if (!resp.ok || !json || Number(json.code) !== 200) {
    throw new Error(panErrorMessage(resp.status, json, text))
  }
  return json
}

function shareHeaders(shareId: string): Record<string, string> {
  return { 'x-share-id': shareId, xShareId: shareId }
}

export function normalizeResourceType(
  value: unknown,
  fallback: 'D' | 'F' = 'F',
): 'D' | 'F' {
  const v = String(value ?? '').trim().toUpperCase()
  if (v === 'D' || v === 'DIRECTORY' || v === 'DIR' || v === 'FOLDER') return 'D'
  if (v === 'F' || v === 'FILE') return 'F'
  return fallback
}

/* ============ 资源项类型与归一化 ============ */

export interface DiskShareResourceItem {
  /** 实际资源 id（原版分享内目录/文件均用 id 定位；缺省回退 resourceId） */
  id: string
  /** 转存/创建分享时提交的 resourceId（缺省回退 id） */
  resourceId: string
  name: string
  title: string
  type: 'D' | 'F'
  resourceType: 'D' | 'F'
  size?: number | null
  updatedAt?: number | string | null
  parentId?: string
  permissions?: Record<string, boolean>
  raw?: unknown
}

function normalizeShareResource(raw: any): DiskShareResourceItem | null {
  if (!raw || typeof raw !== 'object') return null
  const resourceId = String(
    raw.resourceId ?? raw.resource_id ?? raw.id ?? raw.fileId ?? raw.dirId ?? '',
  ).trim()
  const id = String(
    raw.id ?? raw.resourceId ?? raw.resource_id ?? raw.fileId ?? raw.dirId ?? '',
  ).trim()
  if (!id && !resourceId) return null
  const name = String(
    raw.name ?? raw.title ?? raw.fileName ?? raw.resourceName ?? '',
  )
  const type = normalizeResourceType(
    raw.resourceType ?? raw.type ?? (raw.isDir === true ? 'D' : undefined),
    'F',
  )
  return {
    id: id || resourceId,
    resourceId: resourceId || id,
    name: name || resourceId || id,
    title: String(raw.title ?? raw.name ?? name),
    type,
    resourceType: type,
    size: typeof raw.size === 'number' ? raw.size : null,
    updatedAt:
      raw.updatedAt ?? raw.updateTime ?? raw.updatedTime ?? raw.createdAt ?? null,
    parentId: raw.parentId ? String(raw.parentId) : undefined,
    permissions:
      raw.permissions && typeof raw.permissions === 'object'
        ? (raw.permissions as Record<string, boolean>)
        : undefined,
    raw,
  }
}

function toShareResource(it: PanDiskItem): DiskShareResourceItem | null {
  return normalizeShareResource({
    ...it,
    resourceId: it.id,
    resourceType: it.type,
  })
}

/* ============ E2 批量分享 ============ */

export interface DiskShareBatchResultItem extends PanShareLinkInfo {
  /** 分享 id */
  id?: string
  /** 对应资源 id */
  resourceId?: string
  resourceType?: 'D' | 'F'
  title?: string
  name?: string
  size?: number
  /** 原始响应项，便于兼容未列出的字段 */
  raw?: unknown
}

function normalizeShareLinkInfo(raw: any): DiskShareBatchResultItem | null {
  if (!raw || typeof raw !== 'object') return null
  const typeRaw = String(raw.type ?? raw.shareType ?? 'P').toUpperCase()
  const type: PanShareType =
    typeRaw === 'S' ? 'S' : typeRaw === 'K' ? 'K' : 'P'
  const href = raw.href ?? raw.url ?? raw.link ?? raw.shareUrl
  const password = raw.password
  const validity = raw.validity
  const expireDate = raw.expireDate ?? raw.expiredInfo
  const result: DiskShareBatchResultItem = {
    type,
    href: href ? String(href) : undefined,
    password: password ? String(password) : undefined,
    validity: typeof validity === 'number' ? validity : undefined,
    expireDate:
      typeof expireDate === 'number' || typeof expireDate === 'string'
        ? expireDate
        : undefined,
    id: raw.id != null ? String(raw.id) : raw.shareId != null ? String(raw.shareId) : undefined,
    resourceId:
      raw.resourceId != null ? String(raw.resourceId) : undefined,
    resourceType: raw.resourceType
      ? normalizeResourceType(raw.resourceType)
      : undefined,
    title: raw.title != null ? String(raw.title) : undefined,
    name: raw.name != null ? String(raw.name) : undefined,
    size: typeof raw.size === 'number' ? raw.size : undefined,
    raw,
  }
  return result
}

function shareBody(input: PanShareInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: input.type,
    shareResources: input.resources,
    days: input.days,
    previewLimit: input.previewLimit,
    downloadLimit: input.downloadLimit,
    operationPerm: input.operationPerm,
  }
  if (input.principals && input.principals.length) {
    body.principalPermissions = input.principals.map((p) => ({
      id: p.id,
      code: p.code,
    }))
  }
  if (input.expireDate) body.expireDate = input.expireDate
  if (input.password) body.password = input.password
  if (input.isForward !== undefined) body.isForward = input.isForward
  return body
}

function normalizeShareBatchResponse(data: any): DiskShareBatchResultItem[] {
  let rows: any[] = []
  if (Array.isArray(data)) {
    rows = data
  } else if (data && typeof data === 'object') {
    if (Array.isArray(data.list)) rows = data.list
    else if (Array.isArray(data.shares)) rows = data.shares
    else if (Array.isArray(data.resources)) rows = data.resources
    else if (Array.isArray(data.links)) rows = data.links
    else rows = [data]
  }
  return rows
    .map(normalizeShareLinkInfo)
    .filter((item): item is DiskShareBatchResultItem => !!item)
}

/**
 * 批量创建分享（POST /v1/share/batch/create）。
 * 请求体与 createShare 同构，`shareResources` 传多个资源。
 * 原版响应 `data` 是数组，每项一条分享结果；这里兼容对象/嵌套数组并归一化。
 */
export async function createShareBatch(
  input: PanShareInput,
): Promise<DiskShareBatchResultItem[]> {
  if (!input.resources || !input.resources.length) {
    throw new Error('请选择要分享的文件或目录')
  }
  const json = await requestRaw(
    'POST',
    '/v1/share/batch/create',
    shareBody(input),
  )
  return normalizeShareBatchResponse(json.data)
}

function isEndpointUnavailable(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '')
  return /HTTP\s*(404|405|501)|not\s*found|接口.*(不存在|不支持|未开放)|unsupported/i.test(
    msg,
  )
}

/**
 * 批量分享兼容方案：批量接口 404/405/不支持时，退化为逐条调用
 * `/v1/share/create`（每条资源单独生成一个分享）。仅对“端点不可用”类错误回退，
 * 参数/权限/网络错误原样抛出。
 */
export async function createShareBatchCompat(
  input: PanShareInput,
): Promise<DiskShareBatchResultItem[]> {
  try {
    const list = await createShareBatch(input)
    if (list.length) return list
  } catch (err) {
    if (!isEndpointUnavailable(err)) throw err
  }
  const out: DiskShareBatchResultItem[] = []
  for (const res of input.resources) {
    const info = await createShare({ ...input, resources: [res] })
    const normalized = normalizeShareLinkInfo({
      ...info,
      resourceId: res.resourceId,
      resourceType: res.resourceType,
    })
    if (normalized) out.push(normalized)
  }
  return out
}

/* ============ E4/E6 分享资源列表与子项 ============ */

/**
 * 分享内资源列表：GET /v1/share/resources?shareId=
 * 原版带 xShareId 请求头（全局拦截器同时补 x-share-id），返回 data 数组。
 */
export async function listShareResources(
  shareId: string,
): Promise<DiskShareResourceItem[]> {
  const id = String(shareId || '').trim()
  if (!id) throw new Error('缺少分享 ID')
  const q = new URLSearchParams({ shareId: id })
  const json = await requestRaw(
    'GET',
    `/v1/share/resources?${q.toString()}`,
    undefined,
    shareHeaders(id),
  )
  const data = json.data
  let rows: any[] = []
  if (Array.isArray(data)) rows = data
  else if (data && typeof data === 'object') {
    if (Array.isArray(data.list)) rows = data.list
    else if (Array.isArray(data.resources)) rows = data.resources
    else if (Array.isArray(data.items)) rows = data.items
    else if (Array.isArray(data.data)) rows = data.data
  }
  return rows
    .map(normalizeShareResource)
    .filter((item): item is DiskShareResourceItem => !!item)
}

/**
 * 列出分享内的子项。
 *
 * 原版 bundle 中 `folderListInMyShare` / `fileListInMyShare` 只是右键菜单数组，
 * 并没有同名接口。实际行为：
 *   - 不传 resourceId：调 `/v1/share/resources?shareId=` 拿分享根资源；
 *   - 目录子项：调 `/v1/directories/{dirId}/items`（原版 fileList），
 *     其中 `way=1`（我的共享）不带分享头、`way=2`（共享给我/外链）带 xShareId；
 *   - 文件：从根资源里按 resourceId 过滤出该文件项。
 * `way` 为可选第 4 参数，缺省按需要分享头处理（listSharedDir）。
 */
export async function listMyShareChildren(
  shareId: string,
  resourceId?: string,
  resourceType?: 'D' | 'F' | string,
  way?: 1 | 2,
): Promise<DiskShareResourceItem[]> {
  const id = String(shareId || '').trim()
  if (!id) throw new Error('缺少分享 ID')
  const rid = String(resourceId || '').trim()
  if (!rid) return listShareResources(id)
  const type = normalizeResourceType(resourceType, 'D')
  if (type === 'D') {
    const items: PanDiskItem[] =
      way === 1 ? await listDir(rid) : await listSharedDir(rid, id)
    return items
      .map(toShareResource)
      .filter((item): item is DiskShareResourceItem => !!item)
  }
  const all = await listShareResources(id)
  return all.filter(
    (item) => item.resourceId === rid || item.id === rid,
  )
}

/* ============ E6 转存（目标目录 / 部分资源） ============ */

export interface DiskTransferResult {
  /** 原版 status=9 表示立即完成，其余配合 taskId 轮询 copyProgress */
  status: number
  taskId: string
  done: boolean
  raw: unknown
}

function normalizeTransferResult(data: any): DiskTransferResult {
  if (data && typeof data === 'object') {
    const statusNum = Number((data as any).status)
    const taskId = String(
      (data as any).taskId ?? (data as any).id ?? '',
    ).trim()
    const hasStatus = Number.isFinite(statusNum)
    if (hasStatus || taskId) {
      const status = hasStatus ? statusNum : 0
      return {
        status,
        taskId,
        done: status === 9 || (!taskId && (data as any).success !== false),
        raw: data,
      }
    }
  }
  return { status: 9, taskId: '', done: true, raw: data }
}

function normalizeShareResources(
  resources: Array<PanShareResource | DiskShareResourceItem>,
): PanShareResource[] {
  const out: PanShareResource[] = []
  const seen = new Set<string>()
  for (const raw of resources || []) {
    const r = raw as any
    const resourceId = String(r?.resourceId ?? r?.id ?? '').trim()
    if (!resourceId) continue
    const resourceType = normalizeResourceType(
      r?.resourceType ?? r?.type,
      'F',
    )
    const key = resourceType + ':' + resourceId
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ resourceId, resourceType })
  }
  return out
}

/**
 * 转存分享到指定目录，支持整体（whole=true）或部分资源（whole=false + shareResources）。
 * POST /v1/share/transfer，带 xShareId / x-share-id。
 */
export async function transferShareWithResources(
  shareId: string,
  targetDirId: string,
  resources: Array<PanShareResource | DiskShareResourceItem> = [],
  whole = true,
): Promise<DiskTransferResult> {
  const id = String(shareId || '').trim()
  if (!id) throw new Error('缺少分享 ID')
  const target = String(targetDirId || '').trim()
  if (!target) throw new Error('请选择目标目录')
  const shareResources = whole ? [] : normalizeShareResources(resources)
  if (!whole && !shareResources.length) {
    throw new Error('请选择要转存的资源')
  }
  const data = await requestRaw(
    'POST',
    '/v1/share/transfer',
    {
      shareLinkId: id,
      shareResources,
      whole,
      targetDirId: target,
    },
    shareHeaders(id),
  )
  return normalizeTransferResult(data)
}

/* ============ E4/E8 分享页与保存 ============ */

function siteBase(): string {
  let raw = ''
  try {
    raw = localStorage.getItem('diskSiteUrl') || ''
  } catch {
    raw = ''
  }
  return (raw || 'https://pan.bingolink.biz/').replace(/\/+$/, '')
}

/** 构造外链分享页地址（原版：{site}/pan/share/sharePage.html?shareId=） */
export function buildSharePageUrl(shareId: string): string {
  return (
    siteBase() +
    '/pan/share/sharePage.html?shareId=' +
    encodeURIComponent(String(shareId || '').trim())
  )
}

function looksLikeUrl(value: unknown): boolean {
  const v = String(value || '').trim()
  return /^https?:\/\//i.test(v) || /^\/[\w./-]+/.test(v)
}

export interface DiskShareOpenInfo {
  shareId: string
  id: string
  title: string
  name: string
  resourceId: string
  resourceType: 'D' | 'F'
  shareType?: PanShareType
  href: string
  /** 打开用的最终地址（优先服务端返回，其次按站点拼接） */
  url: string
  password?: string
  status?: number
  expireDate?: number | string | null
  expiredInfo?: string
  creatorName?: string
  resources: DiskShareResourceItem[]
  raw: unknown
}

function normalizeOpenShareInfo(
  data: any,
  shareId: string,
): DiskShareOpenInfo {
  const obj = data && typeof data === 'object' ? data : {}
  const rawUrl = typeof data === 'string' ? data : obj.href ?? obj.url ?? obj.shareUrl ?? obj.link
  const url =
    rawUrl && looksLikeUrl(rawUrl)
      ? String(rawUrl)
      : buildSharePageUrl(shareId)
  const typeRaw = String(obj.type ?? obj.shareType ?? 'P').toUpperCase()
  const shareType: PanShareType | undefined =
    typeRaw === 'S' ? 'S' : typeRaw === 'K' ? 'K' : typeRaw === 'P' ? 'P' : undefined
  const resources: DiskShareResourceItem[] = []
  for (const key of ['resources', 'shareResources', 'list', 'items']) {
    const arr = obj[key]
    if (!Array.isArray(arr)) continue
    for (const row of arr) {
      const item = normalizeShareResource(row)
      if (item) resources.push(item)
    }
    if (resources.length) break
  }
  return {
    shareId,
    id: String(obj.id ?? shareId),
    title: String(obj.title ?? obj.name ?? ''),
    name: String(obj.name ?? obj.title ?? ''),
    resourceId: String(obj.resourceId ?? ''),
    resourceType: normalizeResourceType(
      obj.resourceType ?? obj.type,
      'F',
    ),
    shareType,
    href: String(obj.href ?? url),
    url,
    password: obj.password ? String(obj.password) : undefined,
    status: typeof obj.status === 'number' ? obj.status : undefined,
    expireDate:
      typeof obj.expireDate === 'number' || typeof obj.expireDate === 'string'
        ? obj.expireDate
        : null,
    expiredInfo: obj.expiredInfo ? String(obj.expiredInfo) : undefined,
    creatorName: obj.creatorName ? String(obj.creatorName) : undefined,
    resources,
    raw: data,
  }
}

/**
 * 打开/校验分享页（GET /v1/sharePage/{shareId}/open）。
 *
 * 原版请求：GET，data 为 `{password}`（jQuery 会编码进 query），请求头
 * xShareId（全局补 x-share-id）和 xShareUserId（未带分享签名时）。
 * 返回 data 可能是分享详情（含 href/url、资源列表等）或地址字符串；这里统一归一化，
 * 未返回地址时按站点拼 sharePage.html?shareId=。
 */
export async function openSharePage(
  shareId: string,
  password?: string,
): Promise<DiskShareOpenInfo> {
  const id = String(shareId || '').trim()
  if (!id) throw new Error('缺少分享 ID')
  const q = new URLSearchParams()
  const pwd = String(password || '').trim()
  if (pwd) q.set('password', pwd)
  const headers: Record<string, string> = { ...shareHeaders(id) }
  const uid = String(authService.getCurrentUserId() || '').trim()
  if (uid) headers.xShareUserId = uid
  const path =
    `/v1/sharePage/${encodeURIComponent(id)}/open` +
    (q.toString() ? `?${q.toString()}` : '')
  const json = await requestRaw('GET', path, undefined, headers)
  return normalizeOpenShareInfo(json.data, id)
}

/**
 * 外链/匿名保存分享资源到我的盘（POST /v1/share/save）。
 * 载荷按转存接口同构：{shareLinkId, shareResources, targetDirId}；
 * 未指定资源时补 whole=true。若服务端要求登录会返回中文错误（见 panErrorMessage）。
 */
export async function saveShareResource(
  shareId: string,
  resources: Array<PanShareResource | DiskShareResourceItem> = [],
  targetDirId: string,
): Promise<DiskTransferResult> {
  const id = String(shareId || '').trim()
  if (!id) throw new Error('缺少分享 ID')
  const target = String(targetDirId || '').trim()
  if (!target) throw new Error('请选择保存目标目录')
  const shareResources = normalizeShareResources(resources)
  const body: Record<string, unknown> = {
    shareLinkId: id,
    shareResources,
    targetDirId: target,
  }
  if (!shareResources.length) body.whole = true
  const data = await requestRaw(
    'POST',
    '/v1/share/save',
    body,
    shareHeaders(id),
  )
  return normalizeTransferResult(data)
}
