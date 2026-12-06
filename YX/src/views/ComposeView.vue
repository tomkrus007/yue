<template>
  <div class="compose-page">
    <header class="compose-head">
      <h3>{{ title }}</h3>
      <span v-if="account" class="account" :title="account.email">{{ account.email }}</span>
      <span class="spacer"></span>
      <button class="icon-btn" title="关闭窗口" @click="requestClose" aria-label="关闭窗口"><AppIcon name="close" /></button>
    </header>

    <p v-if="!ready" class="compose-empty">{{ error || '正在准备写信窗口…' }}</p>

    <form v-else class="compose-form" @submit.prevent="submitSend">
      <label class="field">
        收件人
        <RecipientField v-model="to" placeholder="多个地址用逗号分隔，可输入姓名联想" />
      </label>
      <label class="field">
        抄送
        <RecipientField v-model="cc" placeholder="可留空" :limit="5" />
      </label>
      <label class="field">
        主题
        <input v-model.trim="subject" placeholder="可留空" />
      </label>
      <div class="field grow">
        <div class="field-head">
          <span>正文</span>
          <div class="mode-switch" role="group" aria-label="正文格式">
            <button
              type="button"
              :class="{ active: !htmlMode }"
              title="纯文本：按 text/plain 发送，不解析 HTML 标签"
              @click="switchMode(false)"
            ><AppIcon name="list" /> 纯文本</button>
            <button
              type="button"
              :class="{ active: htmlMode }"
              title="HTML：支持格式，发送时同时带纯文本备选"
              @click="switchMode(true)"
            ><AppIcon name="edit" /> HTML</button>
          </div>
        </div>
        <div v-if="htmlMode" class="editor-box">
          <div class="editor-toolbar" role="toolbar" aria-label="正文格式">
            <button type="button" title="加粗" @mousedown.prevent="format('bold')" aria-label="加粗"><AppIcon name="bold" /></button>
            <button type="button" title="斜体" @mousedown.prevent="format('italic')" aria-label="斜体"><AppIcon name="italic" /></button>
            <button type="button" title="下划线" @mousedown.prevent="format('underline')" aria-label="下划线"><AppIcon name="underline" /></button>
            <button type="button" title="删除线" @mousedown.prevent="format('strikeThrough')" aria-label="删除线"><AppIcon name="strike" /></button>
            <span class="divider"></span>
            <button type="button" title="无序列表" @mousedown.prevent="format('insertUnorderedList')" aria-label="无序列表"><AppIcon name="list" /></button>
            <button type="button" title="有序列表" @mousedown.prevent="format('insertOrderedList')" aria-label="有序列表"><AppIcon name="ordered" /></button>
            <button type="button" title="引用原文" @mousedown.prevent="formatBlock('blockquote')" aria-label="引用原文"><AppIcon name="quote" /></button>
            <button type="button" title="插入链接" @mousedown.prevent="openLink" aria-label="插入链接"><AppIcon name="link" /></button>
            <button type="button" title="清除格式" @mousedown.prevent="removeFormat" aria-label="清除格式"><AppIcon name="close" /></button>
          </div>
          <div v-if="link.open" class="link-row">
            <input
              ref="linkInput"
              v-model.trim="link.url"
              placeholder="https://"
              @keydown.enter.prevent="applyLink"
            />
            <button type="button" class="ghost" @click="applyLink"><AppIcon name="check" /> 确定</button>
            <button type="button" class="ghost" @click="link.open = false" title="取消"><AppIcon name="close" /> 取消</button>
          </div>
          <div
            ref="editor"
            class="editor"
            contenteditable="true"
            @input="onInput"
            @paste="onPaste"
            @keydown="onEditorKeydown"
          ></div>
        </div>
        <textarea
          v-else
          ref="plainEditor"
          v-model="plain"
          class="plain-editor"
          placeholder="纯文本正文"
          @keydown="onPlainKeydown"
        ></textarea>
      </div>
      <div class="attach-edit">
        <button type="button" class="ghost" @click="pickAttachments" title="添加附件" aria-label="添加附件"><AppIcon name="paperclip" /></button>
        <ul v-if="attachments.length" class="attach-list">
          <li v-for="(path, index) in attachments" :key="path">
            <span class="attach-name">{{ baseName(path) }}</span>
            <button
              type="button"
              class="draft-remove"
              title="移除附件"
              @click="attachments.splice(index, 1)" aria-label="移除附件"><AppIcon name="close" /></button>
          </li>
        </ul>
      </div>
      <p class="hint">
        {{ savedHint || '草稿自动保存在本地；点「存草稿」会同时同步到服务器邮箱' }}
      </p>
      <p v-if="error" class="compose-error">{{ error }}</p>
      <div class="actions">
        <button type="button" class="ghost" @click="requestClose" title="取消"><AppIcon name="close" /> 取消</button>
        <button type="button" class="ghost" :disabled="busy" @click="saveDraftNow" title="存草稿"><AppIcon name="save" /> 存草稿</button>
        <button
          v-if="error && canQueue"
          type="button"
          class="ghost"
          :disabled="busy"
          title="发送失败时先把这封信留在本地，联网后再试"
          @click="queueFailedSend"
        >
          <AppIcon name="archive" /> 存入待发送
        </button>
        <button type="submit" class="primary" :disabled="busy" :title="busy ? '发送中…' : '发送'"><AppIcon name="send" /> {{ busy ? '发送中…' : '发送' }}</button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
