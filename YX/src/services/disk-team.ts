/**
 * 云盘团队管理服务（F6）—— 逆向自原版 link-module-document 模块
 *
 * 端点全部走配置中心下发的 UAM 地址 `{uamApiUri}`，鉴权与请求头对齐现有
 * `group-client.ts`（Authorization: Bearer + version/displayVersion/ClientType/deviceId/
 * Accept-Language/X-Requested-With）；不把 token 写进 URL，错误文案也不回显 URL/token。
 *
 * 已核对原版 bundle（link-module-document.umd.min.js）的调用：
 *   getAllSpace          GET  {uamApiUri}/v3/groups/formal/page
 *                            （原版在参数上强制 scope=1、isCount=true；云盘列表另带 pinToPan）
 *   getGroupDetails      GET  {uamApiUri}/v2/groups/{groupId}/details
 *   getGroupUserList     GET  {uamApiUri}/v1/groups/{groupId}/users
 *                            query: { keyword, offset, limit, groupId, isCount: true }
 *   getTemplateId        GET  {uamApiUri}/v1/ms_template/global/details
 *   createTeam           POST {uamApiUri}/v3/groups/create
 *                            JSON: { name, templateId, users: [{ id }], sceneType }
 *   modifyGroupInfo      POST {uamApiUri}/v2/groups/{groupId}/update
 *                            JSON: { name?, sceneType? }（原版仅在有值时带字段）
 *   addGroupMembers      POST {uamApiUri}/v2/groups/{groupId}/members
 *                            JSON: { users: [{ id, userId, nickName?, idType: 1, memRole: 0 }], showTip: 0 }
 *   deleteGroupMembers   POST {uamApiUri}/v2/groups/{groupId}/members/delete
 *                            JSON: { users: [{ id }], showTip: 0 }
 *   setAdmin             POST {uamApiUri}/v2/groups/{groupId}/admin/set       JSON: { id: userId }
 *   cancelAdmin          POST {uamApiUri}/v2/groups/{groupId}/admin/cancel    JSON: { id: userId }
 *   transferGroup        POST {uamApiUri}/v2/groups/{groupId}/transfer        JSON: { userId }
 *   dismissGroup         POST {uamApiUri}/v2/groups/{groupId}/dismiss         body: null
 *   updateGroupInfos     POST {uamApiUri}/v3/groups/{groupId}/update
 *                            JSON: { sceneType }；原版 Pin/取消 Pin 封装
 *                            （组件里的 Pe / 导出的 Kb）传 2=钉到云盘、1=取消钉到云盘。
 *
 * 说明：
 * - 原版团队管理改名称走 modifyGroupInfo（v2 update），Pin 到云盘单独走
 *   updateGroupInfos（v3 update，仅 {sceneType}），两者路径不同，不能互相替代。
 * - 待联调：成员权限/角色、sceneType 语义（原版 Pin=2、取消 Pin=1；新建时
 *   createWithChat ? 2 : 3）均按 bundle 静态证据实现，生产账号需回归确认。
 * - 成功判定：HTTP 2xx 且响应体 code（若存在）为 200；失败抛中文 DiskTeamError。
 * - 写接口不自动重试；仅 401 刷新 token 后重试一次。
 * - 原版 bundle 中未发现独立的“Pin 到云盘”路径，Pin 就是 v3 update 改 sceneType。
 */
import { fetch } from '@tauri-apps/plugin-http'
import { authService } from './auth'
import { DEFAULT_CONFIG, getServerPaths } from './config'

/** 团队/空间条目（v3/groups/formal/page 返回项，保留原始扩展字段） */
export interface DiskTeam {
  id: string
  groupId: string
  name: string
  /** -1 非成员 / 0 普通（含被授权可见）/ 1 管理员 / 2 群主 */
  memberRole: number
  typeName?: string
  sceneType?: number
  ownerId?: string
  memberCount?: number
  createdDate?: string | number
  [key: string]: unknown
}

/** 团队详情（v2/groups/{groupId}/details 返回） */
export interface DiskTeamDetail extends DiskTeam {
  notes?: string
  isPublic?: number | boolean
  joinMode?: number | boolean | string
  isAllowMemInvite?: boolean
  templateId?: string
  templateCode?: string
  templateName?: string
  ownerName?: string
  [key: string]: unknown
}

