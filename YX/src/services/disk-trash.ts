/**
 * 云盘回收站接口（panServerUri，/pan/v2/trash/*）。
 *
 * 与原版新文档模块 `link-module-document` 一致：
 *   列表     GET  /v2/trash/{rootId}/list?offset=&limit=&sortField=
 *   恢复     POST /v2/trash/restore   JSON { rootId, resourceIds }
 *   永久删除 POST /v2/trash/deleted   JSON { rootId, resourceIds, deleteType: 0 }
 *
 * access_token 放 query；请求统一走 `@tauri-apps/plugin-http` 的 fetch（经 Tauri
 * 网络栈绕过 CORS），不使用浏览器 fetch。错误文案不包含 token 与完整 URL。
 *
 * rootId 规则来自原版 bundle 静态证据（未用生产账号联调）：
 *   - 个人回收站固定 `'private'`；
 *   - 团队回收站为团队 id（groupId/teamId）；
 *   - 部门回收站为部门 id（原版 trashTypeNum=2）；
 *   - 公开文档回收站为分类 id（原版 trashTypeNum=3，tab.id）。
 * 部门/公开的映射抽在 `trashRootId` 内，如联调发现不同只需改这一处；调用方也可以
 * 直接传字符串 rootId 绕过映射。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'

/** 回收站列表条目（字段以服务端实际返回为准，允许缺失） */
export interface PanTrashItem {
  id: string
  name: string
  /** D = 目录，F = 文件 */
  type: 'D' | 'F'
  size?: number
  /** 回收站里的删除时间（原版列表用 createdAt 展示「删除时间」） */
  createdAt?: number | string | null
  /** 若服务端单独返回删除时间则优先展示 */
  deletedAt?: number | string | null
  updatedAt?: number | string | null
  /** 到期提示：-1 无限期、0 已过期、1 今天到期、2 明天到期、N 天后到期 */
  dueTimeInfo?: number
  /** 创建人展示名（原版字段） */
  creatorBy?: string
  creatorId?: string
  creatorName?: string
  /** 删除人展示名（若服务端返回） */
  deletedBy?: string
  deleterId?: string
  parentId?: string
  path?: string
  extension?: string
  permissions?: Record<string, boolean>
}

export interface PanTrashListOptions {
  offset?: number
  limit?: number
  /** 原版取值：createdAt desc|asc、dataName asc|desc */
  sortField?: string
}

export interface PanTrashListResult {
  items: PanTrashItem[]
  total: number
}

/** 回收站根信息：可直接传字符串 rootId，或传当前盘/根列表对象 */
export interface TrashDriveLike {
  kind?: string
  id?: string
  rootId?: string
  teamId?: string
  groupId?: string
  orgId?: string
  departmentId?: string
  classId?: string
  name?: string
}

/** 供弹窗多根切换使用的选项；字段与 DiskDrive 结构兼容 */
export interface TrashRootOption extends TrashDriveLike {
  name: string
}

export type TrashDriveInput = string | TrashDriveLike

/**
 * 把当前盘/根信息折算成回收站 rootId。
 *
 * - 字符串：视为调用方直接传入的 rootId，原样返回；
 * - 对象带 rootId：优先使用显式 rootId；
 * - 个人盘：`'private'`；
 * - 团队盘：teamId / groupId（或非路径形式的 id）；
 * - 部门/公开：待联调，暂按部门 id / 分类 id 映射（见文件头注释）。
 */