/**
 * 写信窗口（写信 / 编辑草稿 / 回复 / 转发共用）。
 *
 * 独立 Tauri 窗口，不再挡主窗口：编辑、存草稿、发送都在这里完成，主窗口只通过
 * `mail:compose-result` 事件刷新草稿与待发送列表。
 * 预填内容由主窗口经 Rust 暂存后按窗口标签取回（见 `services/composeWindow.ts`）。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { open } from '@tauri-apps/plugin-dialog'
import RecipientField from '../components/RecipientField.vue'
import {
  bindComposeDraft,
  closeComposeWindow,
  loadComposeSeed,
  notifyComposeResult,
  type ComposeResult,
} from '../services/composeWindow'
import {
  mailDraftDelete,
  mailDraftDiscard,
  mailDraftPush,
  mailDraftSave,
  mailOutboxAdd,
  mailSend,
  type MailAccount,
} from '../services/mail'
import { escapeHtml, htmlToText, sanitizeMailHtml, textToHtml } from '../services/mailHtml'

const appWindow = getCurrentWindow()
const title = ref('写信')
const account = ref<MailAccount | null>(null)
/** 当前账号签名（HTML，可带图片）：判断「正文只剩签名」时要从正文里剔除。 */
const signature = ref('')

const draftId = ref('')
const to = ref('')
const cc = ref('')
const subject = ref('')
/** HTML 模式：true 时正文是 `html`，false 时是纯文本 `plain`。 */
const htmlMode = ref(true)
/** 正文 HTML 源码；自动保存、发送都以它为准。 */
const html = ref('')
/** 纯文本模式下的正文。 */
const plain = ref('')
const editor = ref<HTMLElement | null>(null)
const plainEditor = ref<HTMLTextAreaElement | null>(null)
const linkInput = ref<HTMLInputElement | null>(null)
const link = ref({ open: false, url: '' })
const attachments = ref<string[]>([])
const inReplyTo = ref('')
const references = ref<string[]>([])
const savedHint = ref('')

const ready = ref(false)
const busy = ref(false)
const error = ref('')
/** 这次错误是不是发送失败（决定要不要给「存入发件箱」）。 */
const canQueue = ref(false)

let draftTimer: ReturnType<typeof setTimeout> | undefined
/** 已经在收尾：再来的关窗请求直接放行，避免重复落草稿。 */
let closing = false
let unlistenClose: (() => void) | undefined

function messageOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message
  return String(value)
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