/** 团队成员（v1/groups/{groupId}/users 返回项） */
export interface DiskTeamMember {
  userId: string
  name?: string
  userName?: string
  nickName?: string
  loginId?: string
  email?: string
  /** 0 普通 / 1 管理员 / 2 群主 */
  memberRole: number
  idType?: number
  [key: string]: unknown
}

export interface DiskTeamMemberPage {
  members: DiskTeamMember[]
  total: number
  hasMore: boolean
}

export interface DiskTeamListOptions {
  scope?: number
  pinToPan?: boolean
  offset?: number
  limit?: number
  isCount?: boolean
}

export interface DiskTeamPage {
  items: DiskTeam[]
  total: number
  hasMore: boolean
}

export interface DiskTeamMemberListOptions {
  keyword?: string
  offset?: number
  limit?: number
}

/** 添加成员时的入参：支持纯用户 ID 或带昵称/角色的对象（兼容现有群接口口径） */
export interface DiskTeamMemberInput {
  id?: string
  userId?: string
  name?: string
  nickName?: string
  idType?: number
  memRole?: number
  [key: string]: unknown
}

export type DiskTeamMemberLike = string | DiskTeamMemberInput

export interface DiskTeamInput {
  name: string
  /** 不传时自动调用 getTeamTemplateId() 取全局模板 id */
  templateId?: string
  /** 初始成员；原版 createTeam 只上传 [{ id }] */
  users?: DiskTeamMemberLike[]
  /** 原版：createWithChat ? 2 : 3，默认 3 */
  sceneType?: number
}

export interface DiskTeamUpdateInput {
  name?: string
  sceneType?: number
}

export interface DiskTeamTemplate {
  id: string
  name?: string
  [key: string]: unknown
}

export interface DiskTeamCreateResult {
  groupId: string
  raw: unknown
}

export class DiskTeamError extends Error {
  status?: number
  code?: number

  constructor(message: string, status?: number, code?: number) {
    super(message)
    this.name = 'DiskTeamError'
    this.status = status
    this.code = code
  }
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>
  json?: unknown
  token?: string
  retried?: boolean
}

function uamBase(): string {
  return String(getServerPaths().uamApiUri || '').replace(/\/+$/, '')
}

function buildHeaders(token: string): Record<string, string> {
  return {
    Authorization: 'Bearer ' + token,
    version: DEFAULT_CONFIG.version2,
    displayVersion: DEFAULT_CONFIG.version,
    ClientType: 'pc',
    deviceId: authService.getDeviceId() || '',
    'Accept-Language': 'zh_cn',
    'X-Requested-With': 'XMLHttpRequest',
  }
}

/** 错误详情脱敏：去掉 query 中的 access_token、Authorization 值，避免凭证进界面/日志 */
function sanitizeDetail(text: string): string {
  return String(text || '')
    .replace(/([?&]access_token=)[^&\s]+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/access_token\s*[:=]\s*[^\s,;}"']+/gi, 'access_token=***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

function extractMessage(json: any): string {
  if (!json || typeof json !== 'object') return ''
  for (const key of ['message', 'msg', 'err', 'error_description', 'error']) {
    const value = json[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (value && typeof value === 'object') {
      const inner = (value as any).message
      if (typeof inner === 'string' && inner.trim()) return inner.trim()
    }
  }
  if (json.data && typeof json.data === 'object' && !Array.isArray(json.data)) {
    const inner = extractMessage(json.data)
    if (inner) return inner
  }
  return ''
}

function gid(id: string): string {
  return encodeURIComponent(String(id || '').trim())
}

function requireId(id: string, label: string): string {
  const value = String(id || '').trim()
  if (!value) throw new DiskTeamError(`缺少${label}`)
  return value
}

async function request(
  method: 'GET' | 'POST',
  path: string,
  opts: RequestOptions = {},
): Promise<any> {
  const base = uamBase()
  if (!base) throw new DiskTeamError('缺少 uamApiUri，无法访问团队服务')

  let url = base + '/' + path.replace(/^\/+/, '')
  if (opts.query) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(opts.query)) {
      if (value !== undefined) params.set(key, String(value))
    }
    const qs = params.toString()
    if (qs) url += '?' + qs
  }

  const token = opts.token ?? authService.getAccessToken()
  const headers = buildHeaders(token)
  let body: string | undefined
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.json)
  }

  let resp: Response
  try {
    resp = await fetch(url, { method, headers, body })
  } catch {
    throw new DiskTeamError('网络请求失败，请检查网络后重试')
  }

  let text = ''
  try {
    text = await resp.text()
  } catch {
    text = ''
  }
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }

  if (resp.status === 401) {
    if (token && !opts.retried) {
      let fresh: string | null = null
      try {
        fresh = await authService.refreshToken()
      } catch {
        fresh = null
      }
      if (fresh) {
        return request(method, path, { ...opts, token: fresh, retried: true })
      }
    }
    throw new DiskTeamError('登录状态已失效，请重新登录', 401)
  }

  if (!resp.ok) {
    const detail = sanitizeDetail(extractMessage(json))
    throw new DiskTeamError(
      `请求失败（HTTP ${resp.status}）${detail ? '：' + detail : ''}`,
      resp.status,
    )
  }

  if (json === null && text.trim()) {
    // 会话失效时网关可能 200 返回 HTML 登录页，不能当成空数据
    throw new DiskTeamError('团队服务返回异常响应（非 JSON），请稍后重试', resp.status)
  }

  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const rawCode = (json as any).code
    if (rawCode !== undefined && rawCode !== null && rawCode !== '') {
      const codeNum = Number(rawCode)
      if (Number.isFinite(codeNum) && codeNum !== 200) {
        const detail = sanitizeDetail(extractMessage(json))
        throw new DiskTeamError(
          detail || `团队服务返回错误（code=${codeNum}）`,
          undefined,
          codeNum,
        )
      }
    }
  }

  return json
}

