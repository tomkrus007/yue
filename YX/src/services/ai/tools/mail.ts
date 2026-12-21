import { openComposeWindow, type ComposeSeed } from '../../composeWindow'
import {
  loadAccount,
  loadSignatureHtml,
  MAIL_EMAIL_SUFFIX,
  mailArchiveBody,
  mailBody,
  mailCachedBody,
  mailDrafts,
  mailOutbox,
  mailSearch,
  mailSend,
  type MailAccount,
  type MailBody,
  type MailSearchHit,
} from '../../mail'
import { htmlToText } from '../../mailHtml'
import type {
  AiToolContext,
  PreparedPendingAction,
  ToolRegistry,
  ToolResult,
} from '../types'

type LocalMailKind = 'mail' | 'archive' | 'draft' | 'outbox'

interface AttachmentMetadata {
  index: number
  name: string
  mime?: string
  size?: number
  inline?: boolean
}

interface ReadMailData {
  kind: LocalMailKind
  mailbox: string
  uid: number
  id: string
  subject: string
  from: string
  fromName: string
  to: string
  cc: string
  date: string | null
  text: string
  messageId: string | null
  references: string[]
  attachments: AttachmentMetadata[]
}

const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clampLimit(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 10
  return Math.max(1, Math.min(30, Math.floor(parsed)))
}

function requireAccount(): MailAccount {
  const account = loadAccount()
  if (!account) throw new Error('尚未登录或配置邮箱，请先到邮件页完成邮箱登录与配置')
  return account
}

