/**
 * 云盘空间扩展接口（A3 最近使用 / A4 收藏 / F1 配额）。
 *
 * 接口形状均核对自原版 5.2.97 `link-module-document.umd.min.js`（静态证据，未用
 * 生产账号联调）：
 *
 * 最近使用（panLogsServerUri）：
 *   列表 POST /v1/recentuse                JSON { sortField, limit, page }
 *   删除 POST /v1/recentuse/delete         JSON { recentUseIdList: [...] }
 *   清空 GET  /v1/recentuse/remove
 *
 * 收藏（panServerUri）：
 *   收藏   POST /v1/collections/add             JSON { resourceId, resourceType, shareId, shareType, collectIds }
 *   取消   POST /v1/collections/cancel          JSON { resourceId, shareId, removeType, collectIds }
 *          removeType=1 取消整个收藏（collectIds 传 []）；removeType=0 仅从指定分组移除
 *   批量取消 POST /v1/collections/batch_cancel  JSON { collectListIds, collectId }
 *   列表   GET  /v1/collections/list?collectId=&page=&limit=&sortField=
 *   分组列表 POST /v1/collection_groups/list    JSON { resourceId, shareId }
 *   分组新建 POST /v1/collection_groups/create  JSON { name }
 *   分组删除 POST /v1/collection_groups/delete  原版用参数方式提交 collectId（见函数注释）
 *   分组改名 POST /v1/collection_groups/rename  JSON { id, name }
 *
 * 配额（panServerUri）：
 *   查询 GET  /v1/quota/{rootId}/query
 *   校准 GET  /v1/quota/{rootId}/calibration
 *   申请 POST /v1/quota/dilatation/apply        JSON { dirId, applyName, applyValue, remark, override }
 *   记录 GET  /v1/quota/apply/list?type=&offset=&limit=&isCount=
 *
 * 统一使用 `@tauri-apps/plugin-http` 的 fetch（禁止浏览器原生 fetch），同时带
 * Authorization Bearer 与 query `access_token`；401 时刷新 token 并重放一次。
 * 错误文案脱敏，不暴露 token 与完整请求地址。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'

/* ------------------------------------------------------------------ */
/* 通用请求与容错工具                                                   */
/* ------------------------------------------------------------------ */

type ApiBase = 'pan' | 'logs'

function resolveBase(base: ApiBase): string {
  if (base === 'logs') {
    const b = String(getServerPaths().panLogsServerUri || '')
      .trim()
      .replace(/\/+$/, '')
    if (!b) {
      throw new Error(
        '缺少 panLogsServerUri，无法访问最近使用；请重新登录以同步服务配置',
      )
    }
    return b
  }
  const b = String(getServerPaths().panServerUri || '')
    .trim()
    .replace(/\/+$/, '')
  if (!b) {
    throw new Error('缺少 panServerUri，无法访问云盘服务；请重新登录以同步服务配置')
  }
  return b
}

/** 错误文案脱敏：不暴露 token 与完整请求地址 */
function sanitizeErrorText(text: string): string {
  return String(text || '')
    .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[请求地址]')
    .trim()
    .slice(0, 200)
}

function buildErrorMessage(
  json: any,
  status: number,
  text: string,
  action: string,
): string {
  const code =
    json && typeof json === 'object' && !Array.isArray(json)
      ? Number(json.code)
      : NaN
  if (code === 401 || status === 401) return '登录状态已过期，请重新登录'
  if (code === 403 || status === 403) return '没有权限执行该操作'
  if (code === 404 || status === 404) return '接口不可用或资源已不存在'
  const serverMsg =
    json && typeof json === 'object' && !Array.isArray(json)
      ? json.message || json.msg || json.err || json.error || json.error_description
      : ''
  if (serverMsg) return `${action}失败：${sanitizeErrorText(String(serverMsg))}`
  if (status >= 500) {
    return `${action}失败：服务暂时不可用（HTTP ${status}），请稍后重试`
  }
  if (Number.isFinite(code) && code !== 200) {
    return `${action}失败（错误码 ${code}）`
  }
  const snippet = sanitizeErrorText(text)
  return snippet
    ? `${action}失败（HTTP ${status}）：${snippet.slice(0, 80)}`
    : `${action}失败（HTTP ${status}）`
}

