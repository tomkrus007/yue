<template>
  <div class="sig-editor">
    <div class="sig-toolbar" role="toolbar" aria-label="签名格式">
      <button type="button" title="加粗" aria-label="加粗" @mousedown.prevent="format('bold')">
        <AppIcon name="bold" />
      </button>
      <button type="button" title="斜体" aria-label="斜体" @mousedown.prevent="format('italic')">
        <AppIcon name="italic" />
      </button>
      <button type="button" title="下划线" aria-label="下划线" @mousedown.prevent="format('underline')">
        <AppIcon name="underline" />
      </button>
      <button type="button" title="删除线" aria-label="删除线" @mousedown.prevent="format('strikeThrough')">
        <AppIcon name="strike" />
      </button>
      <span class="divider"></span>
      <button type="button" title="左对齐" aria-label="左对齐" @mousedown.prevent="format('justifyLeft')">
        <AppIcon name="alignLeft" />
      </button>
      <button type="button" title="居中" aria-label="居中" @mousedown.prevent="format('justifyCenter')">
        <AppIcon name="alignCenter" />
      </button>
      <button type="button" title="右对齐" aria-label="右对齐" @mousedown.prevent="format('justifyRight')">
        <AppIcon name="alignRight" />
      </button>
      <span class="divider"></span>
      <button type="button" title="插入链接" aria-label="插入链接" @mousedown.prevent="openLink">
        <AppIcon name="link" />
      </button>
      <button
        type="button"
        title="插入图片（也可以直接粘贴或拖进来）"
        aria-label="插入图片"
        @mousedown.prevent="pickImage"
      >
        <AppIcon name="image" />
      </button>
      <button
        type="button"
        title="选中的图片左环绕（文字排在右侧）"
        aria-label="图片左环绕"
        @mousedown.prevent="floatImage('left')"
      >
        <AppIcon name="floatLeft" />
      </button>
      <button
        type="button"
        title="选中的图片右环绕（文字排在左侧）"
        aria-label="图片右环绕"
        @mousedown.prevent="floatImage('right')"
      >
        <AppIcon name="floatRight" />
      </button>
      <button type="button" title="清除格式" aria-label="清除格式" @mousedown.prevent="clearFormat">
        <AppIcon name="close" />
      </button>
    </div>
    <div v-if="link.open" class="sig-link">
      <input
        ref="linkInput"
        v-model.trim="link.url"
        placeholder="https://"
        @keydown.enter.prevent="applyLink"
      />
      <button type="button" class="sig-small" @click="applyLink">确定</button>
      <button type="button" class="sig-small" @click="link.open = false">取消</button>
    </div>
    <div
      ref="editor"
      class="sig-body"
      contenteditable="true"
      role="textbox"
      aria-multiline="true"
      aria-label="邮件签名"
      :data-placeholder="placeholder"
      @input="onInput"
      @click="onEditorClick"
      @blur="onBlur"
      @paste="onPaste"
      @drop="onDrop"
      @dragover="onDragOver"
    ></div>
    <p v-if="status" class="sig-status">{{ status }}</p>
    <input ref="fileInput" class="sig-file" type="file" accept="image/*" multiple @change="onFilePicked" />
  </div>
</template>

<script setup lang="ts">
/**
 * 邮件签名编辑器（所见即所得）。
 *
 * 直接编辑 HTML，支持基础文字格式、对齐、链接和图片；图片可以粘贴、拖入或从
 * 文件选择。图片会先压到 640px 宽以内并转成 `data:` URL 存进签名，发送时由
 * Rust 侧转成 `multipart/related` 的 inline 部件（见 `mail.rs::extract_inline_images`）。
 */
