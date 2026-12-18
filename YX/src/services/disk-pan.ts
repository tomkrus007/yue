/**
 * 云盘文档接口（panServerUri，/pan/v1）。
 *
 * 与「群聊 → 任务与文档 → 团队文档」使用同一套接口：
 *   列表    GET  /v1/directories/{dirId}/items?access_token=
 *   新建目录 POST /v1/directories/create        {name, parentId}
 *   重命名   POST /v1/directories/rename|/v1/files/rename {dirId|id, name}
 *   移动     POST /v1/directories/move|/v1/files/move    {dirId|ids, targetParentId}
 *   复制     POST /v1/resources/copy                     {fileIds,dirIds,targetParentId[,principal]}
 *   复制进度 GET  /v1/resources/task/{taskId}/progress
 *   取消复制 POST /v1/resources/task/{taskId}/cancel     {id}
 *   删除     POST /v1/directories/delete?dirId= | /v1/files/delete {ids}
 *   下载     GET  /v1/sign/download?fileId=
 *   预览     GET  /v1/files/{fileId}/preview
 *   共享列表 GET  /v1/share/{way}/list?offset=&limit=&sortField=createdAt desc
 *             way=1 我共享的，way=2 共享给我
 *   创建共享 POST /v1/share/create        {type,shareResources,days,previewLimit,downloadLimit,operationPerm…}
 *   修改共享 POST /v1/share/modify        {id,type,days,…}
 *   取消共享 GET  /v1/share/{id}/delete?way=
 *   共享详情 GET  /v1/share/{id}/info
 *   转存     POST /v1/share/transfer      {shareLinkId,shareResources,whole,targetDirId}
 *   历史版本 GET  /v1/files/{fileId}/versions?isLoadDownloadUrl=&offset=&limit=
 *   版本下载 GET  /v1/file/version/{versionId}/download?fileId=
 *   版本还原 POST /v1/file/version/{versionId}/restore  {versionId,fileId}
 *
 * 目录 id 规则：个人盘 = CurrentUserId，团队盘 = teamId，部门盘 = orgId，公开文档 = classId。
 * 浏览别人分享给我的目录时必须带分享头（原版目录/转存接口用 `xShareId`，下载签名用
 * `x-share-id`，这里两个都带）：不带该头服务端按分享接收人的自有权限过滤，会返回空数组
 * （不是 403）。
 * 旧的 /openapi/file/* 写接口在服务端被 666 拦截，这里不再使用。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'
import { tokenGet } from './http'
import type { DiskFile } from './disk-client'

export interface PanDiskItem {
  id: string
  name: string
  type: 'D' | 'F'
  size?: number | null
  updatedAt?: number | null
  permissions?: Record<string, boolean>
  /** 搜索结果里的可读路径，如「团队文档/数据创新部/…」 */
  path?: string
  /** 搜索结果里的后缀，带点，如 ".zip" */
  fileExt?: string | null
  parentId?: string
  createdName?: string
  /** 全文搜索命中的正文片段 */
  content?: string | null
}