interface RequestOptions {
  method: 'GET' | 'POST'
  base: ApiBase
  path: string
  /** 以 JSON 提交的请求体 */
  body?: Record<string, unknown>
  /** 非 JSON 的原始字符串请求体（例如表单） */
  rawBody?: string
  contentType?: string
  action: string
  retried?: boolean
}

async function requestRaw(options: RequestOptions): Promise<any> {
  const token = authService.getAccessToken()
  if (!token) throw new Error('未登录或登录已过期，请重新登录')
  const base = resolveBase(options.base)
  const sep = options.path.includes('?') ? '&' : '?'
  const url =
    base + options.path + sep + 'access_token=' + encodeURIComponent(token)

  const headers: Record<string, string> = {
    Authorization: 'Bearer ' + token,
  }
  let body: string | undefined
  if (options.rawBody !== undefined) {
    body = options.rawBody
    headers['Content-Type'] =
      options.contentType || 'application/x-www-form-urlencoded;charset=UTF-8'
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body)
    headers['Content-Type'] = 'application/json'
  }

  let resp: Awaited<ReturnType<typeof fetch>>
  try {
    resp = await fetch(url, { method: options.method, headers, body })
  } catch (err: any) {
    const msg = String(err?.message || err || '')
    throw new Error(
      /[\u4e00-\u9fa5]/.test(msg)
        ? msg
        : `${options.action}失败：无法连接服务，请检查网络后重试`,
    )
  }

  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应，在下方按错误处理 */
  }

  if (resp.status === 401 && !options.retried) {
    const fresh = await authService.refreshToken()
    if (fresh) return requestRaw({ ...options, retried: true })
  }

  const isObject =
    json !== null && typeof json === 'object' && !Array.isArray(json)
  const code = isObject ? Number(json.code) : NaN
  const hasCode = isObject && 'code' in json
  const failed =
    !resp.ok ||
    json === null ||
    (hasCode && code !== 200) ||
    (isObject && json.success === false)
  if (failed) {
    throw new Error(buildErrorMessage(json, resp.status, text, options.action))
  }
  return json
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

function normalizePermissions(
  value: unknown,
): Record<string, boolean> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return { ...(value as Record<string, boolean>) }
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

function normalizeIdList(values: unknown): string[] {
  const list = Array.isArray(values) ? values : [values]
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const id =
      typeof raw === 'string' || typeof raw === 'number'
        ? String(raw).trim()
        : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

interface ExtractedList {
  rows: any[]
  total?: number
}

/** 兼容 data 为数组或 { list/records/items, total } 两种分页响应形状 */
function extractList(json: any): ExtractedList {
  const data = json && typeof json === 'object' ? json.data : undefined
  let rows: any[] = []
  let total: number | undefined
  if (Array.isArray(data)) {
    rows = data
  } else if (data && typeof data === 'object') {
    const candidate =
      (data as any).list ??
      (data as any).records ??
      (data as any).items ??
      (data as any).rows ??
      (data as any).content ??
      (data as any).data
    if (Array.isArray(candidate)) rows = candidate
    total = pickNumber(data as Record<string, unknown>, [
      'total',
      'count',
      'totalCount',
      'totalElements',
    ])
  }
  if (total === undefined && json && typeof json === 'object') {
    total = pickNumber(json as Record<string, unknown>, [
      'total',
      'count',
      'totalCount',
    ])
  }
  return { rows, total }
}

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(100, n))
}

/* ------------------------------------------------------------------ */
/* A3 最近使用                                                         */
/* ------------------------------------------------------------------ */

export interface RecentUseItem {
  /** 最近使用记录 id（原版字段名 recentuseId），删除记录时使用 */
  recentUseId: string
  /** 资源 id（文件/目录 id） */
  id: string
  name: string
  type: 'D' | 'F'
  /** 所在位置路径（原版展示 path） */
  path: string
  /** 最近使用时间（原版字段 operateAt） */
  operateAt: number | string | null
  updatedAt: number | string | null
  createdAt: number | string | null
  size?: number
  extension?: string
  updatorBy?: string
  creatorBy?: string
  shareId?: string
  shareType?: string
  deleted: boolean
  permissions?: Record<string, boolean>
}

export interface RecentUseListOptions {
  /**
   * 原版排序取值：operateAt_desc / operateAt_asc / fileName_desc / fileName_asc
   * 默认 operateAt_desc（最近使用时间新→旧）
   */
  sortField?: string
  limit?: number
  page?: number
}

