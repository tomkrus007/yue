/**
 * 邮件（IMAP/SMTP）。
 *
 * 邮箱与云上越秀登录共用同一套账号密码：登录云上越秀时由 Rust 把邮箱密码写入本地 SQLite。
 * 后续邮件命令由 Rust 直接读取凭据。邮箱本地部分与登录名相同，域名不同（`@yuexiu-finance.com`）。
 */
import { invoke } from '@tauri-apps/api/core'
import { htmlToText, textToHtml } from './mailHtml'

export interface MailAccount {
  email: string
  /** IMAP 登录名，通常等于邮箱 */
  username: string
  host: string
  imapPort: number
  smtpPort: number
}

export interface MailFolder {
  /** IMAP 原始名（modified UTF-7），后续命令必须用它 */
  name: string
  display: string
  attributes: string[]
  /** 服务端声明的系统文件夹（收件箱/已发送/草稿箱/已删除/垃圾邮件/归档），不能改名或删除 */
  system: boolean
}

export interface MailSummary {
  uid: number
  subject: string
  from: string
  fromName: string
  date: string | null
  flags: string[]
  seen: boolean
  /** 会话根（归一化 Message-ID），相同即同一会话 */
  threadId: string | null
  /** 会话根是否来自 References/In-Reply-To；转发常为 false */
  threaded: boolean
  /** Exchange Thread-Index 前 22 位，转发继承原会话 */
  threadIndex: string | null
  /** 邮件所在文件夹（跨文件夹回查时由 Rust 侧回填 IMAP 原始名） */
  mailbox?: string
}

export interface MessagePage {
  total: number
  items: MailSummary[]
}

/** 全局搜索命中的邮件条目；`mail` / `archive` 用 uid 打开，草稿与待发送用 id。 */
export interface MailSearchHit {
  kind: 'mail' | 'archive' | 'draft' | 'outbox'
  mailbox: string
  uid: number
  id: string
  subject: string
  from: string
  fromName: string
  date: string | null
  snippet: string
  seen: boolean
}

export interface MailAttachment {
  index: number
  name: string
  mime: string
  size: number
  inline: boolean
}

export interface MailBody {
  uid: number
  subject: string
  from: string
  fromName: string
  to: string
  cc: string
  date: string | null
  text: string | null
  html: string | null
  attachments: MailAttachment[]
  /** RFC 5322 Message-ID，回复时写进 In-Reply-To */
  messageId: string | null
  /** References 链 */
  references: string[]
  /** 邮件附带的 iCalendar（iMIP）处理结果 */
  calendar?: MailCalendar
}

export interface MailCalendar {
  method: string
  uid: string
  summary: string
  /** applied / imported / existing / ignored / error */
  action: string
  detail: string
  /** 本地日程 href；空串表示没有可跳转的事件 */
  href?: string
  /** 本地日程所属日历集合（多日历时用于切换） */
  collection?: string
  /** 本地日程开始时间（Unix 毫秒），用于深链定位月份 */
  startAt?: number
}

export interface VerifyResult {
  folders: MailFolder[]
  /** 服务端层级分隔符（多数是 `/`），新建/改名时按它拼路径。 */
  delimiter: string
  smtpOk: boolean
}

export interface MailboxUnread {
  mailbox: string
  unread: number
}

export interface SyncResult {
  added: number
  uidValidity: number
  total: number
  /** 本批次被到达规则处理掉的封数（移走 / 删除 / 只标已读）。 */
  filed: number
}

/** 到达规则：本地 `mail.db` 保存，收件箱增量同步到新邮件时执行。 */
export interface MailRuleCondition {
  /** from / to / cc / subject / any */
  field: string
  /** contains / equals */
  op: string
  value: string
}

export interface MailRule {
  id: string
  name: string
  enabled: boolean
  /** all（全部满足）/ any（任一满足） */
  matchMode: string
  conditions: MailRuleCondition[]
  /** move / trash / junk / delete / read */
  action: string
  /** move 的目标文件夹（IMAP 原始名） */
  target: string
  markRead: boolean
}

