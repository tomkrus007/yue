/**
 * 云盘授权管理接口（panServerUri，/pan/v1）。
 *
 * 接口来自原版 `link-module-document` 的 `u.api` 定义与 `api` 封装：
 *   GET  /v1/permissions/resource?resourceId=&resourceType=&access_token=
 *   GET  /v1/permissions/definitions?scope=1&access_token=
 *   GET  /v1/permissions/roles?scope=1&access_token=
 *   POST /v1/permissions/grant     {resourceId,resourceType,principalPermissions,revoked}
 *   POST /v1/permissions/revoke    {resourceId,resourceType,revoked}
 *
 * 实测/静态证据要点（见原版 bundle）：
 * - `getPermissionResource(e, t)` 传 query `{resourceId: e, resourceType: t}`，
 *   `data` 返回 `{permissions, inheritedPermissions, owners}`；`permissions` 为当前资源
 *   直接授权（可修改/撤销），`inheritedPermissions` 为上级目录继承（只读，含 effective 标记）。
 * - `getPermissionDefinitions(scope)` / `getPermissionRole(scope)` 都传 query `{scope}`，
 *   文档模块固定 scope=1；`data` 为数组。
 * - 授权对象 `principalPermissions` 的 `id` 用搜索接口返回的**不带前缀** id
 *   （用户 userId / 团队 groupId / 部门 orgId），`code` 为 `user` / `team` / `department`
 *   （原版还有 `tenant` 表示全体成员）。服务端返回的授权条目 `id` 通常带 `U/G/D/T`
 *   前缀，撤销时按返回的 `id` 原样回传。
 * - `permissionGrant(resourceId, resourceType, principalPermissions, revoked)` 的请求体
 *   同时带 `revoked`（可为空数组）；`permissionRevoke(resourceId, resourceType, revoked)`
 *   的 `revoked` 条目为 `{id, code}`。
 * - 原版权限接口不带分享头；这里的 `shareId/shareType` 仅作为可选兼容参数，传入时
 *   透传到 query/body（GET 也会附带 `x-share-id` / `xShareId` 兼容头），不传则保持原版请求形状。
 *
 * 所有请求走 `@tauri-apps/plugin-http` 的 fetch（绕过 WebView CORS），access_token 放 query，
 * 与 `disk-pan.ts` 一致；401 时刷新一次 token 重放。错误统一为中文，且不会把带
 * access_token 的 URL 原样拼进提示。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { getServerPaths } from './config'

export type PanPermissionQueryValue = string | number | boolean | undefined

export type PanPermissionQuery = Record<string, PanPermissionQueryValue>

/** 授权对象类型：原版文档权限使用 user/team/department/tenant，这里额外兼容 group */
export type PanPermissionPrincipalCode =
  | 'user'
  | 'team'
  | 'department'
  | 'group'
  | 'tenant'
  | (string & {})

export interface PermissionDefinition {
  code: string
  name: string
  description?: string
  /** 勾选该权限时必须同时包含的基础权限 code（原版 baseOnDefinitions） */
  baseOnDefinitions: string[]
  system?: boolean
  raw?: Record<string, unknown>
}

export interface PermissionRole {
  id: string
  name: string
  description?: string
  system?: boolean
  raw?: Record<string, unknown>
}

/** 资源上的授权条目（当前授权 / 继承权限 / 拥有者共用，字段按原版返回做宽松归一） */
export interface PermissionEntry {
  /** 服务端返回的授权对象 id；撤销时原样回传（通常带 U/G/D/T 前缀） */
  id: string
  /** 去掉前缀后的原始 id（便于与搜索结果的 id 比较） */
  originId?: string
  /** user / team / department / group / tenant */
  code: PanPermissionPrincipalCode
  name?: string
  roleId?: string | null
  roleName?: string
  role?: { id?: string; name?: string } | null
  /** 自定义权限定义 code 列表；非空时界面显示「自定义」 */
  customPermissions: string[]
  /** 是否生效；继承条目可能为 false */
  effective?: boolean
  /** 是否不可撤销/不可变更 */
  immutable?: boolean
  /** 是否来自上级目录继承 */
  inherit?: boolean
  /** 是否用户手动添加（原版编辑态字段，服务端响应通常没有） */
  userAdd?: boolean
  raw?: Record<string, unknown>
}