export interface RecentUseListResult {
  items: RecentUseItem[]
  total: number
  page: number
  limit: number
}

function normalizeRecentType(value: unknown): 'D' | 'F' {
  const t = String(value ?? '').trim().toUpperCase()
  if (t === 'D' || t === 'DIR' || t === 'DIRECTORY' || t === 'FOLDER') return 'D'
  return 'F'
}

function normalizeRecentItem(row: any): RecentUseItem | null {
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const resourceId = pickString(r, ['id', 'resourceId', 'fileId']) || ''
  const recentUseId =
    pickString(r, ['recentuseId', 'recentUseId', 'recentUseID', 'recordId']) ||
    // 待联调：极少数响应可能不带 recentuseId，退回资源 id 仅用于展示/兜底
    resourceId
  if (!recentUseId && !resourceId) return null
  const name = pickString(r, ['name', 'fileName', 'resourceName']) || '未命名'
  const rawType = normalizeRecentType(r.type ?? r.resourceType)
  const extension =
    pickString(r, ['extension', 'fileExt', 'ext']) ||
    (rawType === 'F' && name.includes('.')
      ? name.split('.').pop()?.toLowerCase()
      : undefined)
  return {
    recentUseId,
    id: resourceId || recentUseId,
    name,
    type: rawType,
    path: pickString(r, ['path', 'location', 'dirPath', 'parentPath', 'originPath']) || '',
    operateAt: toTimeValue(
      r.operateAt ?? r.operateTime ?? r.recentAt ?? r.lastOperateAt ?? r.updatedAt,
    ),
    updatedAt: toTimeValue(r.updatedAt),
    createdAt: toTimeValue(r.createdAt ?? r.createAt),
    size: toFiniteNumber(r.size),
    extension,
    updatorBy: pickString(r, ['updatorBy', 'updaterName', 'modifierName']),
    creatorBy: pickString(r, ['creatorBy', 'creatorName']),
    shareId: pickString(r, ['shareId', 'xShareId']),
    shareType: pickString(r, ['shareType']),
    deleted: normalizeBool(r.deleted ?? r.isDeleted),
    permissions: normalizePermissions(r.permissions),
  }
}

/** 最近使用列表（原版 getRecentUseList：POST JSON { sortField, limit, page }） */
export async function listRecentUse(
  options: RecentUseListOptions = {},
): Promise<RecentUseListResult> {
  const page = Math.max(1, Math.floor(options.page ?? 1))
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const sortField =
    String(options.sortField || 'operateAt_desc').trim() || 'operateAt_desc'
  const json = await requestRaw({
    method: 'POST',
    base: 'logs',
    path: '/v1/recentuse',
    body: { sortField, limit, page },
    action: '加载最近使用',
  })
  const { rows, total } = extractList(json)
  const items = rows
    .map(normalizeRecentItem)
    .filter((item): item is RecentUseItem => !!item)
  const totalValue = total ?? toFiniteNumber(json?.total)
  return {
    items,
    total: totalValue !== undefined ? totalValue : items.length,
    page,
    limit,
  }
}

/** 删除单条/多条最近使用记录（原版 deleteRecentUse：POST JSON { recentUseIdList }） */
export async function deleteRecentUse(recentUseIds: string[]): Promise<void> {
  const ids = normalizeIdList(recentUseIds)
  if (!ids.length) throw new Error('缺少要删除的最近使用记录 id')
  await requestRaw({
    method: 'POST',
    base: 'logs',
    path: '/v1/recentuse/delete',
    body: { recentUseIdList: ids },
    action: '删除最近使用记录',
  })
}

/** 清空最近使用记录（原版 removeRecentUse：GET /v1/recentuse/remove） */
export async function clearRecentUse(): Promise<void> {
  await requestRaw({
    method: 'GET',
    base: 'logs',
    path: '/v1/recentuse/remove',
    action: '清空最近使用记录',
  })
}

/* ------------------------------------------------------------------ */
/* A4 收藏与收藏分组                                                   */
/* ------------------------------------------------------------------ */

export interface CollectGroup {
  id: string
  name: string
  /** 当前资源是否已收藏到该分组（原版分组列表字段） */
  isCollect: boolean
  /** 分组内收藏数量（若服务端返回） */
  count?: number
  sort?: number
}