export interface MailRuleInput {
  id?: string
  name: string
  enabled: boolean
  matchMode: string
  conditions: MailRuleCondition[]
  action: string
  target: string
  markRead: boolean
}

export interface MailDraft {
  id: string
  to: string
  cc: string
  bcc: string
  subject: string
  /** `html` 为 true 时 `body` 是 HTML 源码，否则是纯文本。 */
  body: string
  html: boolean
  attachments: string[]
  inReplyTo: string | null
  references: string[]
  updatedAt: number
  /** 显式「保存到服务器」后记下的服务端位置；没推过就是 null。 */
  serverUid: number | null
  serverMailbox: string | null
}

const ACCOUNT_KEY = 'mail.account'
/** 邮箱账号上次绑定的云上越秀登录邮箱（用于区分同一用户与切换账号）。 */
const BOUND_EMAIL_KEY = 'mail.boundEmail'

/** 本租户默认值；其它租户可在设置里改。 */
export const MAIL_DEFAULTS = {
  host: 'mail.yuexiu-finance.com',
  imapPort: 993,
  smtpPort: 465,
}

/** 邮箱域名：与云上越秀登录名本地部分相同。 */
export const MAIL_EMAIL_SUFFIX = '@yuexiu-finance.com'

/** 从云上越秀登录名推导邮箱账号（登录名带不带 @yuexiu 后缀都行）。 */
export function deriveMailAccount(username: string): MailAccount {
  const name = username.trim()
  const at = name.lastIndexOf('@')
  const local = at > 0 ? name.slice(0, at) : name
  const email = `${local}${MAIL_EMAIL_SUFFIX}`
  return {
    email,
    username: email,
    host: MAIL_DEFAULTS.host,
    imapPort: MAIL_DEFAULTS.imapPort,
    smtpPort: MAIL_DEFAULTS.smtpPort,
  }
}

export function loadAccount(): MailAccount | null {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as MailAccount
    if (!value?.email || !value?.host) return null
    return value
  } catch {
    return null
  }
}

export function saveAccount(account: MailAccount): void {
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account))
}

export function clearAccount(): void {
  localStorage.removeItem(ACCOUNT_KEY)
  localStorage.removeItem(BOUND_EMAIL_KEY)
}

const SIGNATURE_PREFIX = 'mail.signature.'
const SIGNATURE_HTML_PREFIX = 'mail.signatureHtml.'

/** 自定义签名（HTML，可带内嵌图片）；没设置过时把旧的纯文本签名转成 HTML。 */
export function loadSignatureHtml(accountId: string): string {
  if (!accountId) return ''
  const id = accountId.toLowerCase()
  const stored = localStorage.getItem(`${SIGNATURE_HTML_PREFIX}${id}`)
  if (stored !== null) return stored
  const legacy = localStorage.getItem(`${SIGNATURE_PREFIX}${id}`)
  return legacy ? textToHtml(legacy) : ''
}

/** 保存自定义签名；只有空白/换行等同不启用，只有图片也算有内容。 */
export function saveSignatureHtml(accountId: string, html: string): void {
  if (!accountId) return
  const id = accountId.toLowerCase()
  const htmlKey = `${SIGNATURE_HTML_PREFIX}${id}`
  const meaningful = html.trim() && (htmlToText(html).trim() || /<img\b/i.test(html))
  if (meaningful) {
    localStorage.setItem(htmlKey, html)
    // 旧纯文本签名已被 HTML 版取代，删掉避免两处内容不一致。
    localStorage.removeItem(`${SIGNATURE_PREFIX}${id}`)
  } else {
    localStorage.removeItem(htmlKey)
    localStorage.removeItem(`${SIGNATURE_PREFIX}${id}`)
  }
}

function call<T>(action: string, command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args).catch((error) => {
    const message = typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
    throw new Error(`${action}失败：${message}`)
  })
}