import { nextTick, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { escapeHtml, sanitizeSignatureHtml, textToHtml } from '../services/mailHtml'

const props = withDefaults(defineProps<{ modelValue: string; placeholder?: string }>(), {
  placeholder: '例如：\n张三\n投资部 · 020-12345678',
})
const emit = defineEmits<{ (event: 'update:modelValue', value: string): void }>()

/** 签名 HTML 总长度上限：localStorage 每域名配额有限，超了存不进去。 */
const MAX_HTML_LENGTH = 1_800_000
/** 单张图片超过这个宽度就等比缩小，避免几 MB 的原图塞进签名。 */
const MAX_IMAGE_WIDTH = 640
/** 小图原样保留：GIF 动图经过 canvas 会只剩一帧。 */
const KEEP_ORIGINAL_BYTES = 200 * 1024

const editor = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const linkInput = ref<HTMLInputElement | null>(null)
const link = ref({ open: false, url: '' })
const status = ref('')
let statusTimer: ReturnType<typeof setTimeout> | undefined
let savedRange: Range | null = null

function onInput() {
  emit('update:modelValue', editor.value?.innerHTML ?? '')
}

function showStatus(message: string) {
  status.value = message
  if (statusTimer) clearTimeout(statusTimer)
  statusTimer = setTimeout(() => {
    status.value = ''
    statusTimer = undefined
  }, 4000)
}

/** 工具栏按下时不让编辑器失焦，选区还在才能插入格式。 */
function rememberRange() {
  const selection = window.getSelection()
  if (!selection || !selection.rangeCount) {
    savedRange = null
    return
  }
  const range = selection.getRangeAt(0)
  savedRange = editor.value?.contains(range.commonAncestorContainer) ? range.cloneRange() : null
}

function restoreRange() {
  const el = editor.value
  if (!el) return
  el.focus()
  if (!savedRange || !el.contains(savedRange.startContainer)) {
    placeCaretAtEnd(el)
    return
  }
  const selection = window.getSelection()
  if (!selection) return
  selection.removeAllRanges()
  selection.addRange(savedRange)
}

/** 没有可用选区时把光标放到末尾，图片插在已有内容后面。 */
function placeCaretAtEnd(el: HTMLElement) {
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function format(command: string) {
  editor.value?.focus()
  document.execCommand(command, false)
  onInput()
}

function clearFormat() {
  editor.value?.focus()
  document.execCommand('removeFormat')
  document.execCommand('formatBlock', false, 'p')
  onInput()
}

/** 最近点选的图片：工具栏的环绕按钮作用于它，让文字排在图片旁边。 */
let selectedImage: HTMLImageElement | null = null

function onEditorClick(event: MouseEvent) {
  selectedImage = event.target instanceof HTMLImageElement ? event.target : null
}

function floatImage(side: 'left' | 'right') {
  const image = selectedImage
  if (!image || !editor.value?.contains(image)) {
    showStatus('先点一下要排版的图片')
    return
  }
  if (image.style.float === side) {
    image.style.float = ''
    image.style.margin = ''
  } else {
    image.style.float = side
    image.style.margin = side === 'left' ? '0 12px 8px 0' : '0 0 8px 12px'
  }
  onInput()
}

/** 链接：先记住选区，输入框拿到焦点后原选区就丢了。 */
function openLink() {
  rememberRange()
  link.value = { open: true, url: '' }
  void nextTick(() => linkInput.value?.focus())
}

function applyLink() {
  const raw = link.value.url.trim()
  link.value.open = false
  if (!raw) return
  const url = /^(https?:|mailto:)/i.test(raw) ? raw : `https://${raw}`
  restoreRange()
  const selection = window.getSelection()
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

/* ---------------- 图片：粘贴 / 拖入 / 文件选择 ---------------- */

function pickImage() {
  rememberRange()
  fileInput.value?.click()
}

async function onFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? []).filter((file) => file.type.startsWith('image/'))
  input.value = ''
  await insertImages(files)
}

function imageFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  const files: File[] = []
  for (const item of Array.from(data.items)) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  if (!files.length) {
    for (const file of Array.from(data.files)) {
      if (file.type.startsWith('image/')) files.push(file)
    }
  }
  return files
}

async function onPaste(event: ClipboardEvent) {
  const data = event.clipboardData
  if (!data) return
  const files = imageFiles(data)
  if (files.length) {
    event.preventDefault()
    rememberRange()
    await insertImages(files)
    return
  }
  event.preventDefault()
  const rich = data.getData('text/html')
  const plain = data.getData('text/plain')
  if (rich) insertHtml(sanitizeSignatureHtml(rich))
  else if (plain) insertHtml(textToHtml(plain))
}

function onDragOver(event: DragEvent) {
  const data = event.dataTransfer
  if (!data) return
  const hasImage = Array.from(data.items).some(
    (item) => item.kind === 'file' && item.type.startsWith('image/'),
  )
  const types = Array.from(data.types)
  if (!hasImage && !types.includes('text/html') && !types.includes('text/plain')) return
  event.preventDefault()
  data.dropEffect = 'copy'
}

async function onDrop(event: DragEvent) {
  const data = event.dataTransfer
  if (!data) return
  const files = imageFiles(data)
  if (files.length) {
    event.preventDefault()
    // 把光标放到落点，图片插在用户松手的位置。
    positionCaretAt(event.clientX, event.clientY)
    await insertImages(files)
    return
  }
  // 从网页拖过来的图片/文字是 HTML 片段：走和粘贴一样的净化。
  const rich = data.getData('text/html')
  const plain = data.getData('text/plain')
  if (!rich && !plain) return
  event.preventDefault()
  positionCaretAt(event.clientX, event.clientY)
  insertHtml(rich ? sanitizeSignatureHtml(rich) : textToHtml(plain))
}