/** 与后端一致：按逗号/分号/空白切地址（带显示名的写法不支持）。 */
function splitAddresses(value: string): string[] {
  return value
    .split(/[,;，；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 签名的可见文字：纯文本模式判空时用。 */
const signatureText = computed(() => htmlToText(signature.value))

function bodyWithoutSignature(text: string): string {
  const sig = signatureText.value.trim()
  if (!sig) return text
  const index = text.indexOf(sig)
  if (index < 0) return text
  return `${text.slice(0, index)}${text.slice(index + sig.length)}`
}

/** 去掉开头连续的空白段落（新建邮件在签名前留出的空行）。 */
function trimLeadingBlankBlocks(markup: string): string {
  let rest = markup.trimStart()
  for (;;) {
    const next = rest.replace(/^<p\b[^>]*>\s*(?:<br\s*\/?>)?\s*<\/p>\s*/i, '')
    if (next === rest) return rest
    rest = next
  }
}

/** 去掉正文开头的签名 HTML（写信/回复时签名固定插在最前面，写信前面还留有空白行）。 */
function stripSignatureHtml(markup: string): string {
  const sig = signature.value.trim()
  if (!sig) return markup
  const body = trimLeadingBlankBlocks(markup)
  if (!body.startsWith(sig)) return markup
  return body.slice(sig.length).replace(/^(?:<br\s*\/?>|\s)+/i, '')
}

/** 编辑器 HTML 的可见文字；图片等无文字内容也算有正文。 */
function htmlText(): string {
  return htmlToText(html.value)
}

const EMPTY_HTML = /^(?:<br\s*\/?>)*\s*$/i

function hasContent(): boolean {
  // 签名里有图片时纯文本判空会失效，所以先按 HTML 前缀把签名整段剔掉。
  const rest = htmlMode.value ? stripSignatureHtml(html.value) : ''
  const restText = htmlMode.value ? bodyWithoutSignature(htmlToText(rest)) : ''
  return Boolean(
    to.value ||
      cc.value ||
      subject.value ||
      (htmlMode.value
        ? restText.trim() || (!EMPTY_HTML.test(rest) && /<img\b/i.test(rest))
        : bodyWithoutSignature(plain.value).trim()) ||
      attachments.value.length,
  )
}

/** 发送/入发件箱用：按当前模式取正文，空编辑器归一成空串。 */
function outgoingBody(): string {
  if (!htmlMode.value) return plain.value
  return htmlText().trim() || /<img\b/i.test(html.value) ? html.value : ''
}

/** 草稿只存本地；内容全空则删掉已有草稿。 */
async function persistDraft(): Promise<void> {
  const current = account.value
  if (!current || !ready.value) return
  const accountId = current.email
  if (!hasContent()) {
    if (draftId.value) {
      const id = draftId.value
      await mailDraftDiscard(current, id).catch(() => {})
      await mailDraftDelete(accountId, id).catch(() => {})
      draftId.value = ''
      void bindComposeDraft('')
    }
    return
  }
  try {
    const nextId = await mailDraftSave(accountId, {
      id: draftId.value || undefined,
      to: to.value,
      cc: cc.value,
      subject: subject.value,
      body: htmlMode.value ? html.value : plain.value,
      html: htmlMode.value,
      attachments: [...attachments.value],
      inReplyTo: inReplyTo.value || null,
      references: [...references.value],
    })
    // 第一次自动保存才拿到草稿 id，登记后主窗口再点这封草稿只会聚焦这个窗口
    if (nextId !== draftId.value) void bindComposeDraft(nextId)
    draftId.value = nextId
    savedHint.value = '草稿已保存到本地'
  } catch {
    savedHint.value = '草稿暂时无法保存'
  }
}

/** 点「存草稿」才把本地草稿推到服务器邮箱（自动保存仍然只落本地）。 */
async function pushDraftToServer(): Promise<void> {
  const current = account.value
  const id = draftId.value
  if (!current || !id) return
  savedHint.value = '草稿已保存到本地，正在同步到服务器…'
  try {
    const result = await mailDraftPush(current, id)
    savedHint.value = `草稿已保存并同步到「${result.mailbox}」`
  } catch (e) {
    savedHint.value = `草稿已保存到本地；同步到服务器失败：${messageOf(e)}`
  }
}

async function saveDraftNow() {
  if (draftTimer) clearTimeout(draftTimer)
  draftTimer = undefined
  await persistDraft()
  await pushDraftToServer()
}

async function pickAttachments() {
  try {
    const picked = await open({ multiple: true, title: '选择附件' })
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : []
    for (const path of paths) {
      if (path && !attachments.value.includes(path)) attachments.value.push(path)
    }
  } catch (e) {
    error.value = messageOf(e)
  }
}

/* ---------------- 纯文本 / HTML 模式 ---------------- */

/** 最近一次 HTML 内容；从纯文本切回且没改过纯文本时恢复原格式。 */
let htmlSnapshot = ''
/** 从 HTML 转出的纯文本快照，用来判断纯文本有没有被改过。 */
let plainSnapshot = ''

function switchMode(next: boolean) {
  if (next === htmlMode.value) return
  link.value.open = false
  if (next) {
    html.value =
      plain.value === plainSnapshot && htmlSnapshot ? htmlSnapshot : textToHtml(plain.value)
    htmlSnapshot = html.value
    htmlMode.value = true
    void nextTick(() => {
      if (editor.value) editor.value.innerHTML = html.value
    })
  } else {
    htmlSnapshot = html.value
    plainSnapshot = htmlText()
    plain.value = plainSnapshot
    htmlMode.value = false
    void nextTick(() => plainEditor.value?.focus())
  }
}

/* ---------------- 富文本编辑 ---------------- */

function onInput() {
  html.value = editor.value?.innerHTML ?? ''
  htmlSnapshot = html.value
}

/** Tab 在正文里是缩进，不是切换焦点；列表内缩进一级，普通段落插入四个空格。 */
function onEditorKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
    return
  }
  event.preventDefault()
  const selection = window.getSelection()
  const anchor = selection?.anchorNode
  const element = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null)
  if (element?.closest('li')) {
    document.execCommand('indent')
  } else {
    document.execCommand('insertHTML', false, '&nbsp;&nbsp;&nbsp;&nbsp;')
  }
  onInput()
}