export interface AddCollectInput {
  resourceId: string
  /** 资源类型：D 目录 / F 文件 / S、P、K 等分享资源，按原值透传 */
  resourceType: string
  shareId?: string
  shareType?: string
  /** 目标收藏分组 id 列表；不传时默认收藏到 DEFAULT 分组 */
  collectIds?: string[]
}

export interface CancelCollectInput {
  resourceId: string
  shareId?: string
  /** 1 = 取消整个收藏（默认）；0 = 仅从指定分组移除 */
  removeType?: 0 | 1
  collectIds?: string[]
}

export interface BatchCancelCollectInput {
  /** 收藏记录 id（列表项的 collectListId） */
  collectListIds: string[]
  /** 当前收藏分组 id */
  collectId: string
}

export interface CollectListOptions {
  collectId?: string
  page?: number
  limit?: number
  /** 原版默认 collectAt_desc */
  sortField?: string
}

export interface CollectResourceItem {
  /** 收藏记录 id，批量取消收藏时提交 */
  collectListId: string
  /** 资源 id */
  id: string
  resourceId: string
  name: string
  /** D 目录 / F 文件 / S 分享等，原样归一为大写字符串 */
  type: string
  /** 所在位置路径 */
  path: string
  /** 收藏时间（原版展示 collectAt） */
  collectAt: number | string | null
  updatedAt: number | string | null
  createdAt: number | string | null
  size?: number
  extension?: string
  shareId?: string
  shareType?: string
  collectId?: string
  isCollect?: boolean
  deleted: boolean
  permissions?: Record<string, boolean>
}

export interface CollectListResult {
  items: CollectResourceItem[]
  total: number
  page: number
  limit: number
}

function normalizeCollectType(value: unknown): string {
  const t = String(value ?? '').trim().toUpperCase()
  if (!t) return 'F'
  if (t === 'DIR' || t === 'DIRECTORY' || t === 'FOLDER') return 'D'
  if (t === 'FILE') return 'F'
  return t
}

function normalizeCollectGroup(row: any): CollectGroup | null {
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const id = pickString(r, ['id', 'collectId', 'groupId', 'collectGroupId'])
  if (!id) return null
  const name =
    pickString(r, ['name', 'groupName', 'collectName']) ||
    (id === 'DEFAULT' ? '默认分组' : id)
  return {
    id,
    name,
    isCollect: normalizeBool(r.isCollect ?? r.collected ?? r.checked),
    count: pickNumber(r, ['count', 'collectCount', 'resourceCount', 'total', 'num']),
    sort: pickNumber(r, ['sort', 'order', 'sortOrder']),
  }
}

function normalizeCollectItem(row: any): CollectResourceItem | null {
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const resourceId =
    pickString(r, ['resourceId', 'id', 'fileId', 'dirId']) || ''
  const collectListId =
    pickString(r, [
      'collectListId',
      'collectListID',
      'collectRecordId',
      'collectionId',
    ]) || resourceId
  if (!resourceId && !collectListId) return null
  const name =
    pickString(r, ['name', 'resourceName', 'fileName']) || '未命名'
  const type = normalizeCollectType(r.type ?? r.resourceType)
  const extension =
    pickString(r, ['extension', 'fileExt', 'ext']) ||
    (type === 'F' && name.includes('.')
      ? name.split('.').pop()?.toLowerCase()
      : undefined)
  return {
    collectListId,
    id: resourceId || collectListId,
    resourceId: resourceId || collectListId,
    name,
    type,
    path:
      pickString(r, ['path', 'location', 'originPath', 'dirPath', 'parentPath']) ||
      '',
    collectAt: toTimeValue(
      r.collectAt ?? r.collectedAt ?? r.collectTime ?? r.createAt ?? r.createdAt,
    ),
    updatedAt: toTimeValue(r.updatedAt),
    createdAt: toTimeValue(r.createdAt ?? r.createAt),
    size: toFiniteNumber(r.size),
    extension,
    shareId: pickString(r, ['shareId', 'xShareId']),
    shareType: pickString(r, ['shareType']),
    collectId: pickString(r, ['collectId', 'groupId']),
    isCollect: 'isCollect' in r ? normalizeBool(r.isCollect) : undefined,
    deleted: normalizeBool(r.deleted ?? r.isDeleted),
    permissions: normalizePermissions(r.permissions),
  }
}