/** 按落点坐标放光标；拿不到坐标就沿用当前选区。 */
function positionCaretAt(x: number, y: number) {
  const point = (
    document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }
  ).caretRangeFromPoint?.(x, y)
  if (!point || !editor.value?.contains(point.commonAncestorContainer)) return
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(point)
  rememberRange()
}

function insertHtml(html: string) {
  if (!html) return
  restoreRange()
  document.execCommand('insertHTML', false, html)
  onInput()
}

async function insertImages(files: File[]) {
  if (!files.length) return
  const current = editor.value?.innerHTML.length ?? 0
  const pieces: string[] = []
  let added = 0
  for (const file of files) {
    try {
      const src = await normalizeImage(file)
      if (current + added + src.length > MAX_HTML_LENGTH) {
        showStatus('签名图片过大，请换一张更小的图片')
        continue
      }
      pieces.push(
        `<img src="${src}" alt="签名图片" style="max-width:100%;height:auto;vertical-align:middle;">`,
      )
      added += src.length
    } catch {
      showStatus('图片读取失败，请换一张再试')
    }
  }
  if (!pieces.length) return
  insertHtml(pieces.join('<br>'))
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取失败'))
    reader.readAsDataURL(file)
  })
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('图片无法解码'))
    image.src = src
  })
}

/** 大图等比缩到 640px 宽；PNG/SVG 保留透明，其它转 JPEG。 */
async function normalizeImage(file: File): Promise<string> {
  const dataUrl = await readAsDataUrl(file)
  const raster = /^image\/(?:png|jpe?g|gif|webp|bmp)$/i.test(file.type)
  if (raster && (!dataUrl || file.size <= KEEP_ORIGINAL_BYTES)) return dataUrl
  const image = await loadImage(dataUrl)
  const width = image.naturalWidth || image.width
  if (!width) return dataUrl
  const scale = Math.min(1, MAX_IMAGE_WIDTH / width)
  if (raster && scale === 1 && file.size <= KEEP_ORIGINAL_BYTES * 3) return dataUrl
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale))
  const context = canvas.getContext('2d')
  if (!context) return dataUrl
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const type = /^image\/(?:png|svg\+xml)$/i.test(file.type) ? 'image/png' : 'image/jpeg'
  return canvas.toDataURL(type, 0.88)
}

/** 失焦时统一净化一次：粘贴/拖入的内容不留脚本和事件属性。 */
function onBlur() {
  const el = editor.value
  if (!el) return
  const clean = sanitizeSignatureHtml(el.innerHTML)
  if (clean === el.innerHTML) return
  el.innerHTML = clean
  onInput()
}

watch(
  () => props.modelValue,
  (value) => {
    const el = editor.value
    if (!el || value === el.innerHTML) return
    el.innerHTML = sanitizeSignatureHtml(value)
  },
)

onMounted(() => {
  if (editor.value) editor.value.innerHTML = sanitizeSignatureHtml(props.modelValue)
})
</script>

<style scoped>
.sig-editor {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  overflow: hidden;
}
.sig-toolbar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-bottom: 1px solid var(--divider);
  background: var(--bg-subtle);
  flex-wrap: wrap;
}
.sig-toolbar button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 5px;
  color: var(--text);
  background: transparent;
}
.sig-toolbar button:hover {
  background: var(--hover);
}
.sig-toolbar .divider {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: var(--divider);
}
.sig-link {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--divider);
}
.sig-link input {
  flex: 1;
  min-width: 0;
  padding: 4px 7px;
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface);
  color: var(--text);
}
.sig-small {
  padding: 3px 8px;
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  color: var(--text);
  background: var(--surface);
}
.sig-small:hover {
  background: var(--hover);
}
/*
 * 邮件正文固定按收件端「白底黑字」渲染（读信页的 iframe 也是白底），编辑区跟随：
 * 签名里粘贴进来的文字常带写死的 `color: rgb(23,23,23)`，深色主题下会和
 * 深色背景糊成一片；白底才能保证所见即所得。
 */
.sig-body {
  min-height: 140px;
  max-height: 320px;
  overflow-y: auto;
  padding: 8px 10px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--mail-ink);
  background: var(--mail-paper);
  outline: none;
  word-break: break-word;
}
/* 白色编辑区上仍用浅色主题的滚动条，避免深色主题的浅色滑块在纸上看不见。 */
.sig-body::-webkit-scrollbar-thumb {
  background: var(--mail-scrollbar);
}
.sig-body:empty::before {
  content: attr(data-placeholder);
  color: var(--text-muted);
  white-space: pre-wrap;
  pointer-events: none;
}
.sig-body :deep(img) {
  max-width: 100%;
  height: auto;
}
.sig-status {
  margin: 0;
  padding: 4px 10px 6px;
  font-size: 11px;
  color: var(--danger);
}
.sig-file {
  display: none;
}
</style>