function extractList(json: any): any[] {
  if (Array.isArray(json)) return json
  const data = json?.data
  if (Array.isArray(data)) return data
  const keys = ['res', 'list', 'items', 'users', 'members', 'records', 'rows', 'result']
  if (data && typeof data === 'object') {
    for (const key of keys) {
      if (Array.isArray((data as any)[key])) return (data as any)[key]
    }
  }
  if (json && typeof json === 'object') {
    for (const key of keys) {
      if (Array.isArray((json as any)[key])) return (json as any)[key]
    }
  }
  return []
}

function normalizeTeam(raw: any, fallbackId = ''): DiskTeam {
  const g = raw && typeof raw === 'object' ? raw : {}
  const fallback = String(fallbackId || '').trim()
  const groupId = String(g.groupId ?? g.id ?? fallback ?? '').trim()
  const id = String(g.id ?? g.groupId ?? fallback ?? '').trim()
  const roleNum = Number(g.memberRole)
  const rawName = g.name ?? g.groupName ?? g.title
  const name = String(rawName ?? (id || groupId) ?? '')
  const team: DiskTeam = {
    ...g,
    id: id || groupId,
    groupId: groupId || id,
    name,
    memberRole: Number.isFinite(roleNum) ? roleNum : 0,
  }
  if (g.typeName !== undefined && g.typeName !== null) {
    team.typeName = String(g.typeName)
  }
  if (g.sceneType !== undefined && g.sceneType !== null && g.sceneType !== '') {
    const sceneNum = Number(g.sceneType)
    if (Number.isFinite(sceneNum)) team.sceneType = sceneNum
  }
  if (g.ownerId !== undefined && g.ownerId !== null) {
    team.ownerId = String(g.ownerId)
  }
  const rawCount = g.memberCount ?? g.userCount
  if (rawCount !== undefined && rawCount !== null && rawCount !== '') {
    const countNum = Number(rawCount)
    if (Number.isFinite(countNum) && countNum >= 0) team.memberCount = countNum
  }
  if (g.createdDate !== undefined && g.createdDate !== null) {
    team.createdDate = g.createdDate as string | number
  }
  return team
}

function normalizeMember(raw: any): DiskTeamMember {
  const it = raw && typeof raw === 'object' ? raw : {}
  const u = it.user && typeof it.user === 'object' ? it.user : {}
  const userId = String(u.userId || it.userId || u.id || it.id || '').trim()
  const roleNum = Number(u.memberRole ?? it.memberRole ?? 0)
  return {
    ...u,
    ...it,
    userId,
    memberRole: Number.isFinite(roleNum) ? roleNum : 0,
  } as DiskTeamMember
}