/** 把 pan 列表/搜索结果统一成 UI 使用的 DiskFile */
export function panItemToDiskFile(it: PanDiskItem): DiskFile {
  const name = String(it.name || '')
  const extFromName =
    it.type === 'F' && name.includes('.')
      ? name.split('.').pop()!.toLowerCase()
      : undefined
  return {
    id: String(it.id ?? ''),
    name,
    path: it.path || '',
    type: it.type === 'D' ? 'D' : 'F',
    ext: it.fileExt
      ? it.fileExt.replace(/^\./, '').toLowerCase()
      : extFromName,
    size: typeof it.size === 'number' ? it.size : undefined,
    parentId: it.parentId,
    updateTime:
      typeof it.updatedAt === 'number' ? it.updatedAt : undefined,
    permissions: it.permissions,
    content: it.content || undefined,
  }
}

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
  const raw = String((json && (json.message || json.error)) || '').trim()
  const code = json ? Number(json.code) : NaN
  if (code === 401 || status === 401) return '登录已过期，请重新登录'
  if (code === 403 || status === 403) return '没有权限执行该操作'
  if (code === 404 || status === 404) return '资源不存在或已被删除'
  if (/parameter parsing failed|params?\.?invalid/i.test(raw)) {
    return '请求参数不正确，请稍后重试'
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
  let resp: Awaited<ReturnType<typeof fetch>>
  try {
    resp = await fetch(withToken(path), {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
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

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<T> {
  const json = await requestRaw(method, path, body, headers)
  return json.data as T
}

const LIST_PAGE_SIZE = 100
/** 默认排序字段（与原版 `link-module-document` 的 `name asc` 一致） */
const LIST_SORT_FIELD = 'name asc'

/** 目录排序键：名称 / 修改时间 / 大小 */
export type PanDirSortKey = 'name' | 'updatedAt' | 'size'
/** 排序方向 */
export type PanDirSortDir = 'asc' | 'desc'

/**
 * 组装 `/items` 的 `sortField`。
 * 原版新文档模块实测支持：`name asc|desc`、`size asc|desc`、`updatedAt asc|desc`
 * （`creatorBy` 列在原版会被映射为 `updatedAt`，这里不暴露）。
 */
export function buildDirSortField(
  key: PanDirSortKey,
  dir: PanDirSortDir = 'asc',
): string {
  const k: PanDirSortKey =
    key === 'updatedAt' || key === 'size' ? key : 'name'
  const d: PanDirSortDir = dir === 'desc' ? 'desc' : 'asc'
  return `${k} ${d}`
}

export interface PanDirPageOptions {
  /** 绝对偏移，默认 0 */
  offset?: number
  /** 每页条数，默认 100 */
  limit?: number
  /** 服务端排序字段，如 `name asc` / `size desc`；默认 `name asc` */
  sortField?: string
  /** 浏览别人分享给我的目录时传分享 id，会带 xShareId / x-share-id 头 */
  shareId?: string
}

export interface PanDirPage {
  items: PanDiskItem[]
  /** 服务端返回的总数；服务端未返回时为 0 */
  total: number
  hasMore: boolean
  offset: number
  limit: number
}

async function fetchDirPage(
  dirId: string,
  offset: number,
  limit: number,
  sortField: string,
  headers?: Record<string, string>,
): Promise<PanDirPage> {
  const safeOffset = Math.max(0, Math.floor(offset || 0))
  const safeLimit = Math.max(1, Math.floor(limit || LIST_PAGE_SIZE))
  const q = new URLSearchParams({
    offset: String(safeOffset),
    limit: String(safeLimit),
    sortField: sortField || LIST_SORT_FIELD,
  })
  const json = await requestRaw(
    'GET',
    `/v1/directories/${encodeURIComponent(dirId)}/items?` + q.toString(),
    undefined,
    headers,
  )
  const items: PanDiskItem[] = Array.isArray(json.data) ? json.data : []
  const total = Number(json.total) || 0
  // 有 total 用 total 收敛；没有 total 时短页即末页。
  const hasMore =
    total > 0
      ? safeOffset + items.length < total
      : items.length >= safeLimit && items.length > 0
  return { items, total, hasMore, offset: safeOffset, limit: safeLimit }
}

/**
 * 拉取目录的一页（服务端分页 + 排序）。
 * 走 `GET /v1/directories/{dirId}/items?offset=&limit=&sortField=`，
 * 响应 `data` 为条目数组、`total` 为总数。
 */
export async function listDirPage(
  dirId: string,
  options: PanDirPageOptions = {},
): Promise<PanDirPage> {
  const headers = options.shareId ? shareHeaders(options.shareId) : undefined
  return fetchDirPage(
    dirId,
    options.offset ?? 0,
    options.limit ?? LIST_PAGE_SIZE,
    options.sortField || LIST_SORT_FIELD,
    headers,
  )
}

/**
 * 逐页拉完目录。
 *
 * `/items` 不带 `offset/limit` 时服务端只回 20 条（原版按 `offset`/`limit`
 * 翻页，并用响应里的 `total` 判断是否取完），不翻页会丢条目。这里取到
 * `total` 或遇到空页/重复页为止。同步/下载等需要完整目录的调用方依赖此语义。
 */
async function listDirPaged(
  dirId: string,
  headers?: Record<string, string>,
): Promise<PanDiskItem[]> {
  const out: PanDiskItem[] = []
  const seen = new Set<string>()
  let offset = 0
  // 上限只是防服务端忽略 offset 时死循环；正常目录远小于此。
  for (let page = 0; page < 500; page += 1) {
    const res = await fetchDirPage(
      dirId,
      offset,
      LIST_PAGE_SIZE,
      LIST_SORT_FIELD,
      headers,
    )
    const items = res.items
    let added = 0
    for (const it of items) {
      const id = String(it && it.id)
      if (seen.has(id)) continue
      seen.add(id)
      out.push(it)
      added += 1
    }
    if (!items.length || added === 0) break
    if (res.total > 0 && out.length >= res.total) break
    offset += items.length
  }
  return out
}

/** 列出目录内容（自动翻页拉全，供同步/下载等依赖完整列表的调用方使用） */
export async function listDir(dirId: string): Promise<PanDiskItem[]> {
  return listDirPaged(dirId)
}

/**
 * 云盘全盘搜索高级筛选（pan-index `/v2/search` 的 `filters`）。
 * 字段与原版搜索面板一致：
 * - extension: 扩展名数组（如 `['doc','pdf']`，也兼容单个字符串）
 * - startDate / endDate: 时间范围（原版传字符串，如 `yyyy-MM-dd`）
 * - greaterThan / lessThan: 文件大小范围（原版传字符串，如 `'25'`，单位 MB）
 * - createUsers / updateUsers: 创建人 / 更新人 id 或姓名列表
 * 服务端未联调前按宽松透传处理，额外字段也原样带上。
 */
export interface PanSearchFilters {
  extension?: string | string[]
  startDate?: string | number
  endDate?: string | number
  greaterThan?: number | string
  lessThan?: number | string
  createUsers?: string[]
  updateUsers?: string[]
  /** 限定目录 id（由 searchDiskIndex 的 dirPath 合并写入） */
  dirPath?: string
  [key: string]: unknown
}

export interface PanSearchOptions {
  page?: number
  limit?: number
  /** 1 = 匹配文件名，2 = 匹配全文 */
  type?: 1 | 2
  /** 传目录 id 时只搜该目录；不传表示整个云盘 */
  dirPath?: string
  /** 高级筛选（扩展名/时间/大小/创建人/更新人） */
  filters?: PanSearchFilters
}

function buildSearchFilters(options: PanSearchOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (options.dirPath) out.dirPath = options.dirPath
  const raw = options.filters
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === null || value === '') continue
      if (Array.isArray(value) && value.length === 0) continue
      if (key === 'extension' && typeof value === 'string') {
        // 原版 extension 固定为数组，单个字符串包一层
        out[key] = [value]
      } else {
        out[key] = value
      }
    }
  }
  return out
}

export interface PanSearchResult {
  items: PanDiskItem[]
  total: number
  page: number
  limit: number
}

/**
 * 云盘全盘搜索（pan-index）。
 *
 * 官方新版文档模块使用 `{panIndexServerUri}/v2/search`：
 *   POST JSON {keyword, page, limit, type, filters}
 *   type=1 文件名 / type=2 全文；filters.dirPath 限定目录。
 * 旧的 `/openapi/file/search` 只索引旧 openapi 文档，搜不到 pan 上传的文件，
 * 因此这里走索引服务；失败时由调用方决定是否回退旧接口。
 */
export async function searchDiskIndex(
  keyword: string,
  options: PanSearchOptions = {},
  signal?: AbortSignal,
): Promise<PanSearchResult> {
  const indexBase = String(getServerPaths().panIndexServerUri || '').replace(/\/+$/, '')
  if (!indexBase) throw new Error('缺少 panIndexServerUri')

  const page = Math.max(1, Math.floor(options.page || 1))
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 50)))
  const payload = {
    keyword,
    page,
    limit,
    type: options.type || 1,
    filters: buildSearchFilters(options),
  }

  const doFetch = (token: string) =>
    fetch(indexBase + '/v2/search', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
    })

  let resp = await doFetch(authService.getAccessToken())
  if (resp.status === 401) {
    const newToken = await authService.refreshToken()
    if (!newToken) throw new Error('认证已过期，请重新登录')
    resp = await doFetch(newToken)
  }

  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应 */
  }
  if (!resp.ok || !json || Number(json.code) !== 200) {
    const msg =
      (json && (json.message || json.error)) ||
      `全盘搜索失败: HTTP ${resp.status} ${text.slice(0, 120)}`
    throw new Error(msg)
  }

  const items = Array.isArray(json.data) ? json.data : []
  return {
    items: items.filter(
      (item: any) =>
        item &&
        item.deleted !== true &&
        item.permissions?.readable !== false &&
        (item.type === 'F' || item.type === 'D') &&
        !!item.id &&
        !!item.name,
    ),
    total: Number(json.total) || items.length,
    page,
    limit,
  }
}

