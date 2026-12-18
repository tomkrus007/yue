<template>
  <div class="invite-editor">
    <div class="invite-toolbar" role="toolbar" aria-label="邀请正文格式">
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
      <span class="divider" aria-hidden="true"></span>
      <button type="button" title="无序列表" aria-label="无序列表" @mousedown.prevent="format('insertUnorderedList')">
        <AppIcon name="list" />
      </button>
      <button type="button" title="有序列表" aria-label="有序列表" @mousedown.prevent="format('insertOrderedList')">
        <AppIcon name="ordered" />
      </button>
      <span class="divider" aria-hidden="true"></span>
      <button type="button" title="插入链接" aria-label="插入链接" @mousedown.prevent="openLink">
        <AppIcon name="link" />
      </button>
      <button type="button" title="清除格式" aria-label="清除格式" @mousedown.prevent="clearFormat">
        <AppIcon name="close" />
      </button>
    </div>
    <div v-if="link.open" class="invite-link-row">
      <input
        ref="linkInput"
        v-model.trim="link.url"
        placeholder="https://"
        @keydown.enter.prevent="applyLink"
      />
      <button type="button" class="ghost" @click="applyLink">确定</button>
      <button type="button" class="ghost" @click="link.open = false">取消</button>
    </div>
    <div
      ref="editor"
      class="invite-body"
      contenteditable="true"
      role="textbox"
      aria-multiline="true"
      :aria-label="ariaLabel"
      :data-placeholder="placeholder"
      @input="onInput"
      @blur="onBlur"
      @paste="onPaste"
    ></div>
  </div>
</template>

<script setup lang="ts">
/**
 * 会议邀请正文富文本编辑器。
 *
 * 与写信页/签名编辑器保持一致：`contenteditable` + `execCommand`，不引第三方
 * 编辑器；粘贴/失焦时用 `sanitizeMailHtml` 净化，发送前 Rust 还会再净化一次。
 */
import { nextTick, onMounted, ref, watch } from 'vue'
import AppIcon from '../AppIcon.vue'
import { escapeHtml, sanitizeMailHtml, textToHtml } from '../../services/mailHtml'

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    ariaLabel?: string
  }>(),
  { placeholder: '填写会议邀请正文（可选）', ariaLabel: '邀请正文' },
)
const emit = defineEmits<{ (event: 'update:modelValue', value: string): void }>()

const editor = ref<HTMLElement | null>(null)
const linkInput = ref<HTMLInputElement | null>(null)
const link = ref({ open: false, url: '' })
let savedRange: Range | null = null

function onInput() {
  emit('update:modelValue', editor.value?.innerHTML ?? '')
}

function onBlur() {
  const el = editor.value
  if (!el) return
  const clean = sanitizeMailHtml(el.innerHTML)
  if (clean === el.innerHTML) return
  el.innerHTML = clean
  onInput()
}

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
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return
  }
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(savedRange)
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

function onPaste(event: ClipboardEvent) {
  const data = event.clipboardData
  if (!data) return
  event.preventDefault()
  const rich = data.getData('text/html')
  const plain = data.getData('text/plain')
  restoreRange()
  if (rich) document.execCommand('insertHTML', false, sanitizeMailHtml(rich))
  else if (plain) document.execCommand('insertHTML', false, textToHtml(plain))
  onInput()
}

watch(
  () => props.modelValue,
  (value) => {
    const el = editor.value
    if (!el || value === el.innerHTML) return
    el.innerHTML = sanitizeMailHtml(value)
  },
)

onMounted(() => {
  if (editor.value) editor.value.innerHTML = sanitizeMailHtml(props.modelValue)
})
</script>

<style scoped>
.invite-editor {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  overflow: hidden;
}
.invite-editor:focus-within {
  border-color: var(--primary);
}
.invite-toolbar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-bottom: 1px solid var(--divider);
  background: var(--bg-subtle);
  flex-wrap: wrap;
}
.invite-toolbar button {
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
.invite-toolbar button:hover {
  background: var(--hover);
}
.invite-toolbar .divider {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: var(--divider);
}
.invite-link-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--divider);
}
.invite-link-row input {
  flex: 1;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
}
.invite-link-row button {
  min-height: 24px;
  padding: 0 8px;
  font-size: 11px;
}
.invite-body {
  min-height: 92px;
  max-height: 220px;
  overflow-y: auto;
  padding: 8px 10px;
  outline: none;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text);
  word-break: break-word;
}
.invite-body:empty::before {
  content: attr(data-placeholder);
  color: var(--text-muted);
  pointer-events: none;
}
.invite-body :deep(p) {
  margin: 0 0 6px;
}
.invite-body :deep(ul),
.invite-body :deep(ol) {
  margin: 0 0 6px;
  padding-left: 20px;
}
.invite-body :deep(a) {
  color: var(--primary);
  text-decoration: underline;
}
</style>