function memberIdOf(member: DiskTeamMemberLike): string {
  if (typeof member === 'string') return member.trim()
  if (!member || typeof member !== 'object') return ''
  return String(member.id ?? member.userId ?? '').trim()
}

function normalizeAddMember(member: DiskTeamMemberLike): Record<string, unknown> {
  if (typeof member === 'string') {
    const id = member.trim()
    return { id, userId: id, idType: 1, memRole: 0 }
  }
  const id = memberIdOf(member)
  const idTypeNum = Number(member.idType)
  const memRoleNum = Number(member.memRole)
  const out: Record<string, unknown> = {
    id,
    userId: String(member.userId ?? id),
    idType: Number.isFinite(idTypeNum) ? idTypeNum : 1,
    memRole: Number.isFinite(memRoleNum) ? memRoleNum : 0,
  }
  const nick = member.nickName ?? member.name
  if (nick !== undefined && nick !== null && String(nick).trim()) {
    out.nickName = String(nick).trim()
  }
  return out
}

/* ---------------- 团队/空间列表 ---------------- */

/**
 * 分页拉取正式团队/团队空间：
 * GET {uamApiUri}/v3/groups/formal/page
 * 原版 getAllSpace 强制 scope=1、isCount=true；云盘可见空间传 pinToPan=true，
 * 只返回“我加入的正式团队”时传 pinToPan=false。
 * 待联调：原版通过 taskUrl 的 /v1/group/formal/page 取同一结构，uam 侧返回体
 * 兼容 data/res 数组与 total/count 两种计数字段（此处已做容错）。
 */
export async function listFormalTeamsPage(
  options: DiskTeamListOptions = {},
): Promise<DiskTeamPage> {
  const offset = Math.max(0, Number(options.offset ?? 0) || 0)
  const limit = Math.max(1, Number(options.limit ?? 20) || 20)
  const query: Record<string, string | number | boolean | undefined> = {
    scope: options.scope ?? 1,
    isCount: options.isCount ?? true,
    offset,
    limit,
  }
  if (options.pinToPan !== undefined) query.pinToPan = options.pinToPan

  const json = await request('GET', 'v3/groups/formal/page', { query })
  const list = extractList(json)
  const items = list
    .map((raw) => normalizeTeam(raw))
    .filter((team) => !!team.groupId || !!team.id)

  const rawTotal = json?.total ?? json?.data?.total ?? json?.count ?? json?.data?.count
  const hasTotal =
    rawTotal !== undefined &&
    rawTotal !== null &&
    rawTotal !== '' &&
    Number.isFinite(Number(rawTotal)) &&
    Number(rawTotal) >= 0
  const total = hasTotal
    ? Number(rawTotal) > 0
      ? Number(rawTotal)
      : Math.max(0, offset + items.length)
    : offset + items.length
  const hasMore =
    items.length > 0 &&
    (hasTotal ? offset + items.length < Number(rawTotal) : items.length >= limit)

  return { items, total, hasMore }
}

/** 团队/空间列表（单页）；分页请用 listFormalTeamsPage */
export async function listFormalTeams(
  options: DiskTeamListOptions = {},
): Promise<DiskTeam[]> {
  return (await listFormalTeamsPage(options)).items
}

/* ---------------- 团队详情 / 成员 ---------------- */

/** 团队详情：GET {uamApiUri}/v2/groups/{groupId}/details */
export async function getTeamDetails(groupId: string): Promise<DiskTeamDetail | null> {
  const id = requireId(groupId, '团队 ID')
  const json = await request('GET', `v2/groups/${gid(id)}/details`)
  const raw = json?.data ?? json
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return normalizeTeam(raw, id) as DiskTeamDetail
}

/**
 * 团队成员分页/搜索：
 * GET {uamApiUri}/v1/groups/{groupId}/users
 * query: { keyword, offset, limit, groupId, isCount: true }
 * 原版 getGroupUserList 回调直接取 data（成员数组），total 视响应而定。
 */