export interface PermissionResource {
  resourceId?: string
  resourceType?: string
  /** 当前资源直接授权 */
  permissions: PermissionEntry[]
  /** 继承自上级目录的授权（只读） */
  inheritedPermissions: PermissionEntry[]
  /** 拥有者（只读） */
  owners: PermissionEntry[]
  raw?: Record<string, unknown>
}

/** grant 的授权对象；id 用搜索结果的原始 id（不带前缀） */
export interface PermissionPrincipal {
  id: string
  code: PanPermissionPrincipalCode
  /** 角色 id；自定义权限时可传 null 或不传 */
  roleId?: string | null
  /** 自定义权限定义 code 列表；角色授权传空数组 */
  customPermissions?: string[]
}

/** revoke 的条目：原版只传 {id, code} */
export interface PermissionRevokePrincipal {
  id: string
  code: PanPermissionPrincipalCode
}

export interface PermissionResourceQuery {
  resourceId?: string
  resourceType?: string
  /** 可选分享上下文（兼容参数） */
  shareId?: string
  shareType?: string
  [key: string]: PanPermissionQueryValue
}

export interface PermissionGrantPayload {
  resourceId: string
  resourceType: string
  principalPermissions: PermissionPrincipal[]
  /** 原版 grant 请求体也带 revoked，可为空数组 */
  revoked?: PermissionRevokePrincipal[]
  shareId?: string
  shareType?: string
}

export interface PermissionRevokePayload {
  resourceId: string
  resourceType: string
  revoked: PermissionRevokePrincipal[]
  shareId?: string
  shareType?: string
}

export class PanPermissionError extends Error {
  status?: number
  code?: number

  constructor(message: string, meta: { status?: number; code?: number } = {}) {
    super(message)
    this.name = 'PanPermissionError'
    this.status = meta.status
    this.code = meta.code
  }

  /** 是否为无权限类错误（HTTP 403 / 业务 403 / 45111001） */
  get forbidden(): boolean {
    return (
      this.status === 403 ||
      this.code === 403 ||
      this.code === 45111001 ||
      /没有权限|权限不足|无权/.test(this.message)
    )
  }
}

function base(): string {
  const b = String(getServerPaths().panServerUri || '').replace(/\/+$/, '')
  if (!b) throw new PanPermissionError('缺少 panServerUri')
  return b
}

/** 抹掉错误文本中可能出现的凭证（access_token / Bearer） */
function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/((?:access_token|refresh_token)=)[^&\s"'`]+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
}

function panErrorMessage(status: number, json: any, text: string): string {
  const raw = String(
    (json && (json.message || json.msg || json.error || json.err)) || '',
  ).trim()
  const code = json ? Number(json.code) : NaN
  if (code === 401 || status === 401) return '登录已过期，请重新登录'
  if (code === 403 || status === 403 || code === 45111001) {
    return '没有权限执行该操作'
  }
  if (code === 404 || status === 404) return '资源不存在或已被删除'
  if (/parameter parsing failed|params?\.?invalid/i.test(raw)) {
    return '请求参数不正确，请稍后重试'
  }
  if (raw) return redactSecrets(raw)
  if (Number.isFinite(code) && code !== 200) {
    return `云盘授权请求失败（业务码 ${code}）`
  }
  if (status >= 500) return '云盘服务暂时不可用，请稍后重试'
  if (text) {
    return `云盘授权请求失败（HTTP ${status}）：${redactSecrets(text).slice(0, 120)}`
  }
  return `云盘授权请求失败（HTTP ${status}）`
}