/** 纯文本 textarea 里的 Tab 同样插入制表符并保留焦点。 */
function onPlainKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
    return
  }
  const el = plainEditor.value
  if (!el) return
  event.preventDefault()
  const start = el.selectionStart
  const end = el.selectionEnd
  plain.value = `${plain.value.slice(0, start)}\t${plain.value.slice(end)}`
  void nextTick(() => {
    el.selectionStart = start + 1
    el.selectionEnd = start + 1
  })
}

/** 工具栏按钮统一走 `execCommand`（WebKit 支持稳定，够用且不引第三方编辑器）。 */
function format(command: string, value?: string) {
  editor.value?.focus()
  document.execCommand(command, false, value)
  onInput()
}

function formatBlock(tag: string) {
  format('formatBlock', tag)
}

function removeFormat() {
  editor.value?.focus()
  document.execCommand('removeFormat')
  document.execCommand('formatBlock', false, 'p')
  onInput()
}

/** 点链接按钮时先记住选区，输入框拿到焦点后原选区就丢了。 */
let savedRange: Range | null = null
function rememberSelection() {
  const selection = window.getSelection()
  savedRange = selection && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null
}

function openLink() {
  rememberSelection()
  link.value = { open: true, url: '' }
  void nextTick(() => linkInput.value?.focus())
}

function applyLink() {
  const raw = link.value.url.trim()
  link.value.open = false
  if (!raw) return
  const url = /^(https?:|mailto:)/i.test(raw) ? raw : `https://${raw}`
  const el = editor.value
  if (!el) return
  el.focus()
  const selection = window.getSelection()
  if (savedRange && selection) {
    selection.removeAllRanges()
    selection.addRange(savedRange)
  }
  if (selection && !selection.isCollapsed) {
    document.execCommand('createLink', false, url)
  } else {
    document.execCommand(
      'insertHTML',
      false,
      `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`,
    )
  }
  onInput()
}

/** 粘贴别人的内容先净化：外部 HTML 可能带脚本、事件属性和整页样式。 */
function onPaste(event: ClipboardEvent) {
  const data = event.clipboardData
  if (!data) return
  event.preventDefault()
  const rich = data.getData('text/html')
  const plain = data.getData('text/plain')
  if (rich) {
    document.execCommand('insertHTML', false, sanitizeMailHtml(rich))
  } else if (plain) {
    document.execCommand('insertHTML', false, textToHtml(plain))
  }
  onInput()
}

/** 发送失败后把这封信留在本地，联网再从主窗口侧栏重试。 */
async function queueFailedSend() {
  const current = account.value
  if (!current) return
  try {
    await mailOutboxAdd(current.email, {
      to: to.value,
      cc: cc.value,
      subject: subject.value,
      body: outgoingBody(),
      html: htmlMode.value,
      attachments: [...attachments.value],
      inReplyTo: inReplyTo.value || null,
      references: [...references.value],
    })
    // 内容已转移到发件箱，别让草稿再留一份。
    const id = draftId.value
    if (id) {
      await mailDraftDiscard(current, id).catch(() => {})
      await mailDraftDelete(current.email, id).catch(() => {})
    }
    draftId.value = ''
    await finishAndClose(false, {
      kind: 'queued',
      notice: '已存入「待发送」，联网后在邮件页点它重试',
    })
  } catch (e) {
    error.value = messageOf(e)
  }
}

