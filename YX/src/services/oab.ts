/**
 * 企业通讯录（Coremail `oab:*` 私有 RPC）。
 *
 * 这里只是 `oab_*` 命令的壳：会话（sid + Cookie）在 Rust 侧内存里，前端拿不到也
 * 不需要；唯一要做的是引导用户在一个内嵌窗口里登录一次，然后按会话状态显隐入口。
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
  nodes: OabDirNode[]
  /** 上次同步时间（Unix 秒），0 表示没同步过 */
  syncedAt: number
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

/** 某部门直属成员；默认先用 24 小时内的缓存，`force` 强制回源。 */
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

/** 登录窗口被关掉（其实是隐藏）时通知界面停掉轮询。 */
export function onOabWindowHidden(handler: () => void): Promise<UnlistenFn> {
  return listen('oab-window-hidden', () => handler())
}