function buildUrl(
  path: string,
  query: PanPermissionQuery | undefined,
  token: string,
): string {
  const normalizedPath = path.startsWith('/') ? path : '/' + path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null) continue
    const str = String(value).trim()
    if (!str) continue
    params.set(key, str)
  }
  // 云盘接口只认 query 里的 access_token
  params.set('access_token', token || '')
  return base() + normalizedPath + '?' + params.toString()
}

interface PanRequestOptions {
  method: 'GET' | 'POST'
  path: string
  query?: PanPermissionQuery
  body?: Record<string, unknown>
  shareId?: string
}

async function panRequestRaw(options: PanRequestOptions): Promise<any> {
  const doFetch = async (accessToken: string) => {
    const url = buildUrl(options.path, options.query, accessToken)
    try {
      return await fetch(url, {
        method: options.method,
        headers: {
          ...(options.body !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...(options.shareId
            ? { 'x-share-id': options.shareId, xShareId: options.shareId }
            : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      })
    } catch (err: any) {
      const msg = String(err?.message || err || '')
      throw new PanPermissionError(
        /[\u4e00-\u9fa5]/.test(msg)
          ? redactSecrets(msg)
          : '无法连接云盘服务，请检查网络后重试',
      )
    }
  }

  let resp = await doFetch(authService.getAccessToken())
  if (resp.status === 401) {
    let fresh: string | null = null
    try {
      fresh = await authService.refreshToken()
    } catch {
      fresh = null
    }
    if (fresh) resp = await doFetch(fresh)
  }

  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* 非 JSON 响应（例如 SSO 登录页） */
  }
  const code = json && typeof json === 'object' ? Number(json.code) : NaN
  if (!resp.ok || !json || !Number.isFinite(code) || code !== 200) {
    throw new PanPermissionError(panErrorMessage(resp.status, json, text), {
      status: resp.status,
      code: Number.isFinite(code) ? code : undefined,
    })
  }
  return json
}

/* ============ 归一化 / 兼容辅助 ============ */

export function normalizePrincipalCode(code: unknown): PanPermissionPrincipalCode {
  const raw = String(code ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (raw === '1' || raw === '5' || raw === 'user' || raw === 'users' || raw === 'person') {
    return 'user'
  }
  if (raw === '2' || raw === 'team' || raw === 'teams') return 'team'
  if (
    raw === '4' ||
    raw === 'department' ||
    raw === 'departments' ||
    raw === 'org' ||
    raw === 'organization'
  ) {
    return 'department'
  }
  if (raw === 'group' || raw === 'groups') return 'group'
  if (raw === 'tenant' || raw === 'all') return 'tenant'
  return raw
}

export function inferPrincipalCodeFromId(id: string): PanPermissionPrincipalCode {
  const first = String(id || '').trim().charAt(0).toUpperCase()
  if (first === 'U') return 'user'
  if (first === 'D') return 'department'
  if (first === 'T') return 'tenant'
  if (first === 'G') return 'team'
  return ''
}

function expectedPrincipalPrefix(code: unknown): string {
  switch (normalizePrincipalCode(code)) {
    case 'user':
      return 'U'
    case 'department':
      return 'D'
    case 'tenant':
      return 'T'
    case 'team':
    case 'group':
      return 'G'
    default:
      return ''
  }
}

/** 服务端权限条目的 id 通常带 U/G/D/T 前缀，比较/展示前去掉一个前缀 */
export function stripPermissionPrincipalPrefix(id: string, code?: unknown): string {
  const value = String(id || '').trim()
  const expected = code !== undefined ? expectedPrincipalPrefix(code) : ''
  if (expected) {
    return value.length > 1 && value.charAt(0).toUpperCase() === expected
      ? value.slice(1)
      : value
  }
  if (value.length > 1 && /^[UGDT]/i.test(value)) return value.slice(1)
  return value
}

export function permissionIdsMatch(a: string, b: string): boolean {
  const left = String(a || '').trim()
  const right = String(b || '').trim()
  if (!left || !right) return false
  if (left === right) return true
  const leftStripped = stripPermissionPrincipalPrefix(left)
  const rightStripped = stripPermissionPrincipalPrefix(right)
  // 一侧带 U/G/D/T 前缀、另一侧不带（搜索接口返回的是无前缀 id）
  if (leftStripped === right) return true
  if (left === rightStripped) return true
  return (
    leftStripped === rightStripped &&
    left.length === right.length &&
    left !== right
  )
}

export function principalKindLabel(code: string): string {
  switch (normalizePrincipalCode(code)) {
    case 'user':
      return '用户'
    case 'team':
      return '团队'
    case 'department':
      return '部门'
    case 'group':
      return '群组'
    case 'tenant':
      return '全体成员'
    default:
      return code ? String(code) : '成员'
  }
}

/** 授权条目的唯一键（用于 v-for / 去重） */
export function permissionEntryKey(
  entry: Pick<PermissionEntry, 'id' | 'code' | 'name'>,
): string {
  return `${entry.code || ''}:${entry.id || entry.name || ''}`
}

export interface PermissionResourceKeyInput {
  resourceId: string
  resourceType?: string
  shareId?: string
  shareType?: string
}

/**
 * 资源授权缓存的稳定键。
 * 兼容 `permissionResourceKey(resourceId, resourceType?, shareId?, shareType?)`
 * 与 `permissionResourceKey({resourceId, resourceType, shareId, shareType})`。
 */
export function permissionResourceKey(
  resourceIdOrInput: string | PermissionResourceKeyInput,
  resourceType = 'D',
  shareId = '',
  shareType = '',
): string {
  const input =
    typeof resourceIdOrInput === 'string'
      ? { resourceId: resourceIdOrInput, resourceType, shareId, shareType }
      : resourceIdOrInput || { resourceId: '' }
  const id = String(input.resourceId || '').trim()
  const type = String(input.resourceType || 'D').trim()
  const sid = String(input.shareId || '').trim()
  const st = String(input.shareType || '').trim()
  return sid ? `${type}:${id}#${st}:${sid}` : `${type}:${id}`
}

function extractArray(data: any, keys: string[]): any[] {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (const key of keys) {
      if (Array.isArray(data[key])) return data[key]
    }
  }
  return []
}

export function normalizePermissionDefinition(raw: any): PermissionDefinition {
  const obj = raw && typeof raw === 'object' ? raw : {}
  const code = String(
    obj.code ?? obj.permissionCode ?? obj.definitionCode ?? obj.value ?? '',
  ).trim()
  const name = String(
    obj.name ?? obj.permissionName ?? obj.label ?? obj.title ?? code,
  ).trim()
  const basesRaw = Array.isArray(obj.baseOnDefinitions)
    ? obj.baseOnDefinitions
    : Array.isArray(obj.basedOnDefinitions)
      ? obj.basedOnDefinitions
      : []
  const baseOnDefinitions = basesRaw
    .map((item: any) =>
      typeof item === 'string'
        ? item
        : String(item?.code ?? item?.permissionCode ?? item?.value ?? ''),
    )
    .map((v: string) => v.trim())
    .filter(Boolean)
  return {
    code,
    name: name || code,
    description: obj.description ? String(obj.description) : undefined,
    baseOnDefinitions,
    system: obj.system === true ? true : undefined,
    raw: obj,
  }
}

export function normalizePermissionDefinitions(data: any): PermissionDefinition[] {
  return extractArray(data, [
    'definitions',
    'permissions',
    'list',
    'items',
    'records',
    'data',
  ])
    .map(normalizePermissionDefinition)
    .filter((item: PermissionDefinition) => !!item.code)
}

export function normalizePermissionRole(raw: any): PermissionRole {
  const obj = raw && typeof raw === 'object' ? raw : {}
  const id = String(obj.id ?? obj.roleId ?? obj.code ?? '').trim()
  const name = String(
    obj.name ?? obj.roleName ?? obj.label ?? obj.title ?? id,
  ).trim()
  return {
    id,
    name: name || id,
    description: obj.description ? String(obj.description) : undefined,
    system: obj.system === true ? true : undefined,
    raw: obj,
  }
}

export function normalizePermissionRoles(data: any): PermissionRole[] {
  return extractArray(data, ['roles', 'list', 'items', 'records', 'data'])
    .map(normalizePermissionRole)
    .filter((item: PermissionRole) => !!item.id)
}

function normalizeCustomPermissions(raw: any): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const code = String(
      typeof item === 'string'
        ? item
        : (item?.code ?? item?.permissionCode ?? item?.value ?? ''),
    ).trim()
    if (!code || seen.has(code)) continue
    seen.add(code)
    out.push(code)
  }
  return out
}