function buildAddCollectBody(input: AddCollectInput): Record<string, unknown> {
  const resourceId = String(input.resourceId || '').trim()
  const resourceType = String(input.resourceType || '').trim()
  if (!resourceId) throw new Error('缺少收藏资源 id')
  if (!resourceType) throw new Error('缺少收藏资源类型')
  const collectIds = normalizeIdList(input.collectIds)
  return {
    resourceId,
    resourceType,
    shareId: String(input.shareId || ''),
    shareType: String(input.shareType || ''),
    collectIds: collectIds.length ? collectIds : ['DEFAULT'],
  }
}

/**
 * 添加收藏（原版 addCollect：POST JSON { resourceId, resourceType, shareId, shareType, collectIds }）。
 * 支持对象参数，也支持原版位置参数形式，便于 T7 直接调用。
 */
export function addCollect(input: AddCollectInput): Promise<void>
export function addCollect(
  resourceId: string,
  resourceType: string,
  shareId?: string,
  shareType?: string,
  collectIds?: string[],
): Promise<void>
export async function addCollect(
  arg1: AddCollectInput | string,
  resourceType?: string,
  shareId?: string,
  shareType?: string,
  collectIds?: string[],
): Promise<void> {
  const input: AddCollectInput =
    typeof arg1 === 'string'
      ? {
          resourceId: arg1,
          resourceType: String(resourceType || ''),
          shareId,
          shareType,
          collectIds,
        }
      : arg1
  await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collections/add',
    body: buildAddCollectBody(input),
    action: '添加收藏',
  })
}

/**
 * 取消收藏（原版 cancelCollect：POST JSON { resourceId, shareId, removeType, collectIds }）。
 * removeType=1 取消整个收藏；removeType=0 仅从 collectIds 指定的分组移除。
 */
export function cancelCollect(input: CancelCollectInput): Promise<void>
export function cancelCollect(
  resourceId: string,
  shareId?: string,
  removeType?: 0 | 1,
  collectIds?: string[],
): Promise<void>
export async function cancelCollect(
  arg1: CancelCollectInput | string,
  shareId?: string,
  removeType?: 0 | 1,
  collectIds?: string[],
): Promise<void> {
  const input: CancelCollectInput =
    typeof arg1 === 'string'
      ? { resourceId: arg1, shareId, removeType, collectIds }
      : arg1
  const resourceId = String(input.resourceId || '').trim()
  if (!resourceId) throw new Error('缺少取消收藏的资源 id')
  const mode = input.removeType === 0 ? 0 : 1
  const ids = normalizeIdList(input.collectIds)
  if (mode === 0 && !ids.length) {
    throw new Error('从指定分组取消收藏时缺少分组 id')
  }
  await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collections/cancel',
    body: {
      resourceId,
      shareId: String(input.shareId || ''),
      removeType: mode,
      collectIds: mode === 1 ? [] : ids,
    },
    action: '取消收藏',
  })
}

/** 批量取消收藏（原版 batchCancelCollect：POST JSON { collectListIds, collectId }） */
export function batchCancelCollect(
  input: BatchCancelCollectInput,
): Promise<void>
export function batchCancelCollect(
  collectListIds: string[],
  collectId: string,
): Promise<void>
export async function batchCancelCollect(
  arg1: BatchCancelCollectInput | string[],
  collectId?: string,
): Promise<void> {
  const input: BatchCancelCollectInput = Array.isArray(arg1)
    ? { collectListIds: arg1, collectId: String(collectId || '') }
    : arg1
  const ids = normalizeIdList(input.collectListIds)
  const groupId = String(input.collectId || '').trim()
  if (!ids.length) throw new Error('请选择要取消收藏的项目')
  if (!groupId) throw new Error('缺少收藏分组 id')
  await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collections/batch_cancel',
    body: { collectListIds: ids, collectId: groupId },
    action: '取消收藏',
  })
}

/**
 * 收藏分组列表（原版 getCollectGroupList：POST JSON { resourceId, shareId }）。
 * 响应 data 为分组数组；默认分组 id 固定为 `DEFAULT`。
 */
export async function listCollectionGroups(options?: {
  resourceId?: string
  shareId?: string
}): Promise<CollectGroup[]> {
  const json = await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collection_groups/list',
    body: {
      resourceId: String(options?.resourceId || ''),
      shareId: String(options?.shareId || ''),
    },
    action: '加载收藏分组',
  })
  const rows = Array.isArray(json?.data)
    ? json.data
    : Array.isArray(json)
      ? json
      : []
  return rows
    .map(normalizeCollectGroup)
    .filter((g: CollectGroup | null): g is CollectGroup => !!g)
}