export async function listTeamMembers(
  groupId: string,
  options: DiskTeamMemberListOptions = {},
): Promise<DiskTeamMemberPage> {
  const id = requireId(groupId, '团队 ID')
  const keyword = String(options.keyword ?? '').trim()
  const offset = Math.max(0, Number(options.offset ?? 0) || 0)
  const limit = Math.max(1, Number(options.limit ?? 100) || 100)

  const json = await request('GET', `v1/groups/${gid(id)}/users`, {
    query: { keyword, offset, limit, groupId: id, isCount: true },
  })
  const list = extractList(json)
  const members = list
    .map((raw) => normalizeMember(raw))
    .filter((member) => !!member.userId)

  const rawTotal = json?.total ?? json?.data?.total ?? json?.count
  const serverTotal =
    rawTotal !== undefined &&
    rawTotal !== null &&
    rawTotal !== '' &&
    Number.isFinite(Number(rawTotal)) &&
    Number(rawTotal) > 0
      ? Number(rawTotal)
      : 0
  const total = Math.max(serverTotal, offset + members.length)
  const hasMore =
    members.length > 0 &&
    (serverTotal > 0 ? offset + members.length < serverTotal : members.length >= limit)

  return { members, total, hasMore }
}

/* ---------------- 模板 / 新建 / 修改 ---------------- */

/**
 * 团队模板详情：GET {uamApiUri}/v1/ms_template/global/details
 * 原版调用方只取返回 data 的 id（createTeam 的 templateId）；
 * 待联调：模板字段名按 id/templateId/msTemplateId/code 与 name/templateName/title 容错。
 */
export async function getTeamTemplateDetails(): Promise<DiskTeamTemplate | null> {
  const json = await request('GET', 'v1/ms_template/global/details')
  const raw = json?.data ?? json
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string' || typeof raw === 'number') {
    return { id: String(raw) }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const d = raw as Record<string, unknown>
  const id = String(d.id ?? d.templateId ?? d.msTemplateId ?? d.code ?? '').trim()
  const nameRaw = d.name ?? d.templateName ?? d.title
  const out: DiskTeamTemplate = { ...d, id }
  if (nameRaw !== undefined && nameRaw !== null && String(nameRaw).trim()) {
    out.name = String(nameRaw).trim()
  }
  return out
}

/** 取全局团队模板 id（原版 createTeam 前先调 getTemplateId 再取 data.id） */
export async function getTeamTemplateId(): Promise<string> {
  const template = await getTeamTemplateDetails()
  const id = String(template?.id || '').trim()
  if (!id) throw new DiskTeamError('获取团队模板失败：接口未返回模板 ID')
  return id
}

/**
 * 新建团队：POST {uamApiUri}/v3/groups/create
 * JSON: { name, templateId, users: [{ id }], sceneType }
 * 原版：templateId 来自 getTemplateId().id；users 是成员 id 对象数组；
 * sceneType = createWithChat ? 2 : 3。
 */
export async function createTeam(input: DiskTeamInput): Promise<DiskTeamCreateResult> {
  const name = String(input.name ?? '').trim()
  if (!name) throw new DiskTeamError('请输入团队名称')

  const templateId = String(input.templateId ?? '').trim() || (await getTeamTemplateId())
  const ids = [...new Set((input.users || []).map(memberIdOf).filter(Boolean))]
  const sceneTypeNum = Number(input.sceneType ?? 3)
  const sceneType = Number.isFinite(sceneTypeNum) ? sceneTypeNum : 3

  const json = await request('POST', 'v3/groups/create', {
    json: {
      name,
      templateId,
      users: ids.map((id) => ({ id })),
      sceneType,
    },
  })
  const data = json?.data ?? json
  let groupId = ''
  if (typeof data === 'string' || typeof data === 'number') {
    groupId = String(data).trim()
  } else if (data && typeof data === 'object') {
    groupId = String((data as any).groupId ?? (data as any).id ?? (data as any).teamId ?? '').trim()
  }
  if (!groupId && json && typeof json === 'object') {
    groupId = String((json as any).groupId ?? (json as any).id ?? '').trim()
  }
  return { groupId, raw: json }
}

/**
 * 修改团队信息：POST {uamApiUri}/v2/groups/{groupId}/update
 * 原版 modifyGroupInfo 仅在有值时提交 { name?, sceneType? }。
 */