export function normalizePermissionEntry(
  raw: any,
  options: { inherited?: boolean } = {},
): PermissionEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const roleObj =
    raw.role && typeof raw.role === 'object' ? (raw.role as Record<string, any>) : null
  const id = String(
    raw.id ??
      raw.principalId ??
      raw.userId ??
      raw.orgId ??
      raw.groupId ??
      raw.tenantId ??
      '',
  ).trim()
  const name = String(
    raw.name ??
      raw.principalName ??
      raw.userName ??
      raw.displayName ??
      raw.title ??
      '',
  ).trim()
  if (!id && !name) return null

  const codeRaw =
    raw.code ?? raw.principalType ?? raw.type ?? roleObj?.code ?? ''
  const code = normalizePrincipalCode(
    codeRaw || inferPrincipalCodeFromId(id),
  )
  const roleIdRaw = raw.roleId ?? roleObj?.id
  const roleId =
    roleIdRaw === null
      ? null
      : roleIdRaw !== undefined && roleIdRaw !== ''
        ? String(roleIdRaw)
        : undefined
  const roleTextRaw = typeof raw.role === 'string' ? raw.role.trim() : ''
  const roleNameRaw = raw.roleName ?? roleObj?.name ?? roleTextRaw
  const roleName =
    roleNameRaw !== undefined && roleNameRaw !== null && String(roleNameRaw).trim()
      ? String(roleNameRaw).trim()
      : undefined
  const customPermissions = normalizeCustomPermissions(
    raw.customPermissions ?? raw.customPermission ?? raw.definitionCodes,
  )
  const effective =
    raw.effective === false || raw.effective === 0 ? false : true
  const originIdRaw = raw.originId
  const originId =
    originIdRaw !== undefined && originIdRaw !== null && String(originIdRaw).trim()
      ? String(originIdRaw).trim()
      : stripPermissionPrincipalPrefix(id, code)

  const role =
    roleId || roleName
      ? { id: roleId || undefined, name: roleName }
      : raw.role && typeof raw.role === 'object'
        ? {
            id: roleObj?.id !== undefined ? String(roleObj.id) : undefined,
            name: roleObj?.name !== undefined ? String(roleObj.name) : undefined,
          }
        : null

  return {
    id,
    originId: originId && originId !== id ? originId : undefined,
    code,
    name: name || id,
    roleId,
    roleName,
    role,
    customPermissions,
    effective,
    immutable: raw.immutable === true,
    inherit: options.inherited === true || raw.inherit === true || raw.inherited === true,
    userAdd: raw.userAdd === true,
    raw,
  }
}