export interface PanResourceChain {
  /** user / team / org / public / group ... */
  code: string
  /** 盘名称，如「个人文档」「团队文档」 */
  name: string
  /** 从盘根到目标的节点；目标是目录时包含目录自身，是文件时只到父目录 */
  nodes: Array<{ id: string; name: string }>
}

/** 资源路径链：用于搜索结果定位、面包屑 */
export async function resourceChain(
  resourceId: string,
  resourceType: 'F' | 'D',
): Promise<PanResourceChain> {
  const q = new URLSearchParams({ resourceId, resourceType })
  const data = await request<PanResourceChain>(
    'GET',
    `/v1/resources/chain?${q.toString()}`,
  )
  return {
    code: String(data?.code || ''),
    name: String(data?.name || ''),
    nodes: Array.isArray(data?.nodes)
      ? data.nodes.map((n) => ({
          id: String(n?.id || ''),
          name: String(n?.name || ''),
        }))
      : [],
  }
}

/**
 * 分页拉 formal/page。
 * offset 是绝对偏移，用 total 收敛；不能用 `list.length < limit` 判断结束，
 * 服务端可能把单页截得比 limit 更小。
 */
async function listFormalPages(url: string, pinToPan: boolean): Promise<any[]> {
  const limit = 200
  const out: any[] = []
  for (let offset = 0; ; ) {
    const q = new URLSearchParams({
      scope: '1',
      isCount: 'true',
      offset: String(offset),
      limit: String(limit),
    })
    if (pinToPan) q.set('pinToPan', 'true')
    const r = await tokenGet<any>(url + '?' + q.toString())
    const list = Array.isArray(r && r.data) ? r.data : []
    out.push(...list)
    const total = Number(r && r.total) || 0
    if (!list.length || (total > 0 && out.length >= total)) break
    offset += list.length
  }
  return out
}

/**
 * 团队文档空间（原版首页「文档 → 团队文档」的数据源）。
 * 原版 5.2.97 已启用新文档模块，团队文档列的是正式团队群 + 云盘团队空间：
 *   GET {taskUri}/v1/group/formal/page?scope=1&isCount=true&pinToPan=true
 *   GET {uamApiUri}/v3/groups/formal/page?scope=1&isCount=true&pinToPan=true
 * taskapi 忽略 pinToPan，只返回「我加入的正式群」，云盘里创建/被授权的团队
 * 空间（typeName=团队空间）会漏掉；uam 侧才返回完整可见列表，两者取并集。
 * 旧的 /openapi/team/list 只返回单独创建的云盘团队，数量同样偏少。
 */