export function trashRootId(drive: TrashDriveInput): string {
  if (typeof drive === 'string') {
    const root = drive.trim()
    if (!root) throw new Error('缺少回收站 rootId')
    return root
  }
  const explicit = String(drive?.rootId || '').trim()
  if (explicit) return explicit

  const kind = String(drive?.kind || '').trim().toLowerCase()
  const id = String(drive?.id || '').trim()
  // 盘入口 id 可能是 /Private、/Team、/Org、/Public/<classId> 这类路由路径，不能当 rootId
  const realId = id && !id.startsWith('/') ? id : ''

  if (!kind) {
    if (realId) return realId
    throw new Error('缺少回收站 rootId')
  }
  if (kind === 'private' || kind === 'user' || kind === 'personal') {
    return 'private'
  }
  if (kind === 'team' || kind === 'group') {
    const root = String(drive?.teamId || drive?.groupId || realId || '').trim()
    if (root) return root
    throw new Error('团队回收站需要传入 teamId/groupId（或直接传 rootId）')
  }
  if (kind === 'org' || kind === 'department' || kind === 'dept') {
    // 待联调：原版部门回收站使用部门 id（trashTypeNum=2）
    const root = String(drive?.orgId || drive?.departmentId || realId || '').trim()
    if (root) return root
    throw new Error('部门回收站需要传入部门 id（或直接传 rootId）')
  }
  if (kind === 'public') {
    // 待联调：原版公开文档回收站使用分类 id（trashTypeNum=3）
    const root = String(drive?.classId || realId || '').trim()
    if (root) return root
    throw new Error('公开文档回收站需要传入分类 id（或直接传 rootId）')
  }
  if (kind === 'shared' || kind === 'myshare') {
    throw new Error('共享协作没有回收站')
  }
  if (realId) return realId
  throw new Error('缺少回收站 rootId')
}

function base(): string {
  const b = String(getServerPaths().panServerUri || '').replace(/\/+$/, '')
  if (!b) throw new Error('缺少 panServerUri，无法访问回收站')
  return b
}

/** 错误文案脱敏：不暴露 token 与完整请求地址 */
function sanitizeErrorText(text: string): string {
  return String(text || '')
    .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=***')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[请求地址]')
    .trim()
    .slice(0, 200)
}

function buildErrorMessage(json: any, status: number, text: string): string {
  const serverMsg =
    json && typeof json === 'object'
      ? json.message || json.msg || json.error || json.err
      : ''
  if (serverMsg) {
    return '回收站操作失败：' + sanitizeErrorText(String(serverMsg))
  }
  if (status === 401) return '登录状态已过期，请重新登录'
  if (status === 403) return '没有权限访问该回收站'
  if (status === 404) return '回收站接口不可用或资源已失效'
  if (status >= 500) {
    return `回收站服务暂时不可用（HTTP ${status}），请稍后重试`
  }
  if (json && typeof json === 'object' && json.code !== undefined) {
    const code = Number(json.code)
    if (Number.isFinite(code) && code !== 200) {
      return `回收站操作失败（错误码 ${code}）`
    }
  }
  const snippet = sanitizeErrorText(text)
  return snippet
    ? `回收站请求失败（HTTP ${status}）：${snippet.slice(0, 80)}`
    : `回收站请求失败（HTTP ${status}）`
}

async function requestRaw(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  retried = false,
): Promise<any> {
  const token = authService.getAccessToken()
  if (!token) throw new Error('未登录或登录已过期，请重新登录')
  const sep = path.includes('?') ? '&' : '?'
  const url = base() + path + sep + 'access_token=' + encodeURIComponent(token)

  let resp: Awaited<ReturnType<typeof fetch>>
  try {
    resp = await fetch(url, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error('回收站网络请求失败，请检查网络连接后重试')
  }

  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应 */
  }

  if (resp.status === 401 && !retried) {
    const fresh = await authService.refreshToken()
    if (fresh) return requestRaw(method, path, body, true)
  }

  const code =
    json && typeof json === 'object' && !Array.isArray(json)
      ? Number(json.code)
      : NaN
  if (!resp.ok || !json || code !== 200) {
    throw new Error(buildErrorMessage(json, resp.status, text))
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

function toTimeValue(value: unknown): number | string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return null
}

function normalizeType(value: unknown): 'D' | 'F' {
  const t = String(value ?? '').trim().toUpperCase()
  if (t === 'D' || t === 'DIR' || t === 'DIRECTORY' || t === 'FOLDER') return 'D'
  return 'F'
}

function personName(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const name = obj.name ?? obj.userName ?? obj.displayName ?? obj.loginId
    if (typeof name === 'string' && name.trim()) return name.trim()
    if (typeof name === 'number') return String(name)
  }
  return undefined
}