export function normalizePermissionResource(raw: any): PermissionResource {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, any>)
      : {}
  const permissionsRaw = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.permissions)
      ? obj.permissions
      : Array.isArray(obj.currentPermissions)
        ? obj.currentPermissions
        : Array.isArray(obj.current)
          ? obj.current
          : []
  const inheritedRaw = Array.isArray(obj.inheritedPermissions)
    ? obj.inheritedPermissions
    : Array.isArray(obj.inherited)
      ? obj.inherited
      : Array.isArray(obj.inheritPermissions)
        ? obj.inheritPermissions
        : []
  const ownersRaw = Array.isArray(obj.owners)
    ? obj.owners
    : Array.isArray(obj.ownerPermissions)
      ? obj.ownerPermissions
      : []

  const normalizeList = (
    list: any[],
    inherited: boolean,
  ): PermissionEntry[] =>
    list
      .map((item: any) => normalizePermissionEntry(item, { inherited }))
      .filter((item): item is PermissionEntry => !!item)

  return {
    resourceId:
      obj.resourceId !== undefined && obj.resourceId !== null
        ? String(obj.resourceId)
        : undefined,
    resourceType:
      obj.resourceType !== undefined && obj.resourceType !== null
        ? String(obj.resourceType)
        : undefined,
    permissions: normalizeList(permissionsRaw, false),
    inheritedPermissions: normalizeList(inheritedRaw, true),
    owners: normalizeList(ownersRaw, false),
    raw: raw && typeof raw === 'object' && !Array.isArray(raw) ? obj : undefined,
  }
}