export async function listTeamSpaces(): Promise<PanDiskItem[]> {
  const paths = getServerPaths()
  const base = String(paths.taskUri || '').replace(/\/+$/, '')
  if (!base) throw new Error('缺少 taskUri，无法加载团队文档')
  const out: PanDiskItem[] = []
  const seen = new Set<string>()
  const append = (list: any[]) => {
    for (const g of list) {
      const id = String(g.groupId || g.id || '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({ id, name: String(g.name || id), type: 'D' })
    }
  }
  append(await listFormalPages(base + '/v1/group/formal/page', true))
  // 云盘团队空间 / 被授权团队只在 uam 的 pinToPan=true 结果里；失败不影响主列表。
  const uam = String(paths.uamApiUri || '').replace(/\/+$/, '')
  if (uam) {
    try {
      append(await listFormalPages(uam + '/v3/groups/formal/page', true))
    } catch (e) {
      console.warn('[团队文档] 加载云盘团队空间失败', e)
    }
  }
  return out
}

/**
 * 部门文档空间：与原版「部门文档」一致。
 * 原版新文档模块用 {pan} /v1/principals/departments，返回用户可见的部门链；
 * 旧 /openapi/org/list 的 fileNotEmpty 过滤会漏掉仍有文档的上级部门。
 */
export async function listDepartmentSpaces(): Promise<PanDiskItem[]> {
  const data = await request<any[]>('GET', '/v1/principals/departments')
  return (Array.isArray(data) ? data : []).map((d) => ({
    id: String(d.id),
    name: String(d.name || d.id),
    type: 'D',
  }))
}

/** 分享类型：P 外链、K 带提取码外链、S 内部共享 */
export type PanShareType = 'P' | 'K' | 'S'

/** 收到的分享（共享协作 → 共享给我）与我发出的分享（我的共享） */
export interface PanShareItem {
  /** 分享 id，浏览目录时要作为 x-share-id 传回 */
  id: string
  title: string
  /** 被分享的资源 id：目录 id 或文件 id */
  resourceId: string
  resourceType: 'D' | 'F'
  creatorName?: string
  /** 0 = 永久有效，-2 = 有到期日，1 = 已过期，-1 = 已失效 */
  status?: number
  expireDate?: number | string | null
  /** 服务端直接给的到期文案，如「无限期」「2026-01-01」 */
  expiredInfo?: string
  createdAt?: number | null
  /** 原版列表里的分享形式（服务端返回 P/K/S） */
  shareType?: PanShareType
  /** 外链地址与提取码；列表接口直接返回，便于「复制链接」 */
  href?: string
  password?: string
  /** 1 = 我发出的，2 = 别人发给我的 */
  way?: 1 | 2
  downloadLimit?: number | null
  previewLimit?: number | null
  operationPerm?: Record<string, boolean>
  permissions?: Record<string, boolean>
}

/** 按 way 拉分享列表：1 我共享的，2 共享给我 */
async function listShares(way: 1 | 2): Promise<PanShareItem[]> {
  const limit = 50
  const out: PanShareItem[] = []
  for (let offset = 0; ; ) {
    const q = new URLSearchParams({
      offset: String(offset),
      limit: String(limit),
      sortField: 'createdAt desc',
    })
    const json = await requestRaw('GET', `/v1/share/${way}/list?` + q.toString())
    const list: any[] = Array.isArray(json.data) ? json.data : []
    for (const s of list) {
      const id = String(s.id || '')
      const resourceId = String(s.resourceId || '')
      // 我共享的列表只保证有分享 id；共享给我必须有资源 id 才能浏览
      if (!id || (way === 2 && !resourceId)) continue
      out.push({
        id,
        title: String(s.title || ''),
        resourceId,
        resourceType:
          s.resourceType === 'D' || s.type === 'D' ? 'D' : 'F',
        creatorName: s.creatorName ? String(s.creatorName) : undefined,
        status: typeof s.status === 'number' ? s.status : 0,
        expireDate:
          typeof s.expireDate === 'number' || typeof s.expireDate === 'string'
            ? s.expireDate
            : null,
        expiredInfo: s.expiredInfo ? String(s.expiredInfo) : undefined,
        createdAt: typeof s.createdAt === 'number' ? s.createdAt : null,
        shareType: s.type === 'P' || s.type === 'K' || s.type === 'S' ? s.type : undefined,
        href: s.href ? String(s.href) : undefined,
        password: s.password ? String(s.password) : undefined,
        way,
        downloadLimit: typeof s.downloadLimit === 'number' ? s.downloadLimit : null,
        previewLimit: typeof s.previewLimit === 'number' ? s.previewLimit : null,
        operationPerm: s.operationPerm,
        permissions: s.operationPerm || s.permissions,
      })
    }
    const total = Number(json.total) || 0
    if (!list.length || (total > 0 && out.length >= total)) break
    // 服务端不回 total 时，短页即末页，避免空转
    if (!total && list.length < limit) break
    offset += list.length
  }
  return out
}

/** 共享给我列表。 */
export function listReceivedShares(): Promise<PanShareItem[]> {
  return listShares(2)
}

/** 我发出的分享列表。 */
export function listMyShares(): Promise<PanShareItem[]> {
  return listShares(1)
}

/** 内部分享的共享对象：id 不带 U/G/D 前缀，code 区分用户/团队/部门 */
export interface PanSharePrincipal {
  id: string
  code: 'user' | 'team' | 'department'
  name?: string
}

export interface PanShareResource {
  resourceId: string
  resourceType: 'D' | 'F'
}

export interface PanShareOperationPerm {
  previewable: boolean
  downloadable: boolean
  editable: boolean
  uploadable: boolean
}

export interface PanShareInput {
  type: 'P' | 'S'
  resources: PanShareResource[]
  principals?: PanSharePrincipal[]
  previewLimit: number
  downloadLimit: number
  operationPerm: PanShareOperationPerm
  /** 0 = 永久有效，-1 = 按 expireDate 到期 */
  days: number
  expireDate?: string
  password?: string
  isForward?: boolean
}

/** 创建/修改共享返回的外链信息 */
export interface PanShareLinkInfo {
  type: PanShareType
  href?: string
  password?: string
  /** -1 = 按 expireDate 到期，其余为永久 */
  validity?: number
  expireDate?: string | number
}

export interface PanShareInfo extends PanShareLinkInfo {
  id?: string
  title?: string
  status?: number
  expiredInfo?: string
  downloadLimit?: number | null
  previewLimit?: number | null
  operationPerm?: Record<string, boolean>
  /** 内部分享成员：id 带 U/G/D 前缀，type 为 user/team/department */
  shareMembers?: Array<{ id: string; type?: string; name?: string }>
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
    body.principalPermissions = input.principals.map((p) => ({ id: p.id, code: p.code }))
  }
  if (input.expireDate) body.expireDate = input.expireDate
  if (input.password) body.password = input.password
  if (input.isForward !== undefined) body.isForward = input.isForward
  return body
}