export function mailVerify(account: MailAccount, password?: string): Promise<VerifyResult> {
  return call('连接邮箱', 'mail_verify', { account, password: password || null })
}

/** 只列文件夹（不测 SMTP），首屏静默连接用，少一次握手。 */
export function mailFolders(account: MailAccount, password?: string): Promise<VerifyResult> {
  return call('读取文件夹', 'mail_folders', { account, password: password || null })
}

/** 新建自定义文件夹；名称可用 `/` 分层，返回刷新后的文件夹列表。 */
export function mailFolderCreate(account: MailAccount, name: string): Promise<VerifyResult> {
  return call('新建文件夹', 'mail_folder_create', { account, name, parent: null, password: null })
}

/** 删除自定义文件夹（系统文件夹会被 Rust 侧拒绝）。 */
export function mailFolderDelete(account: MailAccount, name: string): Promise<VerifyResult> {
  return call('删除文件夹', 'mail_folder_delete', { account, name, password: null })
}

/** 重命名自定义文件夹；`name` 是 IMAP 原始名。 */
export function mailFolderRename(
  account: MailAccount,
  name: string,
  newName: string,
): Promise<VerifyResult> {
  return call('重命名文件夹', 'mail_folder_rename', {
    account,
    name,
    newName,
    password: null,
  })
}

/**
 * 登录云上越秀后把同一密码同步给邮箱。
 * - 同一用户重新登录：只刷新本地邮箱凭据，沿用用户可能改过的邮箱地址/服务器设置；
 * - 首次登录或切换账号：按登录名推导邮箱并写入默认账号。
 */
export async function bindLoginPassword(username: string, password: string): Promise<void> {
  if (!password) return
  const derived = deriveMailAccount(username)
  const existing = loadAccount()
  const boundEmail = localStorage.getItem(BOUND_EMAIL_KEY) || ''
  const derivedEmail = derived.email.toLowerCase()
  // 没有绑定记录但已有账号（旧版本升级）：视为同一用户，保留既有设置。
  const sameUser = boundEmail ? boundEmail === derivedEmail : existing !== null
  const account = sameUser && existing ? existing : derived
  saveAccount(account)
  localStorage.setItem(BOUND_EMAIL_KEY, derivedEmail)
  await mailSavePassword(account.email, password)
}

export function mailList(
  account: MailAccount,
  mailbox: string,
  offset: number,
  limit: number,
): Promise<MessagePage> {
  return call('读取邮件', 'mail_list', { account, mailbox, offset, limit, password: null })
}

export function mailBody(
  account: MailAccount,
  mailbox: string,
  uid: number,
): Promise<MailBody> {
  return call('读取正文', 'mail_body', { account, mailbox, uid, password: null })
}

export function loadTrashRetentionDays(email: string): number {
  const days = Number(localStorage.getItem(`mail.trashRetentionDays:${email.toLowerCase()}`))
  return Number.isInteger(days) && days >= 1 && days <= 36500 ? days : 7
}

export function saveTrashRetentionDays(email: string, days: number): void {
  localStorage.setItem(`mail.trashRetentionDays:${email.toLowerCase()}`, String(days))
}

/** 增量同步到本地缓存（只拉列表头）。 */
export function mailSync(account: MailAccount, mailbox: string, limit = 100): Promise<SyncResult> {
  return call('同步邮件', 'mail_sync', {
    account, mailbox, limit, trashRetentionDays: loadTrashRetentionDays(account.email), password: null,
  })
}

/** 指定规则时手动补跑，否则自动检查近期未读邮件。 */
export function mailRuleReplay(
  account: MailAccount,
  ruleId?: string,
): Promise<{ filed: number; failed: number }> {
  return call('补跑邮件规则', 'mail_rule_replay', { account, ruleId: ruleId ?? null })
}

/** 打开邮件时把服务端旗标置为已读。 */
export function mailMarkSeen(account: MailAccount, mailbox: string, uid: number): Promise<void> {
  return call('标记已读', 'mail_mark_seen', { account, mailbox, uid, password: null })
}