/** 新建收藏分组（原版 createCollectGroup：POST JSON { name }） */
export async function createCollectionGroup(
  name: string,
): Promise<CollectGroup | null> {
  const groupName = String(name || '').trim()
  if (!groupName) throw new Error('请输入分组名称')
  const json = await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collection_groups/create',
    body: { name: groupName },
    action: '新建收藏分组',
  })
  const data = json?.data
  if (data && typeof data === 'object') {
    const group = normalizeCollectGroup(data)
    if (group) return group
  }
  if (typeof data === 'string' && data.trim()) {
    return {
      id: data.trim(),
      name: groupName,
      isCollect: false,
    }
  }
  return null
}

/**
 * 删除收藏分组（原版 deleteCollectGroup）。
 *
 * 原版走 callAjaxPostParam（参数方式提交 `collectId`，不是 JSON body）。
 * 这里同时放到 query 与表单体中，避免不同网关对参数位置的差异；待联调确认。
 */
export async function deleteCollectionGroup(collectId: string): Promise<void> {
  const id = String(collectId || '').trim()
  if (!id) throw new Error('缺少要删除的收藏分组 id')
  const form = 'collectId=' + encodeURIComponent(id)
  await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collection_groups/delete?collectId=' + encodeURIComponent(id),
    rawBody: form,
    contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    action: '删除收藏分组',
  })
}

/** 重命名收藏分组（原版 renameCollectGroup：POST JSON { id, name }） */
export async function renameCollectionGroup(
  id: string,
  name: string,
): Promise<void> {
  const groupId = String(id || '').trim()
  const groupName = String(name || '').trim()
  if (!groupId) throw new Error('缺少要重命名的收藏分组 id')
  if (!groupName) throw new Error('请输入分组名称')
  await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/collection_groups/rename',
    body: { id: groupId, name: groupName },
    action: '重命名收藏分组',
  })
}

/**
 * 收藏资源分页列表（原版 getCollectResourceList：GET query
 * { collectId, page, limit, sortField }）。
 */
export async function listCollections(
  options: CollectListOptions = {},
): Promise<CollectListResult> {
  const collectId = String(options.collectId || 'DEFAULT').trim() || 'DEFAULT'
  const page = Math.max(1, Math.floor(options.page ?? 1))
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const sortField =
    String(options.sortField || 'collectAt_desc').trim() || 'collectAt_desc'
  const query = new URLSearchParams({
    collectId,
    page: String(page),
    limit: String(limit),
    sortField,
  })
  const json = await requestRaw({
    method: 'GET',
    base: 'pan',
    path: '/v1/collections/list?' + query.toString(),
    action: '加载收藏列表',
  })
  const { rows, total } = extractList(json)
  const items = rows
    .map(normalizeCollectItem)
    .filter((item): item is CollectResourceItem => !!item)
  const totalValue = total ?? toFiniteNumber(json?.total)
  return {
    items,
    total: totalValue !== undefined ? totalValue : items.length,
    page,
    limit,
  }
}

/* ------------------------------------------------------------------ */
/* F1 配额                                                             */
/* ------------------------------------------------------------------ */

export interface QuotaAlert {
  show: boolean
  /** 原版：1 = 将满，2/3 = 已满等 */
  level: number
  /** 剩余空间（原版单位 MB） */
  left?: number
}

export interface QuotaInfo {
  rootId: string
  /** 总容量（GB） */
  total: number
  /** 已用容量（GB） */
  used: number
  /** 已用容量（原版接口单位：字节） */
  usedBytes: number
  /** 剩余容量（GB） */
  remaining: number
  /** 使用百分比 0-100 */
  percent: number
  alert?: QuotaAlert
  /** 服务端原始 data 对象（只读保留） */
  raw: Record<string, unknown>
}

export interface QuotaApplyInput {
  dirId: string
  applyName: string
  /** 申请扩容容量（GB，正整数） */
  applyValue: number | string
  remark?: string
  /** 存在待审核申请时是否覆盖重新提交 */
  override?: boolean
}

export interface QuotaApplyResult {
  /** 服务端是否提示已存在待审核的扩容申请 */
  exist: boolean
  raw: unknown
}

export interface QuotaApplyRecord {
  id: string
  applyName: string
  applyValue?: number
  remark?: string
  status?: string | number
  statusText?: string
  applyTime?: number | string | null
  auditTime?: number | string | null
  auditor?: string
  type?: string
  dirId?: string
}

