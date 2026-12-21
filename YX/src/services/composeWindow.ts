/**
 * 独立写信窗口。
 *
 * 主窗口只负责组装修辞好的预填内容并请求开窗；窗口自己负责编辑、存草稿、发送，
 * 关窗后再通过 `mail:compose-result` 事件把结果告诉主窗口刷新草稿/待发送。
 * 预填内容由 Rust 侧按窗口标签暂存，不经过 URL 或 localStorage。
 */
import { invoke } from '@tauri-apps/api/core'
import { emit } from '@tauri-apps/api/event'
import type { MailAccount } from './mail'

export interface ComposeSeed {
  /** 窗口标题：写信 / 编辑草稿 / 回复 / 转发。 */
  title: string
  account: MailAccount
  /** 当前账号签名（HTML，可带内嵌图片），写信窗口判断「正文只剩签名」时要用。 */
  signatureHtml: string
  draftId: string
  to: string
  cc: string
  bcc: string
  subject: string
  /** HTML 源码；`html` 为 false 时按纯文本处理（旧草稿）。 */
  body: string
  html: boolean
  attachments: string[]
  inReplyTo: string
  references: string[]
  savedHint: string
}

/** 写信窗口收尾后回给主窗口的结果。 */
export interface ComposeResult {
  kind: 'sent' | 'queued' | 'closed'
  /** 关窗时仍在编辑的本地草稿（没有内容就是空串）。 */
  draftId?: string
  /** 主窗口状态栏提示，没有就不提示。 */
  notice?: string
}

export const COMPOSE_RESULT_EVENT = 'mail:compose-result'

/** 新开一封用递增标签；编辑草稿用草稿 id，重复点击只会聚焦同一个窗口。 */
let seq = 0
function composeLabel(seed: ComposeSeed): string {
  if (seed.draftId) return `mail-compose-draft-${seed.draftId}`
  seq += 1
  return `mail-compose-${Date.now().toString(36)}-${seq}`
}

export function openComposeWindow(seed: ComposeSeed): Promise<string> {
  return invoke<string>('mail_compose_open', { label: composeLabel(seed), seed })
}

/** 写信窗口加载时取自己的预填内容；取不到说明窗口是手工打开的。 */
export function loadComposeSeed(): Promise<ComposeSeed | null> {
  return invoke<ComposeSeed | null>('mail_compose_seed')
}

/** 写信窗口关窗前落完草稿后调用；销毁由 Rust 侧完成。 */
export function closeComposeWindow(): Promise<void> {
  return invoke('mail_compose_close')
}

/**
 * 窗口拿到草稿 id 后登记到 Rust：主窗口再点同一封草稿时只聚焦这个窗口，
 * 不会开出第二个窗口改同一份草稿。
 */
export function bindComposeDraft(draftId: string): Promise<void> {
  return invoke('mail_compose_bind_draft', { draftId }).then(
    () => {},
    () => {},
  )
}

export function notifyComposeResult(result: ComposeResult): Promise<void> {
  return emit(COMPOSE_RESULT_EVENT, result)
}