/* ============ 接口实现 ============ */

function buildResourceQuery(
  resourceId: string,
  resourceTypeOrParams?: string | PermissionResourceQuery,
  extra?: PermissionResourceQuery,
): PanPermissionQuery {
  const id = String(resourceId || '').trim()
  if (!id) throw new PanPermissionError('缺少资源标识')
  let params: PermissionResourceQuery = {}
  if (typeof resourceTypeOrParams === 'string') {
    params = { ...(extra || {}) }
    const rt = resourceTypeOrParams.trim()
    if (rt) params.resourceType = rt
  } else if (resourceTypeOrParams && typeof resourceTypeOrParams === 'object') {
    params = { ...resourceTypeOrParams, ...(extra || {}) }
  } else if (extra) {
    params = { ...extra }
  }
  const query: PanPermissionQuery = { resourceId: id }
  if (params.resourceType) query.resourceType = params.resourceType
  if (params.shareId) query.shareId = params.shareId
  if (params.shareType) query.shareType = params.shareType
  for (const [key, value] of Object.entries(params)) {
    if (
      key === 'resourceId' ||
      key === 'resourceType' ||
      key === 'shareId' ||
      key === 'shareType'
    ) {
      continue
    }
    if (value !== undefined) query[key] = value
  }
  return query
}

/**
 * 查询资源当前授权。
 * 兼容 `getPermissionResource(resourceId, resourceType?, extra?)`、
 * `getPermissionResource(resourceId, {resourceType, shareId, shareType})`
 * 与 `getPermissionResource({resourceId, ...})`。
 */
export function getPermissionResource(
  resourceId: string,
  resourceTypeOrParams?: string | PermissionResourceQuery,
  extra?: PermissionResourceQuery,
): Promise<PermissionResource>
export function getPermissionResource(
  params: PermissionResourceQuery & { resourceId: string },
): Promise<PermissionResource>
export async function getPermissionResource(
  resourceIdOrParams: string | (PermissionResourceQuery & { resourceId: string }),
  resourceTypeOrParams?: string | PermissionResourceQuery,
  extra?: PermissionResourceQuery,
): Promise<PermissionResource> {
  let query: PanPermissionQuery
  if (typeof resourceIdOrParams === 'string') {
    query = buildResourceQuery(resourceIdOrParams, resourceTypeOrParams, extra)
  } else {
    const params: PermissionResourceQuery = { ...(resourceIdOrParams || {}) }
    const id = String(params.resourceId || '').trim()
    delete params.resourceId
    query = buildResourceQuery(id, params, extra)
  }
  const json = await panRequestRaw({
    method: 'GET',
    path: '/v1/permissions/resource',
    query,
    shareId:
      typeof query.shareId === 'string' && query.shareId ? query.shareId : undefined,
  })
  return normalizePermissionResource(json?.data)
}