function personId(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const id = obj.id ?? obj.userId
    if (typeof id === 'string' && id.trim()) return id.trim()
    if (typeof id === 'number') return String(id)
  }
  return undefined
}

function normalizePermissions(value: unknown): Record<string, boolean> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return { ...(value as Record<string, boolean>) }
}

function normalizeTrashItem(row: any): PanTrashItem | null {
  const id = String(row?.id ?? '').trim()
  if (!id) return null
  const creatorBy = personName(row?.creatorBy) || personName(row?.creator)
  const creatorName =
    creatorBy ||
    personName(row?.creatorName) ||
    personName(row?.creator)
  const creatorId =
    personId(row?.creatorId) || personId(row?.creator)
  const deletedBy =
    personName(row?.deletedBy) ||
    personName(row?.deleterBy) ||
    personName(row?.deleteBy) ||
    personName(row?.updatorBy)
  const deleterId =
    personId(row?.deleterId) ||
    personId(row?.deletedById) ||
    personId(row?.deleterBy) ||
    personId(row?.updatorBy)
  const extension =
    typeof row?.extension === 'string' && row.extension.trim()
      ? row.extension.trim()
      : typeof row?.fileExt === 'string' && row.fileExt.trim()
        ? row.fileExt.trim()
        : undefined

  return {
    id,
    name: String(row?.name ?? '').trim() || '未命名',
    type: normalizeType(row?.type),
    size: toFiniteNumber(row?.size),
    createdAt: toTimeValue(row?.createdAt),
    deletedAt: toTimeValue(row?.deletedAt ?? row?.deleteTime),
    updatedAt: toTimeValue(row?.updatedAt),
    dueTimeInfo: toFiniteNumber(row?.dueTimeInfo),
    creatorBy,
    creatorId,
    creatorName,
    deletedBy,
    deleterId,
    parentId: row?.parentId != null ? String(row.parentId) : undefined,
    path: typeof row?.path === 'string' && row.path ? row.path : undefined,
    extension,
    permissions: normalizePermissions(row?.permissions),
  }
}

/**
 * 拉取回收站列表。
 * 响应 `{ code, data, total }`，offset 为绝对偏移。
 */
export async function listTrash(
  rootId: string,
  options: PanTrashListOptions = {},
): Promise<PanTrashListResult> {
  const root = String(rootId || '').trim()
  if (!root) throw new Error('缺少回收站 rootId')
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const sortField =
    String(options.sortField || 'createdAt desc').trim() || 'createdAt desc'
  const query = new URLSearchParams({
    offset: String(offset),
    limit: String(limit),
    sortField,
  })
  const json = await requestRaw(
    'GET',
    `/v2/trash/${encodeURIComponent(root)}/list?` + query.toString(),
  )
  const rows: any[] = Array.isArray(json.data) ? json.data : []
  const items = rows
    .map(normalizeTrashItem)
    .filter((item): item is PanTrashItem => !!item)
  const totalValue = toFiniteNumber(json.total)
  return {
    items,
    total: totalValue !== undefined ? totalValue : items.length,
  }
}

function normalizeIds(resourceIds: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of resourceIds || []) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** 恢复回收站条目到原位置 */
export async function restoreTrash(
  rootId: string,
  resourceIds: string[],
): Promise<void> {
  const root = String(rootId || '').trim()
  if (!root) throw new Error('缺少回收站 rootId')
  const ids = normalizeIds(resourceIds)
  if (!ids.length) throw new Error('请选择要恢复的条目')
  await requestRaw('POST', '/v2/trash/restore', {
    rootId: root,
    resourceIds: ids,
  })
}

/** 永久删除回收站条目（原版固定 deleteType=0） */
export async function permanentDeleteTrash(
  rootId: string,
  resourceIds: string[],
): Promise<void> {
  const root = String(rootId || '').trim()
  if (!root) throw new Error('缺少回收站 rootId')
  const ids = normalizeIds(resourceIds)
  if (!ids.length) throw new Error('请选择要永久删除的条目')
  await requestRaw('POST', '/v2/trash/deleted', {
    rootId: root,
    resourceIds: ids,
    deleteType: 0,
  })
}