/** 创建共享（P 外链 / S 内部） */
export function createShare(input: PanShareInput): Promise<PanShareLinkInfo> {
  return request<PanShareLinkInfo>('POST', '/v1/share/create', shareBody(input))
}

/** 修改共享；password 传空表示清除提取码（与原版一致） */
export function modifyShare(
  id: string,
  input: PanShareInput,
): Promise<PanShareLinkInfo> {
  const body = shareBody(input)
  // 修改接口只按 id 定位，原版请求体不带 shareResources
  delete body.shareResources
  body.id = id
  body.password = input.password || null
  return request<PanShareLinkInfo>('POST', '/v1/share/modify', body)
}

/** 取消共享（way=1）或删除收到的共享（way=2） */
export function deleteShare(shareId: string, way: 1 | 2): Promise<unknown> {
  return request(
    'GET',
    `/v1/share/${encodeURIComponent(shareId)}/delete?way=${way}`,
  )
}

/** 一键清理失效共享 */
export function clearInvalidShares(way: 1 | 2): Promise<unknown> {
  return request('POST', `/v1/share/clear/invalid?way=${way}`, { way })
}

/** 共享详情（编辑共享时用于回填权限、有效期与内部成员） */
export function shareInfo(shareId: string): Promise<PanShareInfo> {
  return request<PanShareInfo>(
    'GET',
    `/v1/share/${encodeURIComponent(shareId)}/info`,
  )
}

/** 分享上下文请求头：目录/转存接口认 xShareId，下载签名认 x-share-id，两个都带 */
function shareHeaders(shareId: string): Record<string, string> {
  return { 'x-share-id': shareId, xShareId: shareId }
}

/** 分享内的资源条目（`/v1/share/resources` 返回，用于部分转存勾选） */
export interface PanShareResourceItem {
  id: string
  resourceId: string
  name: string
  title?: string
  type: 'D' | 'F'
  resourceType: 'D' | 'F'
  size?: number | null
  updatedAt?: number | null
  parentId?: string
  permissions?: Record<string, boolean>
  operationPerm?: Record<string, boolean>
  /** 资源所属分享 id（原版前端会给每行补 xShareId） */
  shareId?: string
  /** 1 = 我发出的，2 = 别人发给我的 */
  shareWay?: number
  [key: string]: unknown
}

function normalizeShareResourceType(row: any): 'D' | 'F' {
  const t = row?.resourceType ?? row?.type
  return t === 'D' || t === 'DIRECTORY' ? 'D' : 'F'
}

/**
 * 列出分享内的资源（原版 `shareResourcesList`）：
 *   GET /v1/share/resources?shareId=<id>
 *   头：xShareId（同时带 x-share-id 兼容下载接口）
 * 返回 `data` 为资源数组；用于转存时勾选部分资源（配合 whole=false）。
 */
export async function listShareResources(
  shareId: string,
): Promise<PanShareResourceItem[]> {
  const id = String(shareId || '').trim()
  if (!id) return []
  const q = new URLSearchParams({ shareId: id })
  const json = await requestRaw(
    'GET',
    '/v1/share/resources?' + q.toString(),
    undefined,
    shareHeaders(id),
  )
  const raw: any[] = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.data?.list)
      ? json.data.list
      : []
  const out: PanShareResourceItem[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue
    const type = normalizeShareResourceType(row)
    const resourceId = String(row.resourceId ?? row.id ?? '')
    const rowId = String(row.id ?? row.resourceId ?? '')
    if (!resourceId && !rowId) continue
    out.push({
      ...row,
      id: rowId,
      resourceId: resourceId || rowId,
      name: String(row.name ?? row.title ?? ''),
      title: row.title !== undefined ? String(row.title) : undefined,
      type,
      resourceType: type,
      size: typeof row.size === 'number' ? row.size : null,
      updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : null,
      parentId: row.parentId !== undefined ? String(row.parentId) : undefined,
      permissions: row.permissions,
      operationPerm: row.operationPerm || row.permissions,
      shareId: row.shareId !== undefined ? String(row.shareId) : undefined,
      shareWay: typeof row.shareWay === 'number' ? row.shareWay : undefined,
    })
  }
  return out
}

/**
 * 转存共享到指定目录（原版 `copyShareResources` → `/v1/share/transfer`）。
 *
 * - 不传 resources（或空数组）时 `whole=true`，整条共享转存，兼容旧调用
 *   `transferShare(shareId, targetDirId)`。
 * - 传 resources 时 `whole=false`，只转存勾选的资源；`resources` 每项为
 *   `{ resourceId, resourceType: 'D' | 'F' }`。
 * - targetDirId 可为目标盘任意目录（个人盘根目录 = CurrentUserId）。
 * - 请求头带 xShareId / x-share-id。
 */
export function transferShare(
  shareId: string,
  targetDirId: string,
  resources: PanShareResource[] = [],
  whole: boolean = resources.length === 0,
): Promise<unknown> {
  return request(
    'POST',
    '/v1/share/transfer',
    {
      shareLinkId: shareId,
      shareResources: resources,
      whole,
      targetDirId,
    },
    shareHeaders(shareId),
  )
}