/** 整个文件夹一键已读；返回缓存里被翻成已读的行数。 */
export function mailMarkAllSeen(account: MailAccount, mailbox: string): Promise<number> {
  return call('标记全部已读', 'mail_mark_all_seen', { account, mailbox, password: null })
}

/** 标记已读 / 未读（false 表示重新标记为未读）。 */
export function mailSetSeen(
  account: MailAccount,
  mailbox: string,
  uid: number,
  seen: boolean,
): Promise<void> {
  return call(seen ? '标记已读' : '标记未读', 'mail_set_seen', {
    account,
    mailbox,
    uid,
    seen,
    password: null,
  })
}

/** 移动到其它文件夹（服务端 UID MOVE，失败时 Rust 侧自动降级）。 */
export function mailMove(
  account: MailAccount,
  mailbox: string,
  uid: number,
  target: string,
): Promise<void> {
  return call('移动邮件', 'mail_move', { account, mailbox, uid, target, password: null })
}

/** 删除：有「已删除」文件夹就移入，否则原地打 \Deleted 并清理。 */
export function mailDelete(account: MailAccount, mailbox: string, uid: number): Promise<void> {
  return call('删除邮件', 'mail_delete', { account, mailbox, uid, password: null })
}

/** 批量删除：同一文件夹一次连接处理多封。 */
export function mailDeleteMany(
  account: MailAccount,
  mailbox: string,
  uids: number[],
): Promise<number> {
  return call('删除邮件', 'mail_delete_many', { account, mailbox, uids, password: null })
}

/** 清空「已删除」文件夹（只清这个文件夹）。 */
export function mailClearTrash(account: MailAccount): Promise<number> {
  return call('清空已删除', 'mail_clear_trash', { account, password: null })
}

/** 离线读：只读本地 mail.db。 */
export function mailCachedPage(
  accountId: string,
  mailbox: string,
  offset: number,
  limit: number,
): Promise<MessagePage> {
  return call('读取缓存', 'mail_cached_page', { accountId, mailbox, offset, limit })
}

export function mailCachedBody(
  accountId: string,
  mailbox: string,
  uid: number,
): Promise<MailBody | null> {
  return call('读取缓存正文', 'mail_cached_body', { accountId, mailbox, uid })
}

/** 全局搜索的邮件源：本地邮件头 / 正文 / 归档 / 草稿 / 待发送。 */
export function mailSearch(
  accountId: string,
  keyword: string,
  limit = 20,
): Promise<MailSearchHit[]> {
  return call('搜索邮件', 'mail_search', { accountId, keyword, limit })
}

export function mailUnread(accountId: string): Promise<MailboxUnread[]> {
  return call('统计未读', 'mail_unread', { accountId })
}

/* ---------------- 本地归档 ---------------- */

/** 归档到本地：整封原文存进 `mail.db` 后再从服务端永久删除。 */
export function mailArchive(
  account: MailAccount,
  mailbox: string,
  uids: number[],
): Promise<number> {
  return call('归档邮件', 'mail_archive', { account, mailbox, uids, password: null })
}

/** 本地归档列表；`items[].uid` 是归档主键。 */
export function mailArchivePage(
  accountId: string,
  offset: number,
  limit: number,
): Promise<MessagePage> {
  return call('读取归档', 'mail_archive_page', { accountId, offset, limit })
}

export function mailArchiveBody(accountId: string, id: number): Promise<MailBody> {
  return call('读取归档正文', 'mail_archive_body', { accountId, id })
}

export function mailArchiveAttachment(
  accountId: string,
  id: number,
  index: number,
  path: string,
): Promise<number> {
  return call('保存归档附件', 'mail_archive_attachment', { accountId, id, index, path })
}