export interface QuotaApplyListOptions {
  /** 空间类型（如 user/team/department/public，按服务端实际约定透传） */
  type?: string | number
  offset?: number
  limit?: number
  isCount?: boolean
}

export interface QuotaApplyListResult {
  items: QuotaApplyRecord[]
  total: number
  offset: number
  limit: number
}

/**
 * 查询配额（原版 getQuota：GET /v1/quota/{rootId}/query）。
 *
 * 原版响应 data 字段：used（字节）、total（GB）、alert: { show, level, left(MB) }。
 * 原版换算：used/1024 为 KB，再按 >1024 显示 MB/GB；百分比
 * `100 * used / (1024 * total * 1024 * 1024)` 即 used 字节 / (total GB 的字节数)。
 * 这里对总容量/已用/剩余/百分比做了多别名兼容，避免服务端字段微调直接白屏。
 */
export async function queryQuota(rootId: string): Promise<QuotaInfo> {
  const root = String(rootId || '').trim()
  if (!root) throw new Error('缺少配额根标识（rootId）')
  const json = await requestRaw({
    method: 'GET',
    base: 'pan',
    path: `/v1/quota/${encodeURIComponent(root)}/query`,
    action: '查询配额',
  })
  const data =
    json?.data && typeof json.data === 'object' && !Array.isArray(json.data)
      ? (json.data as Record<string, unknown>)
      : ((json && typeof json === 'object' ? json : {}) as Record<
          string,
          unknown
        >)

  const totalRaw = pickNumber(data, [
    'total',
    'totalSize',
    'totalQuota',
    'totalCapacity',
    'totalSpace',
    'capacity',
    'quota',
  ])
  const usedRaw = pickNumber(data, [
    'used',
    'usedSize',
    'usedQuota',
    'usedSpace',
    'usedCapacity',
    'usage',
    'useSize',
  ])
  const remainingRaw = pickNumber(data, [
    'remaining',
    'remain',
    'surplus',
    'available',
    'free',
    'leftSize',
    'leftQuota',
  ])
  const percentRaw = pickNumber(data, [
    'percent',
    'usedPercent',
    'usageRate',
    'useRate',
    'usedRate',
    'percentage',
  ])

  // 原版单位约定：used 为字节，total 为 GB
  const total = Math.max(0, totalRaw ?? 0)
  const usedBytes = Math.max(0, usedRaw ?? 0)
  const used = usedBytes / (1024 * 1024 * 1024)
  let percent = 0
  if (total > 0 && usedRaw !== undefined) {
    percent = clampPercent((used / total) * 100)
  }
  if (percent === 0 && percentRaw !== undefined) {
    const normalized =
      percentRaw > 0 && percentRaw <= 1 && total > 0 ? percentRaw * 100 : percentRaw
    percent = clampPercent(normalized)
  }
  const remaining =
    remainingRaw !== undefined
      ? Math.max(0, remainingRaw)
      : Math.max(0, total - used)

  const alertRaw = data.alert ?? data.quotaAlert ?? data.warning
  let alert: QuotaAlert | undefined
  if (alertRaw && typeof alertRaw === 'object' && !Array.isArray(alertRaw)) {
    const a = alertRaw as Record<string, unknown>
    alert = {
      show: normalizeBool(a.show ?? a.enabled ?? a.isShow),
      level: pickNumber(a, ['level', 'warnLevel', 'alertLevel']) ?? 0,
      left: pickNumber(a, ['left', 'leftMB', 'remainMB', 'remaining']),
    }
  }

  return {
    rootId: root,
    total,
    used,
    usedBytes,
    remaining,
    percent,
    alert,
    raw: data,
  }
}

/** 校准配额（原版 getCalibrationQuota：GET /v1/quota/{rootId}/calibration） */
export async function calibrateQuota(rootId: string): Promise<void> {
  const root = String(rootId || '').trim()
  if (!root) throw new Error('缺少配额根标识（rootId）')
  await requestRaw({
    method: 'GET',
    base: 'pan',
    path: `/v1/quota/${encodeURIComponent(root)}/calibration`,
    action: '校准配额',
  })
}

/**
 * 提交扩容申请（原版 applyQuota：POST JSON
 * { dirId, applyName, applyValue, remark, override }）。
 * 响应 data.exist 为 true 表示存在待审核申请，可带 override=true 重新提交。
 */