/**
 * 内部分享的共享对象搜索：用户 + 正式团队 + 部门。
 * 与原版 InsideShare 一致，三个来源合并；任一来源失败不影响其余结果。
 */
export async function searchSharePrincipals(
  keyword: string,
): Promise<PanSharePrincipal[]> {
  const kw = keyword.trim()
  if (!kw) return []
  const base = String(getServerPaths().uamApiUri || '').replace(/\/+$/, '')
  if (!base) return []

  const out: PanSharePrincipal[] = []
  const seen = new Set<string>()
  const put = (
    id: unknown,
    code: PanSharePrincipal['code'],
    name: unknown,
  ) => {
    const value = String(id || '')
    if (!value) return
    const key = code + ':' + value
    if (seen.has(key)) return
    seen.add(key)
    out.push({ id: value, code, name: String(name || value) })
  }
  const query = new URLSearchParams({
    keyword: kw,
    offset: '0',
    limit: '1000',
  })

  try {
    // 用户搜索的参数名与团队/部门不同：page/size/showSize
    const q = new URLSearchParams({
      keyword: kw,
      page: '0',
      size: '1000',
      showSize: '1000',
      scope: '1',
    })
    const r = await tokenGet<any>(base + '/v1/users/search?' + q.toString())
    const list: any[] = Array.isArray(r)
      ? r
      : Array.isArray(r?.data)
        ? r.data
        : Array.isArray(r?.data?.users)
          ? r.data.users
          : Array.isArray(r?.users)
            ? r.users
            : []
    for (const u of list) {
      put(u?.userId || u?.id, 'user', u?.name || u?.userName || u?.loginId)
    }
  } catch {
    /* 搜索用户失败不阻断团队/部门 */
  }

  try {
    const q = new URLSearchParams(query)
    q.set('scope', '1')
    q.set('isCount', 'true')
    q.set('pinToPan', 'false')
    const r = await tokenGet<any>(base + '/v3/groups/formal/page?' + q.toString())
    const list: any[] = Array.isArray(r?.res)
      ? r.res
      : Array.isArray(r?.data)
        ? r.data
        : []
    for (const g of list) put(g?.groupId || g?.id, 'team', g?.name)
  } catch {
    /* 无正式团队 */
  }

  try {
    // 原版部门搜索固定带空 eCode
    const q = new URLSearchParams(query)
    q.set('eCode', '')
    const r = await tokenGet<any>(base + '/v1/organizations/search?' + q.toString())
    const list: any[] = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : []
    for (const d of list) put(d?.orgId || d?.id, 'department', d?.name)
  } catch {
    /* 无部门搜索权限 */
  }

  return out
}

/** 浏览分享目录内容（必须带 x-share-id，否则服务端按自有权限返回空数组） */
export async function listSharedDir(
  dirId: string,
  shareId: string,
): Promise<PanDiskItem[]> {
  return listDirPaged(dirId, shareHeaders(shareId))
}

/** 分页浏览分享目录内容（支持排序与加载更多） */
export function listSharedDirPage(
  dirId: string,
  shareId: string,
  options: Omit<PanDirPageOptions, 'shareId'> = {},
): Promise<PanDirPage> {
  return listDirPage(dirId, { ...options, shareId })
}

/** 下载分享里的文件（下载地址同样要带 x-share-id） */
export function sharedDownloadUrl(fileId: string, shareId: string): Promise<string> {
  return request<string>(
    'GET',
    '/v1/sign/download?fileId=' + encodeURIComponent(fileId),
    undefined,
    shareHeaders(shareId),
  )
}

/** 预览分享里的文件 */
export function sharedPreviewUrl(fileId: string, shareId: string): Promise<string> {
  return request<string>(
    'GET',
    '/v1/files/' + encodeURIComponent(fileId) + '/preview',
    undefined,
    shareHeaders(shareId),
  )
}

/** 新建目录 */
export function createFolder(parentId: string, name: string): Promise<PanDiskItem> {
  return request('POST', '/v1/directories/create', { name, parentId })
}

async function findFolder(parentId: string, name: string): Promise<string> {
  const items = await listDir(parentId)
  const found = items.find((item) => item.type === 'D' && item.name === name)
  return found?.id ? String(found.id) : ''
}

/**
 * 为一批目录上传创建带缓存的目录解析器。
 * 输入文件的相对路径，返回其父目录 id；并发任务共享创建 Promise，避免重复建目录。
 */
export function createDirectoryResolver(rootId: string) {
  const pending = new Map<string, Promise<string>>([['', Promise.resolve(rootId)]])

  function ensureChild(parentId: string, name: string): Promise<string> {
    return (async () => {
      const existing = await findFolder(parentId, name)
      if (existing) return existing

      let createError: unknown = null
      try {
        const created = await createFolder(parentId, name)
        const id = typeof created === 'string' ? created : created?.id
        if (id) return String(id)
      } catch (error) {
        // 另一窗口/并发批次可能已抢先创建；重查后复用同名目录。
        createError = error
      }

      const afterCreate = await findFolder(parentId, name)
      if (afterCreate) return afterCreate
      if (createError) throw createError
      throw new Error(`创建目录「${name}」后未找到该目录`)
    })()
  }

  function ensureDir(relativeDir: string): Promise<string> {
    const cached = pending.get(relativeDir)
    if (cached) return cached
    const separator = relativeDir.lastIndexOf('/')
    const parentPath = separator < 0 ? '' : relativeDir.slice(0, separator)
    const name = separator < 0 ? relativeDir : relativeDir.slice(separator + 1)
    const promise = ensureDir(parentPath)
      .then((parentId) => ensureChild(parentId, name))
      .catch((error) => {
        // 创建失败时允许通过上传任务的“重试”重新发起，而非永久缓存失败。
        if (pending.get(relativeDir) === promise) pending.delete(relativeDir)
        throw error
      })
    pending.set(relativeDir, promise)
    return promise
  }

  return (relativeFilePath: string): Promise<string> => {
    const parts = relativeFilePath.split('/').filter(Boolean)
    parts.pop()
    return ensureDir(parts.join('/'))
  }
}