export async function updateTeamInfo(
  groupId: string,
  patch: DiskTeamUpdateInput,
): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const body: Record<string, unknown> = {}
  if (patch.name !== undefined) {
    const name = String(patch.name).trim()
    if (!name) throw new DiskTeamError('团队名称不能为空')
    body.name = name
  }
  if (patch.sceneType !== undefined) {
    const sceneType = Number(patch.sceneType)
    if (!Number.isFinite(sceneType)) throw new DiskTeamError('场景类型无效')
    body.sceneType = sceneType
  }
  if (!Object.keys(body).length) throw new DiskTeamError('没有可更新的团队信息')
  await request('POST', `v2/groups/${gid(id)}/update`, { json: body })
}

/* ---------------- 成员管理 ---------------- */

/**
 * 添加团队成员：POST {uamApiUri}/v2/groups/{groupId}/members
 * 原版提交 { users: [{ id, nickName?, idType: 1, memRole: 0, userId }], showTip: 0 }；
 * 这里兼容传入纯用户 ID 字符串或对象（对齐 group-client 的 { id, memRole } 用法）。
 */
export async function addTeamMembers(
  groupId: string,
  members: DiskTeamMemberLike[],
): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const users = (members || [])
    .map((member) => normalizeAddMember(member))
    .filter((member) => !!String(member.id || '').trim())
  if (!users.length) throw new DiskTeamError('请选择要添加的成员')
  await request('POST', `v2/groups/${gid(id)}/members`, {
    json: { users, showTip: 0 },
  })
}

/**
 * 移除团队成员：POST {uamApiUri}/v2/groups/{groupId}/members/delete
 * 原版提交 { users: [{ id }], showTip: 0 }。
 */
export async function removeTeamMembers(
  groupId: string,
  members: DiskTeamMemberLike[],
): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const ids = [...new Set((members || []).map(memberIdOf).filter(Boolean))]
  if (!ids.length) throw new DiskTeamError('请选择要移除的成员')
  await request('POST', `v2/groups/${gid(id)}/members/delete`, {
    json: { users: ids.map((memberId) => ({ id: memberId })), showTip: 0 },
  })
}

/* ---------------- 管理员 / 转让 / 解散 ---------------- */

/** 设为管理员：POST {uamApiUri}/v2/groups/{groupId}/admin/set  JSON { id: userId } */
export async function setTeamAdmin(groupId: string, userId: string): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const uid = requireId(userId, '用户 ID')
  await request('POST', `v2/groups/${gid(id)}/admin/set`, { json: { id: uid } })
}

/** 取消管理员：POST {uamApiUri}/v2/groups/{groupId}/admin/cancel  JSON { id: userId } */
export async function cancelTeamAdmin(groupId: string, userId: string): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const uid = requireId(userId, '用户 ID')
  await request('POST', `v2/groups/${gid(id)}/admin/cancel`, { json: { id: uid } })
}

/** 转让团队：POST {uamApiUri}/v2/groups/{groupId}/transfer  JSON { userId } */
export async function transferTeam(groupId: string, userId: string): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const uid = requireId(userId, '用户 ID')
  await request('POST', `v2/groups/${gid(id)}/transfer`, { json: { userId: uid } })
}

/** 解散团队：POST {uamApiUri}/v2/groups/{groupId}/dismiss  body null（无内容） */
export async function dismissTeam(groupId: string): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  await request('POST', `v2/groups/${gid(id)}/dismiss`)
}

/* ---------------- Pin 到云盘 / 取消 Pin ---------------- */

/**
 * 修改团队 sceneType：POST {uamApiUri}/v3/groups/{groupId}/update  JSON { sceneType }
 * 原版 Pin/取消 Pin 走的就是 updateGroupInfos（v3 update），不是 v2 update：
 *   sceneType=2 钉在网盘，sceneType=1 取消钉在网盘。
 */
export async function setTeamSceneType(groupId: string, sceneType: number): Promise<void> {
  const id = requireId(groupId, '团队 ID')
  const value = Number(sceneType)
  if (!Number.isFinite(value)) throw new DiskTeamError('场景类型无效')
  await request('POST', `v3/groups/${gid(id)}/update`, { json: { sceneType: value } })
}

/** Pin 团队到云盘（sceneType=2） */
export async function pinTeamToPan(groupId: string): Promise<void> {
  await setTeamSceneType(groupId, 2)
}

/** 取消 Pin 团队到云盘（sceneType=1） */
export async function unpinTeamFromPan(groupId: string): Promise<void> {
  await setTeamSceneType(groupId, 1)
}