export async function applyQuota(
  input: QuotaApplyInput,
): Promise<QuotaApplyResult> {
  const dirId = String(input.dirId || '').trim()
  const applyName = String(input.applyName || '').trim()
  if (!dirId) throw new Error('缺少申请扩容的目录 id')
  if (!applyName) throw new Error('请输入申请名称')
  const rawValue =
    typeof input.applyValue === 'string'
      ? input.applyValue.trim()
      : input.applyValue
  const valueNumber = Number(rawValue)
  if (!Number.isFinite(valueNumber) || valueNumber <= 0) {
    throw new Error('请输入大于 0 的扩容容量')
  }
  const remark = String(input.remark ?? '').trim()
  const override = input.override === true
  const json = await requestRaw({
    method: 'POST',
    base: 'pan',
    path: '/v1/quota/dilatation/apply',
    body: {
      dirId,
      applyName,
      // 原版输入框传字符串，这里按数值提交；服务端一般都能兼容
      applyValue: valueNumber,
      remark,
      override,
    },
    action: '提交扩容申请',
  })
  const data = json?.data
  let exist = false
  if (typeof data === 'boolean') {
    exist = data
  } else if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>
    exist = normalizeBool(
      d.exist ?? d.exists ?? d.hasExist ?? d.isExist ?? d.existApplication,
    )
  } else if (json && typeof json === 'object') {
    exist = normalizeBool((json as Record<string, unknown>).exist)
  }
  return { exist, raw: data }
}

function normalizeQuotaApplyRecord(row: any): QuotaApplyRecord | null {
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const id = pickString(r, ['id', 'applyId', 'quotaApplyId', 'recordId']) || ''
  const applyName =
    pickString(r, ['applyName', 'name', 'resourceName', 'deptName', 'title']) ||
    ''
  if (!id && !applyName) return null
  const statusRaw = r.status ?? r.auditStatus ?? r.applyStatus ?? r.state
  const status =
    typeof statusRaw === 'number' || typeof statusRaw === 'string'
      ? statusRaw
      : undefined
  return {
    id: id || applyName,
    applyName: applyName || '未命名',
    applyValue: pickNumber(r, [
      'applyValue',
      'quota',
      'applyQuota',
      'value',
      'size',
      'amount',
    ]),
    remark: pickString(r, ['remark', 'reason', 'description', 'applyRemark']),
    status,
    statusText: pickString(r, [
      'statusText',
      'statusName',
      'auditStatusName',
      'stateName',
      'auditResult',
    ]),
    applyTime: toTimeValue(
      r.applyTime ?? r.createTime ?? r.createdAt ?? r.applyAt ?? r.updatedAt,
    ),
    auditTime: toTimeValue(
      r.auditTime ?? r.auditAt ?? r.approveTime ?? r.updatedAt,
    ),
    auditor: pickString(r, [
      'auditor',
      'auditorName',
      'approver',
      'approverName',
      'operator',
    ]),
    type: pickString(r, ['type', 'resourceType', 'spaceType']),
    dirId: pickString(r, ['dirId', 'resourceId', 'rootId']),
  }
}

/**
 * 扩容申请记录（原版 getQuotaList：GET query { type, offset, limit, isCount }）。
 * 原版 bundle 未找到调用处，字段按常见分页结构做容错（待联调）。
 */
export async function listQuotaApplies(
  options: QuotaApplyListOptions = {},
): Promise<QuotaApplyListResult> {
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const isCount = options.isCount !== false
  const query = new URLSearchParams()
  if (
    options.type !== undefined &&
    options.type !== null &&
    String(options.type).trim() !== ''
  ) {
    query.set('type', String(options.type).trim())
  }
  query.set('offset', String(offset))
  query.set('limit', String(limit))
  query.set('isCount', String(isCount))
  const json = await requestRaw({
    method: 'GET',
    base: 'pan',
    path: '/v1/quota/apply/list?' + query.toString(),
    action: '加载扩容申请记录',
  })
  const { rows, total } = extractList(json)
  const items = rows
    .map(normalizeQuotaApplyRecord)
    .filter((item: QuotaApplyRecord | null): item is QuotaApplyRecord => !!item)
  const totalValue = total ?? toFiniteNumber(json?.total)
  return {
    items,
    total: totalValue !== undefined ? totalValue : items.length,
    offset,
    limit,
  }
}