/** 删除文件或目录 */
export function deleteItem(item: PanDiskItem): Promise<unknown> {
  return item.type === 'D'
    ? request('POST', '/v1/directories/delete?dirId=' + encodeURIComponent(item.id))
    : request('POST', '/v1/files/delete', { ids: [item.id] })
}

/** 批量删除文件（`/v1/files/delete { ids }`；目录仍需逐条走 deleteItem） */
export function deleteFiles(ids: string[]): Promise<unknown> {
  const list = (ids || []).map((id) => String(id || '')).filter(Boolean)
  if (!list.length) return Promise.resolve()
  return request('POST', '/v1/files/delete', { ids: list })
}

/** 校验并规范化文件/目录名称（重命名弹窗与 store 共用） */
export function normalizeDiskName(name: string): string {
  const value = String(name ?? '').trim()
  if (!value) throw new Error('名称不能为空')
  if (value.length > 255) throw new Error('名称不能超过 255 个字符')
  if (/[\\/:*?"<>|]/.test(value)) {
    throw new Error('名称不能包含 \\ / : * ? " < > | 等字符')
  }
  if (value === '.' || value === '..') throw new Error('名称不合法')
  return value
}

/** 重命名文件或目录 */
export function renameItem(item: PanDiskItem, name: string): Promise<unknown> {
  return item.type === 'D'
    ? request('POST', '/v1/directories/rename', { dirId: item.id, name })
    : request('POST', '/v1/files/rename', { id: item.id, name })
}

/** 移动到目标目录 */
export function moveItem(item: PanDiskItem, targetParentId: string): Promise<unknown> {
  return item.type === 'D'
    ? request('POST', '/v1/directories/move', { dirId: item.id, targetParentId })
    : request('POST', '/v1/files/move', { ids: [item.id], targetParentId })
}

/* ============ 复制（异步任务） ============ */

export interface PanCopyInput {
  fileIds?: string[]
  dirIds?: string[]
  targetParentId: string
  /** 跨空间复制时的主体参数（静态证据中为可选） */
  principal?: unknown
}

export interface PanCopyResult {
  /** 原版静态证据：status===9 表示立即完成 */
  status: number
  taskId: string
  /** status===9 时视为立即完成，无需轮询 */
  done: boolean
}

export interface PanCopyProgress {
  /** 0-100 */
  progress: number
  /** 原始状态值（数值或字符串） */
  status: number | string
  done: boolean
  failed: boolean
  cancelled: boolean
  message: string
}

/**
 * 复制文件/目录到目标目录。
 * 原版新文档模块：POST /v1/resources/copy {fileIds,dirIds,targetParentId[,principal]}
 * 响应 data {status,taskId}；status===9 表示同步完成，否则轮询 copyProgress。
 */
export async function copyResources(input: PanCopyInput): Promise<PanCopyResult> {
  const fileIds = (input.fileIds || []).filter(Boolean)
  const dirIds = (input.dirIds || []).filter(Boolean)
  if (!fileIds.length && !dirIds.length) {
    throw new Error('请选择要复制的文件或目录')
  }
  if (!input.targetParentId) throw new Error('请选择目标目录')
  const body: Record<string, unknown> = {
    fileIds,
    dirIds,
    targetParentId: input.targetParentId,
  }
  if (
    input.principal !== undefined &&
    input.principal !== null &&
    input.principal !== ''
  ) {
    body.principal = input.principal
  }
  const data = await request<any>('POST', '/v1/resources/copy', body)
  const status = Number(data?.status)
  const taskId = String(data?.taskId ?? data?.id ?? '')
  const done = status === 9
  if (!done && !taskId) throw new Error('复制任务创建成功但未返回任务编号')
  return { status: Number.isFinite(status) ? status : 0, taskId, done }
}

function normalizeCopyProgress(data: any): PanCopyProgress {
  const obj = data && typeof data === 'object' ? data : { progress: data }
  const rawProgress = Number(obj.progress ?? obj.percent ?? obj.rate ?? 0)
  const progress = Number.isFinite(rawProgress)
    ? Math.max(0, Math.min(100, rawProgress))
    : 0
  const rawStatus = obj.status
  const statusText =
    typeof rawStatus === 'string' ? rawStatus.toLowerCase() : ''
  const statusNum = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus)
  const message = String(obj.message || obj.error || obj.errorMessage || '')
  const failed =
    (Number.isFinite(statusNum) && statusNum < 0) ||
    rawProgress < 0 ||
    obj.success === false ||
    obj.failed === true ||
    /fail|error/.test(statusText) ||
    (!!obj.error && obj.success !== true)
  const cancelled =
    obj.cancelled === true ||
    obj.canceled === true ||
    /cancel/.test(statusText)
  const done =
    !failed &&
    !cancelled &&
    (progress >= 100 ||
      statusNum === 9 ||
      statusNum === 100 ||
      /success|done|complete/.test(statusText))
  return {
    progress: done ? 100 : progress,
    status: rawStatus ?? 0,
    done,
    failed,
    cancelled,
    message,
  }
}

