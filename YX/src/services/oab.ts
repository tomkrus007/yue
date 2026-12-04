/**
 * 企业通讯录（Coremail `oab:*` 私有 RPC）。
 *
 * 这里只是 `oab_*` 命令的壳：会话（sid + Cookie）在 Rust 侧内存里，前端拿不到也
 * 不需要；默认用本地数据库中的邮箱密码自动登录（隐藏窗口），失败再引导用户手动
 * 登录一次，然后按会话状态显隐入口。
 *
 * 状态机（`OabSessionStatus.state`）：
 * - `closed`  从未登录 / 已退出 → 显示「登录企业通讯录」；
 * - `pending` 窗口开着但还没登录成功（可能卡在二次验证）→ 轮询等它变 `ready`；
 * - `ready`   可用；
 * - `expired` 服务端把会话失效了 → 提示重新登录（缓存的树仍可看）；
 * - `error`   网络/服务端异常 → 可重试。
 */
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/** 组织树节点（只含部门）。 */
export interface OabDirNode {
  /** 全路径 dn，`listEx` 的入参 */
  dn: string
  /** 父节点 dn；根节点为空串 */
  parentDn: string
  name: string
  childCount: number
  email: string | null
}

/** 通讯录成员；`kind`：`U` 内部用户 / `X` 外部联系人。 */
export interface OabMember {
  id: string
  kind: string
  name: string
  email: string
}

export interface OabTree {
  /** 实际读到的是哪个账号的缓存（请求的账号没数据时会回退到最近同步的账号） */
  account: string
  nodes: OabDirNode[]
  /** 组织树上一次同步时间（Unix 秒），0 表示没同步过 */
  syncedAt: number
  /** 全量成员上一次同步时间（Unix 秒），0 表示还没做过全量同步 */
  membersSyncedAt: number
  /** 本地库里的成员总数 */
  memberTotal: number
}

/** 本地搜索命中：成员 + 所在部门。 */
export interface OabMemberHit extends OabMember {
  deptDn: string
  deptName: string
}

/** 全量同步进度（`oab-sync-progress` 事件）。 */
export interface OabSyncProgress {
  /** `tree` 组织树 / `members` 部门成员 */
  stage: 'tree' | 'members'
  done: number
  total: number
  /** 已落库的成员数 */
  members: number
}

export interface OabSyncSummary {
  directories: number
  /** 同步后本地库里的成员总数 */
  members: number
  /** 拉取失败被跳过的部门数 */
  failed: number
  syncedAt: number
  membersSyncedAt: number
  /** 实际使用的 dn 形状（`flat` / `full`），排障用 */
  scheme: string
  cancelled: boolean
}

export interface OabMemberPage {
  dn: string
  members: OabMember[]
  /** 服务端给的直属成员总数（可能大于 `members.length`） */
  total: number
  fetchedAt: number
}

export type OabSessionState = 'closed' | 'pending' | 'ready' | 'expired' | 'error'

export interface OabSessionStatus {
  state: OabSessionState
  /** 会话所属邮箱（来自 Web 会话的 uid Cookie） */
  account: string | null
  windowOpen: boolean
  checkedAt: number | null
  message: string | null
}

export type OabErrorCode =
  | 'not_logged_in'
  | 'session_expired'
  | 'network'
  | 'server'
  | 'internal'

/** 带错误码的通讯录错误：`code` 决定界面给「登录」还是「重试」。 */
export class OabError extends Error {
  code: OabErrorCode | string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'OabError'
    this.code = code
  }

  /** 会话问题（需要用户重新登录一次）。 */
  get needsLogin(): boolean {
    return this.code === 'not_logged_in' || this.code === 'session_expired'
  }
}

function normalizeError(error: unknown): OabError {
  if (error instanceof OabError) return error
  if (error && typeof error === 'object' && 'message' in error) {
    const value = error as { code?: string; message?: unknown }
    return new OabError(value.code || 'internal', String(value.message ?? error))
  }
  return new OabError('internal', typeof error === 'string' ? error : String(error))
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (error) {
    throw normalizeError(error)
  }
}

/**
 * 会话状态。窗口开着时前端轮询（默认 30 秒内复用上次探测结果，`force` 强制重探）。
 */
export function oabStatus(options: { host?: string; force?: boolean } = {}): Promise<OabSessionStatus> {
  return call<OabSessionStatus>('oab_status', {
    host: options.host ?? null,
    force: options.force ?? null,
  })
}

/** 打开登录窗口（幂等：已开着就聚焦）。 */
export function oabOpenWindow(host?: string): Promise<void> {
  return call<void>('oab_open_window', { host: host ?? null })
}

/**
 * 自动登录：用本地数据库中的邮箱密码在**隐藏**窗口里替用户填表。
 *
 * 返回 `ready`（已登录，窗口隐藏）、`pending`（需要二次验证，窗口已亮出）或抛
 * `not_logged_in`（本地数据库中没有密码，调用方应回退到手动窗口）。
 */