/** 归档附件的图片预览：返回 base64 内容，前端拼成 `data:` URL。 */
export function mailArchiveAttachmentPreview(
  accountId: string,
  id: number,
  index: number,
): Promise<string> {
  return call('读取归档附件', 'mail_archive_attachment_preview', { accountId, id, index })
}

/** 用系统默认程序打开归档附件：Rust 先落到缓存目录再打开，返回落盘路径。 */
export function mailArchiveAttachmentOpen(
  accountId: string,
  id: number,
  index: number,
  name: string,
): Promise<string> {
  return call('打开归档附件', 'mail_archive_attachment_open', { accountId, id, index, name })
}

/** 从本地归档删除（服务端早已删除，不走 IMAP）。 */
export function mailArchiveDelete(accountId: string, ids: number[]): Promise<number> {
  return call('删除归档', 'mail_archive_delete', { accountId, ids })
}

/* ---------------- 到达规则 ---------------- */

export function mailRules(accountId: string): Promise<MailRule[]> {
  return call('读取规则', 'mail_rule_list', { accountId })
}

export function mailRuleSave(accountId: string, rule: MailRuleInput): Promise<string> {
  return call('保存规则', 'mail_rule_save', { accountId, rule })
}

export function mailRuleDelete(accountId: string, id: string): Promise<void> {
  return call('删除规则', 'mail_rule_delete', { accountId, id })
}

/** 跨文件夹会话回查：按会话键查本地缓存，返回同会话的其它邮件（含所在文件夹）。 */
export function mailThread(
  accountId: string,
  threadIds: string[],
  threadIndexes: string[],
): Promise<Array<{ mailbox: string; message: MailSummary }>> {
  return call('回查会话', 'mail_thread', { accountId, threadIds, threadIndexes })
}

/** 草稿只存本地（含密码不在其中），发送成功后由调用方删除。 */
export function mailDrafts(accountId: string): Promise<MailDraft[]> {
  return call('读取草稿', 'mail_drafts', { accountId })
}

export function mailDraftSave(
  accountId: string,
  draft: {
    id?: string
    to: string
    cc: string
    bcc: string
    subject: string
    body: string
    html: boolean
    attachments: string[]
    inReplyTo?: string | null
    references: string[]
  },
): Promise<string> {
  return call('保存草稿', 'mail_draft_save', { accountId, draft })
}

export function mailDraftDelete(accountId: string, id: string): Promise<void> {
  return call('删除草稿', 'mail_draft_delete', { accountId, id })
}

/** 显式「保存到服务器」：推到 IMAP 草稿箱，重复推送替换同一封。 */
export function mailDraftPush(
  account: MailAccount,
  id: string,
): Promise<{ mailbox: string; uid: number }> {
  return call('同步草稿到服务器', 'mail_draft_push', { account, id, password: null })
}

/** 删掉草稿的服务端副本；没推过会直接返回，不会为了它特意连 IMAP。 */
export function mailDraftDiscard(account: MailAccount, id: string): Promise<void> {
  return call('清理服务端草稿', 'mail_draft_discard', { account, id, password: null })
}

export interface OutboxItem {
  id: string
  to: string
  cc: string
  bcc: string
  subject: string
  /** `html` 为 true 时 `body` 是 HTML 源码，否则是纯文本。 */
  body: string
  html: boolean
  attachments: string[]
  inReplyTo: string | null
  references: string[]
  /** 最近一次重试失败的原因；还没试过就是空串。 */
  error: string
  attempts: number
  createdAt: number
}

export function mailOutbox(accountId: string): Promise<OutboxItem[]> {
  return call('读取发件箱', 'mail_outbox_list', { accountId })
}

export function mailOutboxAdd(
  accountId: string,
  item: {
    to: string
    cc: string
    bcc: string
    subject: string
    body: string
    html: boolean
    attachments: string[]
    inReplyTo?: string | null
    references: string[]
  },
): Promise<string> {
  return call('存入发件箱', 'mail_outbox_add', { accountId, item })
}