/**
 * 查询复制任务进度。
 * 原版静态证据：GET /v1/resources/task/{taskId}/progress → data {progress,...}，
 * progress===100 视为完成；同时兼容 data.status===9/100 等完成态与负值/error 失败态。
 */
export async function copyProgress(taskId: string): Promise<PanCopyProgress> {
  const id = String(taskId || '').trim()
  if (!id) throw new Error('缺少复制任务编号')
  const data = await request<any>(
    'GET',
    `/v1/resources/task/${encodeURIComponent(id)}/progress`,
  )
  return normalizeCopyProgress(data)
}

/** 取消复制任务（原版：POST /v1/resources/task/{taskId}/cancel，JSON {id}） */
export function cancelCopy(taskId: string): Promise<unknown> {
  const id = String(taskId || '').trim()
  if (!id) return Promise.reject(new Error('缺少复制任务编号'))
  return request(
    'POST',
    `/v1/resources/task/${encodeURIComponent(id)}/cancel`,
    { id },
  )
}

/** 列出目录下的子目录（供移动/复制目标树懒加载） */
export async function listChildDirs(dirId: string): Promise<DiskFile[]> {
  const items = await listDir(dirId)
  return items
    .filter(
      (it) =>
        it && it.type === 'D' && !!it.id && it.permissions?.readable !== false,
    )
    .map(panItemToDiskFile)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
}

/** 下载地址（302 前的签名 URL） */
export function downloadUrl(fileId: string): Promise<string> {
  return request<string>('GET', '/v1/sign/download?fileId=' + encodeURIComponent(fileId))
}

/* ============ 历史版本 ============ */

/**
 * 历史版本（新文档模块 `link-module-document` 的实现）：
 *   列表 GET  /v1/files/{fileId}/versions?isLoadDownloadUrl=&offset=&limit=
 *   下载 GET  /v1/file/version/{versionId}/download?fileId=   → data.downloadSign
 *   还原 POST /v1/file/version/{versionId}/restore            {versionId, fileId}
 *
 * 每行都带着文件 id（`id`）和版本记录 id（`versionId`），下载/还原按 `versionId` 定位；
 * 列表第一行即当前版本。旧 openapi 的 `/file/version/*` 同功能，但写接口已被服务端
 * 以 `app.ex.666` 退役，这里只用 pan。
 */
export interface PanFileVersion {
  /** 版本记录 id，下载/还原按它定位 */
  versionId: string
  /** 文件 id（服务端每行都会重复返回） */
  fileId: string
  /** 版本号，用于显示 V1/V2… */
  version: number
  size?: number
  updatedAt?: number | null
  /** 版本产生方式，如「上传」「编辑」 */
  operateName?: string
  /** 操作人 */
  operator?: string
  remark?: string
  permissions?: Record<string, boolean>
}

export interface PanFileVersionList {
  items: PanFileVersion[]
  total: number
}

function normalizeVersion(row: any, fileId: string): PanFileVersion {
  return {
    versionId: String(row?.versionId ?? ''),
    fileId: String(row?.id || fileId),
    version: Number(row?.version) || 0,
    size: typeof row?.size === 'number' ? row.size : undefined,
    updatedAt:
      typeof row?.updatedAt === 'number'
        ? row.updatedAt
        : row?.updatedAt
          ? Date.parse(String(row.updatedAt).replace(' ', 'T'))
          : null,
    operateName: row?.operateName ? String(row.operateName) : undefined,
    operator: row?.creator?.name ? String(row.creator.name) : undefined,
    remark: row?.remark ? String(row.remark) : undefined,
    permissions: row?.permissions,
  }
}

/** 拉一页历史版本；offset 为绝对偏移，用 total 收敛 */
export async function listFileVersions(
  fileId: string,
  offset: number = 0,
  limit: number = 20,
): Promise<PanFileVersionList> {
  const q = new URLSearchParams({
    isLoadDownloadUrl: 'false',
    offset: String(Math.max(0, Math.floor(offset))),
    limit: String(Math.max(1, Math.floor(limit))),
  })
  const json = await requestRaw(
    'GET',
    `/v1/files/${encodeURIComponent(fileId)}/versions?` + q.toString(),
  )
  const rows: any[] = Array.isArray(json.data) ? json.data : []
  return {
    items: rows
      .map((row) => normalizeVersion(row, fileId))
      .filter((item) => !!item.versionId),
    total: Number(json.total) || rows.length,
  }
}

/** 历史版本下载地址（服务端返回签名地址 downloadSign） */
export async function versionDownloadUrl(
  fileId: string,
  versionId: string,
): Promise<string> {
  const data = await request<any>(
    'GET',
    `/v1/file/version/${encodeURIComponent(versionId)}/download?fileId=` +
      encodeURIComponent(fileId),
  )
  const url =
    typeof data === 'string'
      ? data
      : data?.downloadSign || data?.downloadUrl || data?.url
  if (!url) throw new Error('服务端未返回历史版本下载地址')
  return String(url)
}

/** 把某个历史版本还原为当前版本 */
export function restoreFileVersion(
  fileId: string,
  versionId: string,
): Promise<unknown> {
  return request(
    'POST',
    `/v1/file/version/${encodeURIComponent(versionId)}/restore`,
    { versionId, fileId },
  )
}

/** 预览地址 */
export function previewUrl(fileId: string): Promise<string> {
  return request<string>('GET', '/v1/files/' + encodeURIComponent(fileId) + '/preview')
}