export function oabAutoLogin(
  options: { accountEmail?: string; host?: string; timeoutMs?: number } = {},
): Promise<OabSessionStatus> {
  return call<OabSessionStatus>('oab_auto_login', {
    accountEmail: options.accountEmail ?? null,
    host: options.host ?? null,
    timeoutMs: options.timeoutMs ?? null,
  })
}

export function oabHideWindow(): Promise<void> {
  return call<void>('oab_hide_window')
}

/** 退出通讯录会话：销毁窗口 + 清内存 Cookie + 清该账号缓存。 */
export function oabSignOut(account?: string | null): Promise<void> {
  return call<void>('oab_sign_out', { account: account ?? null })
}

/** 只读缓存的组织树（不联网）。 */
export function oabTree(accountId: string): Promise<OabTree> {
  return call<OabTree>('oab_tree', { accountId })
}

/** 从服务端整体同步组织树（约 400KB / 数百毫秒）。 */
export function oabSyncTree(accountId: string, host?: string): Promise<OabTree> {
  return call<OabTree>('oab_sync_tree', { accountId, host: host ?? null })
}

/** 某部门直属成员。默认只读本地（`force` 才回源）；数据新鲜度由「同步」统一负责。 */
export function oabMembers(
  accountId: string,
  dn: string,
  options: { host?: string; force?: boolean } = {},
): Promise<OabMemberPage> {
  return call<OabMemberPage>('oab_members', {
    accountId,
    dn,
    host: options.host ?? null,
    force: options.force ?? null,
  })
}

/**
 * 全量同步（组织树 + 所有部门成员，部门数上千，可能跑几分钟）。
 *
 * 进度靠 `onOabSyncProgress`；中途可以 `oabCancelSync` 停下（已拉到的部分保留）。
 */
export function oabSyncAll(accountId: string, host?: string): Promise<OabSyncSummary> {
  return call<OabSyncSummary>('oab_sync_all', { accountId, host: host ?? null })
}

/** 请求停止正在跑的全量同步。 */
export function oabCancelSync(): Promise<void> {
  return call<void>('oab_cancel_sync')
}

/**
 * 本地通讯录搜索（不联网）：姓名 / 邮箱 / 账号子串匹配。
 *
 * `accountId` 不传时 Rust 侧取最近同步过的账号 —— 写信、日程这些地方拿不到
 * 通讯录会话，不该逼它们先算账号。
 */
export function oabSearchLocal(
  keyword: string,
  options: { accountId?: string | null; limit?: number } = {},
): Promise<OabMemberHit[]> {
  return call<OabMemberHit[]>('oab_search_local', {
    accountId: options.accountId ?? null,
    keyword,
    limit: options.limit ?? null,
  })
}

/** 内部用户的显示名（邮箱 → 姓名，本地库命中才有）。 */
export interface OabName {
  /** 小写邮箱 */
  email: string
  name: string
}

/** 订阅全量同步进度。 */
export function onOabSyncProgress(handler: (progress: OabSyncProgress) => void): Promise<UnlistenFn> {
  return listen<OabSyncProgress>('oab-sync-progress', (event) => handler(event.payload))
}

/**
 * 全局搜索。`dns` 是组织树的根目录：`searchEx` 一次只搜一棵树，传多个根会合并去重
 * （不传时 Rust 侧退回实测可用的 `a`）。
 */
export function oabSearch(
  keyword: string,
  options: { host?: string; limit?: number; dns?: string[] } = {},
): Promise<OabMember[]> {
  return call<OabMember[]>('oab_search', {
    keyword,
    host: options.host ?? null,
    dns: options.dns && options.dns.length ? options.dns : null,
    limit: options.limit ?? null,
  })
}

/** 写信收件人补全（前缀/包含匹配，最省事的一个接口）。 */
export function oabAutoMatch(keyword: string, options: { host?: string; limit?: number } = {}): Promise<OabMember[]> {
  return call<OabMember[]>('oab_auto_match', {
    keyword,
    host: options.host ?? null,
    limit: options.limit ?? null,
  })
}

/**
 * 按邮箱批量取姓名（只查本地 `contacts.db`，不联网、不需要通讯录会话）。
 *
 * 邮件页把收件人/抄送显示成联系人名字用；查不到的邮箱不返回，前端继续显示原地址。
 */
export function oabNames(emails: string[], accountId?: string | null): Promise<OabName[]> {
  const list = [...new Set(emails.map((item) => item.trim().toLowerCase()).filter(Boolean))]
  if (!list.length) return Promise.resolve([])
  return call<OabName[]>('oab_names', { emails: list, accountId: accountId ?? null })
}

/** 登录窗口被关掉（其实是隐藏）时通知界面停掉轮询。 */
export function onOabWindowHidden(handler: () => void): Promise<UnlistenFn> {
  return listen('oab-window-hidden', () => handler())
}