async function submitSend() {
  const current = account.value
  if (!current || busy.value) return
  const toList = splitAddresses(to.value)
  if (!toList.length) {
    error.value = '请填写收件人'
    canQueue.value = false
    return
  }
  busy.value = true
  error.value = ''
  canQueue.value = false
  const id = draftId.value
  try {
    await mailSend({
      account: current,
      to: toList,
      cc: splitAddresses(cc.value),
      subject: subject.value,
      body: outgoingBody(),
      html: htmlMode.value,
      attachments: [...attachments.value],
      inReplyTo: inReplyTo.value || undefined,
      references: [...references.value],
    })
    if (id) {
      await mailDraftDiscard(current, id).catch(() => {})
      await mailDraftDelete(current.email, id).catch(() => {})
    }
    draftId.value = ''
    await finishAndClose(false, {
      kind: 'sent',
      notice: '已发送；服务端约 20 秒后写入「已发送」',
    })
  } catch (e) {
    error.value = messageOf(e)
    canQueue.value = true
  } finally {
    busy.value = false
  }
}

function requestClose() {
  if (busy.value) {
    error.value = '正在发送，请等发送完成再关闭窗口'
    return
  }
  void finishAndClose(true)
}

/**
 * 收尾：先按需要落本地草稿，再通知主窗口刷新，最后让 Rust 销毁窗口。
 * 关窗时用的是同一套路（系统关窗按钮先 preventDefault）。
 */
async function finishAndClose(persist: boolean, result?: ComposeResult): Promise<void> {
  if (closing) return
  closing = true
  if (draftTimer) clearTimeout(draftTimer)
  draftTimer = undefined
  if (persist) await persistDraft().catch(() => {})
  await notifyComposeResult(result ?? { kind: 'closed', draftId: draftId.value || undefined }).catch(
    () => {},
  )
  await closeComposeWindow().catch(() => {})
}

// 写信内容变动后 1.5 秒自动存草稿
watch(
  () => [
    to.value,
    cc.value,
    subject.value,
    htmlMode.value,
    html.value,
    plain.value,
    attachments.value.join('|'),
  ],
  () => {
    if (!ready.value) return
    if (draftTimer) clearTimeout(draftTimer)
    draftTimer = setTimeout(() => {
      draftTimer = undefined
      void persistDraft()
    }, 1500)
  },
)

onMounted(async () => {
  // 先 preventDefault 再 await：Tauri 要求同步决定这次关窗要不要拦下来
  unlistenClose = await appWindow.onCloseRequested(async (event) => {
    if (closing) return
    event.preventDefault()
    if (busy.value) {
      error.value = '正在发送，请等发送完成再关闭窗口'
      return
    }
    await finishAndClose(true)
  })

  try {
    const seed = await loadComposeSeed()
    if (!seed) {
      error.value = '写信内容已失效，请回到邮件页重新打开'
      return
    }
    title.value = seed.title
    account.value = seed.account
    signature.value = seed.signatureHtml
    draftId.value = seed.draftId
    to.value = seed.to
    cc.value = seed.cc
    subject.value = seed.subject
    // 旧草稿/旧预填内容是纯文本时按纯文本模式打开；HTML 草稿直接放源码。
    htmlMode.value = seed.html
    if (seed.html) {
      html.value = seed.body
      htmlSnapshot = seed.body
    } else {
      plain.value = seed.body
    }
    attachments.value = [...seed.attachments]
    inReplyTo.value = seed.inReplyTo
    references.value = [...seed.references]
    savedHint.value = seed.savedHint
    ready.value = true
    await nextTick()
    if (htmlMode.value && editor.value) editor.value.innerHTML = html.value
    // 编辑已有草稿：先登记，主窗口重复点同一封时只聚焦这个窗口
    if (seed.draftId) void bindComposeDraft(seed.draftId)
  } catch (e) {
    error.value = messageOf(e)
  }
})

onUnmounted(() => {
  unlistenClose?.()
  unlistenClose = undefined
  if (draftTimer) clearTimeout(draftTimer)
  draftTimer = undefined
})
</script>