export function mailOutboxRemove(accountId: string, id: string): Promise<void> {
  return call('移出发件箱', 'mail_outbox_remove', { accountId, id })
}

/** 重试发件箱里的一封；成功即从队列移除。 */
export function mailOutboxSend(account: MailAccount, id: string): Promise<void> {
  return call('重试发送', 'mail_outbox_send', { account, id, password: null })
}

export function mailSend(input: {
  account: MailAccount
  to: string[]
  cc: string[]
  bcc?: string[]
  subject: string
  body: string
  html?: boolean
  inReplyTo?: string
  references?: string[]
  attachments?: string[]
}): Promise<void> {
  return call('发送邮件', 'mail_send', {
    request: {
      account: input.account,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc ?? [],
      subject: input.subject,
      body: input.body,
      html: input.html ?? false,
      inReplyTo: input.inReplyTo || null,
      references: input.references ?? [],
      attachments: input.attachments ?? [],
    },
  })
}

/** 把附件存到用户选的路径；返回写入字节数。 */
export function mailAttachmentSave(
  account: MailAccount,
  mailbox: string,
  uid: number,
  index: number,
  path: string,
): Promise<number> {
  return call('保存附件', 'mail_attachment_save', {
    account,
    mailbox,
    uid,
    index,
    path,
    password: null,
  })
}

/** 图片附件预览：返回 base64 内容，前端拼成 `data:` URL 交给预览窗口。 */
export function mailAttachmentPreview(
  account: MailAccount,
  mailbox: string,
  uid: number,
  index: number,
): Promise<string> {
  return call('读取附件', 'mail_attachment_preview', {
    account,
    mailbox,
    uid,
    index,
    password: null,
  })
}

/** 用系统默认程序打开附件：Rust 先落到缓存目录再打开，返回落盘路径。 */
export function mailAttachmentOpen(
  account: MailAccount,
  mailbox: string,
  uid: number,
  index: number,
  name: string,
): Promise<string> {
  return call('打开附件', 'mail_attachment_open', {
    account,
    mailbox,
    uid,
    index,
    name,
    password: null,
  })
}

export interface ForwardAttachmentFile {
  index: number
  name: string
}

/** 转发前把原邮件附件落到本地数据目录，返回可直接放进写信窗口的本地路径。 */
export function mailAttachmentExport(
  account: MailAccount,
  mailbox: string,
  uid: number,
  files: ForwardAttachmentFile[],
): Promise<string[]> {
  return call('导出转发附件', 'mail_attachment_export', {
    account,
    mailbox,
    uid,
    files,
    password: null,
  })
}

/** 转发归档邮件时导出附件到本地数据目录，返回可直接放进写信窗口的本地路径。 */
export function mailArchiveAttachmentExport(
  accountId: string,
  id: number,
  files: ForwardAttachmentFile[],
): Promise<string[]> {
  return call('导出归档转发附件', 'mail_archive_attachment_export', {
    accountId,
    id,
    files,
  })
}

/** 拖放添加附件前过滤掉目录等非文件路径。 */
export function mailAttachmentFilterFiles(paths: string[]): Promise<string[]> {
  return invoke<string[]>('mail_attachment_filter_files', { paths })
}

export function mailSavePassword(email: string, password: string): Promise<void> {
  return call('保存密码', 'mail_save_password', { email, password })
}

export function mailPasswordSaved(email: string): Promise<boolean> {
  return call('检查密码', 'mail_password_saved', { email })
}

export function mailClearPassword(email: string): Promise<void> {
  return call('清除密码', 'mail_clear_password', { email })
}

/** 收件箱优先：IMAP 的特殊用途标记优先于名字。 */
export function pickInbox(folders: MailFolder[]): MailFolder | undefined {
  return (
    folders.find((f) => f.attributes.some((a) => /\\Inbox/i.test(a))) ??
    folders.find((f) => f.name.toUpperCase() === 'INBOX') ??
    folders.find((f) => f.display === '收件箱') ??
    folders[0]
  )
}