function normalizeAddresses(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value]
  const addresses = values
    .flatMap(item => String(item ?? '').split(/[,;，；\s]+/))
    .map(item => item.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  return addresses.filter((address) => {
    const key = address.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function validateAddresses(addresses: string[], label: string): void {
  const invalid = addresses.find(address => !EMAIL_PATTERN.test(address))
  if (invalid) throw new Error(`${label}邮箱格式无效：${invalid}`)
}

function mailText(body: MailBody): string {
  const plain = body.text?.trim() ? body.text : htmlToText(body.html || '')
  return (plain || '').slice(0, 8000)
}

function bodyToData(kind: 'mail' | 'archive', mailbox: string, body: MailBody): ReadMailData {
  return {
    kind,
    mailbox,
    uid: body.uid,
    id: '',
    subject: body.subject,
    from: body.from,
    fromName: body.fromName,
    to: body.to,
    cc: body.cc,
    date: body.date,
    text: mailText(body),
    messageId: body.messageId,
    references: [...body.references],
    attachments: body.attachments.map(attachment => ({
      index: attachment.index,
      name: attachment.name,
      mime: attachment.mime,
      size: attachment.size,
      inline: attachment.inline,
    })),
  }
}

function pathName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

async function readLocalMail(args: Record<string, unknown>): Promise<ReadMailData> {
  const account = requireAccount()
  const kind = String(args.kind ?? 'mail') as LocalMailKind
  if (!['mail', 'archive', 'draft', 'outbox'].includes(kind)) {
    throw new Error('kind 必须是 mail、archive、draft 或 outbox')
  }
  if (kind === 'mail' || kind === 'archive') {
    const uid = Number(args.uid)
    if (!Number.isInteger(uid) || uid <= 0) throw new Error(`${kind} 邮件需要有效的正整数 uid`)
    if (kind === 'archive') {
      const body = await mailArchiveBody(account.email, uid)
      return bodyToData(kind, String(args.mailbox ?? ''), body)
    }
    const mailbox = String(args.mailbox ?? '').trim()
    if (!mailbox) throw new Error('读取普通邮件必须提供 mailbox')
    const cached = await mailCachedBody(account.email, mailbox, uid)
    // mail.rs 的 mail_body 使用 BODY.PEEK[]，不会写 \Seen；只有界面显式调用
    // mail_mark_seen 才会标已读，因此缓存未命中时可以安全补拉正文。
    const body = cached || await mailBody(account, mailbox, uid)
    return bodyToData(kind, mailbox, body)
  }

  const id = String(args.id ?? '').trim()
  if (!id) throw new Error(`${kind === 'draft' ? '草稿' : '待发送邮件'}需要 id`)
  if (kind === 'draft') {
    const draft = (await mailDrafts(account.email)).find(item => item.id === id)
    if (!draft) throw new Error(`找不到草稿「${id}」`)
    return {
      kind,
      mailbox: '',
      uid: 0,
      id,
      subject: draft.subject,
      from: account.email,
      fromName: '',
      to: draft.to,
      cc: draft.cc,
      date: new Date(draft.updatedAt).toISOString(),
      text: (draft.html ? htmlToText(draft.body) : draft.body).slice(0, 8000),
      messageId: null,
      references: [...draft.references],
      attachments: draft.attachments.map((path, index) => ({ index, name: pathName(path) })),
    }
  }
  const outbox = (await mailOutbox(account.email)).find(item => item.id === id)
  if (!outbox) throw new Error(`找不到待发送邮件「${id}」`)
  return {
    kind,
    mailbox: '',
    uid: 0,
    id,
    subject: outbox.subject,
    from: account.email,
    fromName: '',
    to: outbox.to,
    cc: outbox.cc,
    date: new Date(outbox.createdAt).toISOString(),
    text: (outbox.html ? htmlToText(outbox.body) : outbox.body).slice(0, 8000),
    messageId: null,
    references: [...outbox.references],
    attachments: outbox.attachments.map((path, index) => ({ index, name: pathName(path) })),
  }
}

function mailHit(data: ReadMailData): MailSearchHit {
  return {
    kind: data.kind,
    mailbox: data.mailbox,
    uid: data.uid,
    id: data.id,
    subject: data.subject,
    from: data.from,
    fromName: data.fromName,
    date: data.date,
    snippet: data.text.slice(0, 200),
    // MailBody 不含已读旗标；深链只用它初始化列表展示，不在本工具中修改旗标。
    seen: false,
  }
}

function composeSeed(
  account: MailAccount,
  input: {
    title: '写信' | '回复'
    to: string[]
    cc?: string[]
    subject: string
    body: string
    inReplyTo?: string
    references?: string[]
  },
): ComposeSeed {
  return {
    title: input.title,
    account,
    signatureHtml: loadSignatureHtml(account.email),
    draftId: '',
    to: input.to.join(', '),
    cc: (input.cc || []).join(', '),
    bcc: '',
    subject: input.subject,
    body: input.body,
    html: false,
    attachments: [],
    inReplyTo: input.inReplyTo || '',
    references: input.references || [],
    savedHint: '',
  }
}

function prepareCompose(args: Record<string, unknown>): PreparedPendingAction {
  requireAccount()
  const to = normalizeAddresses(args.to)
  const cc = normalizeAddresses(args.cc)
  if (!to.length) throw new Error('至少需要一个收件人')
  validateAddresses(to, '收件人')
  validateAddresses(cc, '抄送')
  const subject = String(args.subject ?? '')
  const body = String(args.body ?? '')
  const references = Array.isArray(args.references)
    ? args.references.map(item => String(item).trim()).filter(Boolean)
    : []
  return {
    args: {
      to,
      cc,
      subject,
      body,
      in_reply_to: String(args.in_reply_to ?? '').trim() || undefined,
      references,
    },
    preview: {
      title: '写邮件（打开写信窗口）',
      fields: [
        { label: '收件人', value: to.join('、') },
        { label: '抄送', value: cc.join('、') || '无' },
        { label: '主题', value: subject || '(无主题)' },
        { label: '正文摘要', value: body.slice(0, 200) || '(空正文)' },
        { label: '说明', value: '确认后打开写信窗口，由你在窗口内检查并发送' },
      ],
      risk: 'normal',
    },
  }
}

function senderAddress(from: string): string {
  const bracketed = from.match(/<([^<>\s]+)>/)
  const candidate = bracketed?.[1] || from.match(/[^\s<>]+@[^\s<>]+/)?.[0] || ''
  return candidate.trim()
}

async function prepareReply(args: Record<string, unknown>): Promise<PreparedPendingAction> {
  requireAccount()
  const body = String(args.body ?? '')
  if (!body.trim()) throw new Error('回复正文不能为空')
  const original = await readLocalMail({
    kind: String(args.kind ?? 'mail'),
    mailbox: args.mailbox,
    uid: args.uid,
  })
  if (original.kind !== 'mail' && original.kind !== 'archive') {
    throw new Error('只能回复普通邮件或本地归档邮件')
  }
  const requestedTo = normalizeAddresses(args.to)
  const to = requestedTo.length ? requestedTo : normalizeAddresses(senderAddress(original.from))
  if (!to.length) throw new Error('无法从原邮件解析回复地址，请显式提供 to')
  validateAddresses(to, '回复')
  const subject = /^re:/i.test(original.subject.trim())
    ? original.subject
    : `Re: ${original.subject || '(无主题)'}`
  const references = [...new Set([
    ...original.references,
    ...(original.messageId ? [original.messageId] : []),
  ])]
  const quoted = original.text.slice(0, 2000)
  const replyBody = `${body}\n\n--- 原邮件 ---\n${quoted}`
  return {
    args: {
      kind: original.kind,
      mailbox: original.mailbox,
      uid: original.uid,
      to,
      body: replyBody,
      reply_subject: subject,
      in_reply_to: original.messageId || undefined,
      references,
      original_from: original.from,
      original_subject: original.subject,
    },
    preview: {
      title: '回复邮件（打开写信窗口）',
      fields: [
        { label: '回复给', value: to.join('、') },
        { label: '主题', value: subject },
        { label: '引用原邮件摘要', value: quoted.slice(0, 200) || '(无正文)' },
        { label: '正文', value: body },
        { label: '说明', value: '确认后打开回复写信窗口，由你在窗口内检查并发送' },
      ],
      risk: 'normal',
    },
  }
}

function externalDomains(account: MailAccount, addresses: string[]): string[] {
  const ownDomain = account.email.split('@').pop()?.toLowerCase() || MAIL_EMAIL_SUFFIX.slice(1)
  return [...new Set(addresses
    .map(address => address.split('@').pop()?.toLowerCase() || '')
    .filter(domain => domain && domain !== ownDomain))]
}

function prepareSend(args: Record<string, unknown>): PreparedPendingAction {
  const account = requireAccount()
  const to = normalizeAddresses(args.to)
  const cc = normalizeAddresses(args.cc)
  if (!to.length) throw new Error('至少需要一个收件人')
  validateAddresses(to, '收件人')
  validateAddresses(cc, '抄送')
  const subject = String(args.subject ?? '').trim()
  if (!subject) throw new Error('邮件主题不能为空')
  const body = String(args.body ?? '')
  const external = externalDomains(account, [...to, ...cc])
  const highRisk = to.length + cc.length > 3 || external.length > 0
  const references = Array.isArray(args.references)
    ? args.references.map(item => String(item).trim()).filter(Boolean)
    : []
  return {
    args: {
      to,
      cc,
      subject,
      body,
      html: args.html === true,
      in_reply_to: String(args.in_reply_to ?? '').trim() || undefined,
      references,
    },
    preview: {
      title: '直接发送邮件',
      fields: [
        { label: '收件人', value: to.join('、') },
        { label: '抄送', value: cc.join('、') || '无' },
        { label: '主题', value: subject },
        { label: '正文摘要', value: body.slice(0, 200) || '(空正文)' },
        ...(external.length ? [{ label: '外部域名提醒', value: `注意：包含外部邮箱域名 ${external.join('、')}` }] : []),
        { label: '说明', value: '将直接发送，不带附件与签名，请确认' },
      ],
      risk: highRisk ? 'high' : 'normal',
    },
  }
}

/** T3 实现：邮件工具。 */
export function registerMailTools(registry: ToolRegistry): void {
  registry.register({
    name: 'search_mail',
    kind: 'read',
    description: '搜索本地邮件索引，覆盖已缓存邮件、归档、草稿与待发送邮件。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '主题、发件人或正文关键词' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
      },
      required: ['query'],
    },
    execute: async (args): Promise<ToolResult> => {
      const query = String(args.query ?? '').trim()
      if (!query) return { ok: false, summary: '搜索邮件失败：关键词不能为空', error: '请提供 query' }
      try {
        const account = requireAccount()
        const limit = clampLimit(args.limit)
        const hits = (await mailSearch(account.email, query, limit)).slice(0, limit)
        return {
          ok: true,
          summary: hits.length
            ? `在本地邮件索引中找到 ${hits.length} 封邮件。仅覆盖本机已缓存、归档、草稿与待发送数据。`
            : '本地邮件索引无结果。搜索仅覆盖已缓存/已打开邮件、本地归档、草稿与待发送邮件。',
          data: {
            count: hits.length,
            results: hits.map(hit => ({
              kind: hit.kind,
              mailbox: hit.mailbox,
              uid: hit.uid,
              id: hit.id,
              subject: hit.subject,
              from: hit.from,
              fromName: hit.fromName,
              date: hit.date,
              snippet: hit.snippet.slice(0, 300),
              seen: hit.seen,
            })),
          },
          refs: hits.map(hit => ({ label: hit.subject || '(无主题)', action: { kind: 'mail', hit } })),
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `搜索邮件失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'read_mail',
    kind: 'read',
    description: '读取本地邮件、归档、草稿或待发送邮件的纯文本正文与附件元数据；不会自动标记已读。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['mail', 'archive', 'draft', 'outbox'] },
        mailbox: { type: 'string', description: '普通邮件所在 IMAP 文件夹' },
        uid: { type: 'integer', description: '普通邮件 UID 或本地归档 ID' },
        id: { type: 'string', description: '草稿或待发送邮件 ID' },
      },
      required: ['kind'],
    },
    execute: async (args): Promise<ToolResult> => {
      try {
        const data = await readLocalMail(args)
        const hit = mailHit(data)
        return {
          ok: true,
          summary: `已读取邮件「${data.subject || '(无主题)'}」，正文已转为纯文本并最多保留 8000 字；未修改已读状态。`,
          data,
          refs: [{ label: data.subject || '(无主题)', action: { kind: 'mail', hit } }],
        }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `读取邮件失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'compose_mail',
    kind: 'write',
    description: '经确认后打开独立写信窗口并预填内容，不直接发送。',
    parameters: {
      type: 'object',
      properties: {
        to: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        cc: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        subject: { type: 'string' },
        body: { type: 'string' },
        in_reply_to: { type: 'string' },
        references: { type: 'array', items: { type: 'string' } },
      },
      required: ['to', 'subject', 'body'],
    },
    prepare: async (args): Promise<PreparedPendingAction> => prepareCompose(args),
    execute: async (args, ctx): Promise<ToolResult> => {
      if (ctx.confirmed !== true) {
        return { ok: false, summary: '写信窗口未打开：尚未获得用户确认', error: '写操作必须由用户确认' }
      }
      try {
        const prepared = prepareCompose(args).args
        const account = requireAccount()
        await openComposeWindow(composeSeed(account, {
          title: '写信',
          to: normalizeAddresses(prepared.to),
          cc: normalizeAddresses(prepared.cc),
          subject: String(prepared.subject ?? ''),
          body: String(prepared.body ?? ''),
          inReplyTo: String(prepared.in_reply_to ?? ''),
          references: Array.isArray(prepared.references) ? prepared.references.map(String) : [],
        }))
        return { ok: true, summary: '已打开写信窗口（未发送）', data: { opened: true, sent: false } }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `打开写信窗口失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'reply_mail',
    kind: 'write',
    description: '读取原邮件元信息，经确认后打开带收件人、Re 主题和引用正文的回复窗口，不直接发送。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['mail', 'archive'], default: 'mail' },
        mailbox: { type: 'string' },
        uid: { type: 'integer' },
        body: { type: 'string', description: '用户要写的回复正文' },
        to: { type: 'array', items: { type: 'string' }, description: '可选，覆盖默认回复地址' },
      },
      required: ['uid', 'body'],
    },
    prepare: async (args): Promise<PreparedPendingAction> => prepareReply(args),
    execute: async (args, ctx: AiToolContext): Promise<ToolResult> => {
      if (ctx.confirmed !== true) {
        return { ok: false, summary: '回复窗口未打开：尚未获得用户确认', error: '写操作必须由用户确认' }
      }
      try {
        const prepared = args.reply_subject ? args : (await prepareReply(args)).args
        const to = normalizeAddresses(prepared.to)
        validateAddresses(to, '回复')
        if (!to.length) throw new Error('回复收件人为空')
        const account = requireAccount()
        await openComposeWindow(composeSeed(account, {
          title: '回复',
          to,
          subject: String(prepared.reply_subject ?? ''),
          body: String(prepared.body ?? ''),
          inReplyTo: String(prepared.in_reply_to ?? ''),
          references: Array.isArray(prepared.references) ? prepared.references.map(String) : [],
        }))
        return { ok: true, summary: '已打开回复写信窗口（未发送）', data: { opened: true, sent: false } }
      } catch (error) {
        const message = errorText(error)
        return { ok: false, summary: `打开回复窗口失败：${message}`.slice(0, 500), error: message }
      }
    },
  })

  registry.register({
    name: 'send_mail',
    kind: 'write',
    description: '经人工确认后直接通过 SMTP 发送邮件；外部域名或超过 3 个收件人属于高风险。',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' } },
        cc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
        html: { type: 'boolean', default: false },
        in_reply_to: { type: 'string' },
        references: { type: 'array', items: { type: 'string' } },
      },
      required: ['to', 'subject', 'body'],
    },
    prepare: async (args): Promise<PreparedPendingAction> => prepareSend(args),
    execute: async (args, ctx): Promise<ToolResult> => {
      if (ctx.confirmed !== true) {
        return { ok: false, summary: '邮件未发送：尚未获得用户确认', error: '写操作必须由用户确认' }
      }
      try {
        const prepared = prepareSend(args).args
        const account = requireAccount()
        await mailSend({
          account,
          to: normalizeAddresses(prepared.to),
          cc: normalizeAddresses(prepared.cc),
          subject: String(prepared.subject),
          body: String(prepared.body ?? ''),
          html: prepared.html === true,
          inReplyTo: String(prepared.in_reply_to ?? '') || undefined,
          references: Array.isArray(prepared.references) ? prepared.references.map(String) : [],
        })
        return { ok: true, summary: '邮件已发送', data: { sent: true } }
      } catch (error) {
        const message = errorText(error)
        const guidance = `${message}。发送结果可能未知，请到「已发送/待发送」核对；系统不会自动重试。`
        return { ok: false, summary: `邮件发送失败：${guidance}`.slice(0, 500), error: guidance }
      }
    },
  })
}