<style scoped>
.compose-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}
.compose-head {
  height: 48px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px 0 20px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.compose-head h3 { font-size: 14px; font-weight: 600; }
.account { font-size: 12px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spacer { flex: 1; }
.icon-btn {
  width: 26px; height: 26px; border-radius: 6px; padding: 0;
  font-size: 12px; background: transparent; color: var(--text-muted);
}
.icon-btn:hover { background: var(--hover); color: var(--text); }

.compose-empty {
  padding: 24px 20px;
  font-size: 13px;
  color: var(--text-muted);
}

.compose-form {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 20px 16px;
  overflow-y: auto;
}
.field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); }
.field input {
  border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px;
  font-size: 13px; color: var(--text); background: var(--surface);
}
.field input:focus { border-color: var(--primary); outline: none; }
.field.grow { flex: 1; min-height: 240px; }
.field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.mode-switch {
  display: flex; gap: 2px; padding: 2px;
  border: 1px solid var(--border); border-radius: 6px; background: var(--bg);
}
.mode-switch button {
  padding: 2px 8px; font-size: 11px; border-radius: 4px;
  background: transparent; color: var(--text-muted);
}
.mode-switch button:hover { color: var(--text); }
.mode-switch button.active { background: var(--surface); color: var(--text); }

.plain-editor {
  flex: 1; min-height: 200px; resize: none; outline: none;
  border: 1px solid var(--border); border-radius: 6px; padding: 9px 10px;
  font-family: inherit; font-size: 13px; line-height: 1.6;
  color: var(--text); background: var(--surface);
  white-space: pre-wrap; tab-size: 4;
}
.plain-editor:focus { border-color: var(--primary); }

.editor-box {
  flex: 1; min-height: 0; display: flex; flex-direction: column;
  border: 1px solid var(--border); border-radius: 6px;
  background: var(--surface); overflow: hidden;
}
.editor-box:focus-within { border-color: var(--primary); }
.editor-toolbar {
  display: flex; align-items: center; flex-wrap: wrap; gap: 2px;
  padding: 4px 6px; border-bottom: 1px solid var(--border);
}
.editor-toolbar button {
  padding: 3px 7px; font-size: 12px; border-radius: 4px;
  background: transparent; color: var(--text-muted);
}
.editor-toolbar button:hover { background: var(--hover); color: var(--text); }
.editor-toolbar .divider { width: 1px; height: 16px; margin: 0 4px; background: var(--border); }
.link-row { display: flex; gap: 6px; padding: 6px; border-bottom: 1px solid var(--border); }
.link-row input { flex: 1; padding: 4px 7px; font-size: 12px; background: var(--bg); color: var(--text); }
/* 正文按收件端「白底黑字」渲染（签名/引用里常带写死的深色），深色主题下也保持白底。 */
.editor {
  flex: 1; min-height: 200px; padding: 9px 10px; overflow-y: auto; outline: none;
  font-size: 13px; line-height: 1.6; color: var(--mail-ink); background: var(--mail-paper); word-break: break-word;
}
.editor::-webkit-scrollbar-thumb { background: var(--mail-scrollbar); }
.editor:empty::before { content: '输入正文…'; color: var(--text-muted); }
.editor :deep(blockquote) {
  margin: 6px 0; padding-left: 10px; border-left: 3px solid var(--border); color: var(--text-muted);
}
.editor :deep(table) { border-collapse: collapse; max-width: 100%; }
.editor :deep(td), .editor :deep(th) { border: 1px solid var(--border); padding: 3px 6px; }
.editor :deep(a) { color: var(--primary); text-decoration: underline; }
.editor :deep(img) { max-width: 100%; }
.editor :deep(ul), .editor :deep(ol) { padding-left: 24px; }

.hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.compose-error {
  margin: 0; padding: 6px 9px; border-radius: 6px; font-size: 12px; line-height: 1.5;
  background: var(--danger-soft); color: var(--danger);
}
.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }

.attach-edit { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.attach-list { list-style: none; display: flex; flex-direction: column; gap: 4px; width: 100%; }
.attach-list li { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.attach-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.ghost {
  padding: 4px 10px; font-size: 12px; border: 1px solid var(--border);
  border-radius: 6px; color: var(--text); background: var(--surface);
}
.ghost:hover { background: var(--hover); }
.ghost:disabled { opacity: 0.5; cursor: default; }
.primary { padding: 6px 16px; font-size: 13px; border-radius: 6px; background: var(--primary); color: #fff; }
.primary:hover { background: var(--primary-hover); }
.primary:disabled { opacity: 0.6; cursor: default; }
.draft-remove {
  width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0;
  font-size: 10px; color: var(--text-muted);
  background: transparent; padding: 0;
}
.draft-remove:hover { background: var(--danger-soft); color: var(--danger); }
</style>