/** 权限定义列表；文档模块固定 scope=1 */
export async function getPermissionDefinitions(
  scope: number | string = 1,
): Promise<PermissionDefinition[]> {
  const json = await panRequestRaw({
    method: 'GET',
    path: '/v1/permissions/definitions',
    query: { scope },
  })
  return normalizePermissionDefinitions(json?.data)
}

/** 角色列表（如 禁止访问者 / 预览者 / 编辑者 / 管理者）；文档模块固定 scope=1 */
export async function getPermissionRoles(
  scope: number | string = 1,
): Promise<PermissionRole[]> {
  const json = await panRequestRaw({
    method: 'GET',
    path: '/v1/permissions/roles',
    query: { scope },
  })
  return normalizePermissionRoles(json?.data)
}

function toGrantPrincipal(principal: PermissionPrincipal): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: String(principal.id || '').trim(),
    code: normalizePrincipalCode(principal.code),
  }
  if (principal.roleId !== undefined) out.roleId = principal.roleId
  out.customPermissions = Array.isArray(principal.customPermissions)
    ? principal.customPermissions.map((c) => String(c || '').trim()).filter(Boolean)
    : []
  return out
}

function toRevokePrincipal(
  principal: PermissionRevokePrincipal,
): Record<string, unknown> {
  return {
    id: String(principal.id || '').trim(),
    code: normalizePrincipalCode(principal.code),
  }
}

function requireResource(
  payload: { resourceId: string; resourceType: string },
  label: string,
): { resourceId: string; resourceType: string } {
  const resourceId = String(payload.resourceId || '').trim()
  if (!resourceId) throw new PanPermissionError('缺少资源标识')
  const resourceType = String(payload.resourceType || '').trim()
  if (!resourceType) throw new PanPermissionError(`缺少资源类型，无法${label}`)
  return { resourceId, resourceType }
}

/**
 * 授权（添加/修改授权对象）。
 * 原版请求体：{resourceId, resourceType, principalPermissions, revoked}。
 */
export async function grantPermission(
  payload: PermissionGrantPayload,
): Promise<unknown> {
  const { resourceId, resourceType } = requireResource(payload, '授权')
  const principalPermissions = (payload.principalPermissions || [])
    .map(toGrantPrincipal)
    .filter((p) => !!p.id)
  const revoked = (payload.revoked || [])
    .map(toRevokePrincipal)
    .filter((p) => !!p.id)
  if (!principalPermissions.length && !revoked.length) {
    throw new PanPermissionError('缺少授权对象')
  }
  const body: Record<string, unknown> = {
    resourceId,
    resourceType,
    principalPermissions,
    revoked,
  }
  if (payload.shareId) body.shareId = payload.shareId
  if (payload.shareType) body.shareType = payload.shareType
  const json = await panRequestRaw({
    method: 'POST',
    path: '/v1/permissions/grant',
    body,
    shareId: payload.shareId,
  })
  return json?.data ?? null
}

/**
 * 撤销授权。
 * 原版请求体：{resourceId, resourceType, revoked: [{id, code}]}。
 */
export async function revokePermission(
  payload: PermissionRevokePayload,
): Promise<unknown> {
  const { resourceId, resourceType } = requireResource(payload, '撤销授权')
  const revoked = (payload.revoked || [])
    .map(toRevokePrincipal)
    .filter((p) => !!p.id)
  if (!revoked.length) throw new PanPermissionError('缺少要撤销的授权对象')
  const body: Record<string, unknown> = { resourceId, resourceType, revoked }
  if (payload.shareId) body.shareId = payload.shareId
  if (payload.shareType) body.shareType = payload.shareType
  const json = await panRequestRaw({
    method: 'POST',
    path: '/v1/permissions/revoke',
    body,
    shareId: payload.shareId,
  })
  return json?.data ?? null
}

/** 原版方法名兼容别名 */
export const getPermissionRole = getPermissionRoles
export const permissionGrant = grantPermission
export const permissionRevoke = revokePermission
