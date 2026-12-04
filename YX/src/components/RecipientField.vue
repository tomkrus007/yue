<template>
  <div class="recipient-field" :class="{ disabled }">
    <span v-for="(token, index) in tokens" :key="token + index" class="token" :title="nameOf(token)">
      <span class="token-label">{{ labelOf(token) }}</span>
      <button
        v-if="!disabled"
        type="button"
        class="token-remove"
        title="移除"
        @click="removeAt(index)" aria-label="移除"><AppIcon name="close" /></button>
    </span>
    <input
      ref="inputEl"
      :value="draft"
      :placeholder="tokens.length ? '' : placeholder"
      :disabled="disabled"
      autocomplete="off"
      spellcheck="false"
      @input="onInput"
      @compositionstart="onCompositionStart"
      @compositionend="onCompositionEnd"
      @keydown="onKeydown"
      @blur="onBlur"
      @paste="onPaste"
    />
    <ul v-if="open && suggestions.length" class="suggest" @mousedown.prevent>
      <li
        v-for="(item, index) in suggestions"
        :key="item.email + index"
        :class="{ active: index === activeIndex }"
        @mouseenter="activeIndex = index"
        @click="pick(item)"
      >
        <span class="suggest-name">{{ item.name }}</span>
        <span v-if="item.deptName" class="suggest-dept">{{ item.deptName }}</span>
        <span class="suggest-mail">{{ item.email }}</span>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
/**
 * 收件人输入框（写信 / 抄送 / 日程参会人）。
 *
 * 模型值与旧输入框完全一致：逗号分隔的**纯邮箱**串（`splitAddresses` 只按分隔符切，
 * 带显示名的 `Name <a@b>` 会被切碎），所以草稿、回复、发送链路都不用改。
 *
 * 联想先查本地通讯录（`contacts.db`，离线也能用、覆盖全公司），本地没命中才回源
 * `oab:autoMatch`；两者都不可用时退化成普通输入框，不阻塞写信。
 */
import { computed, nextTick, ref } from 'vue'
import { oabAutoMatch, oabSearchLocal, type OabMember, type OabMemberHit } from '../services/oab'

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    disabled?: boolean
    /** 联想条数上限 */
    limit?: number
  }>(),
  { placeholder: '多个地址用逗号分隔', disabled: false, limit: 8 },
)

const emit = defineEmits<{ (event: 'update:modelValue', value: string): void }>()

/** 分隔符：与 `MailView.splitAddresses` 一致。 */
const SEPARATOR = /[,;，；\s]+/
/** 只有逗号/分号会立刻落成标签；空格留给「张三 <a@b>」这种带名字的输入。 */
const COMMIT = /[,;，；]/

const draft = ref('')
const inputEl = ref<HTMLInputElement | null>(null)
const suggestions = ref<OabMemberHit[]>([])
const activeIndex = ref(-1)
/** 输入框是否展开联想（打字后为 true，选中/失焦后收起）。 */
const open = ref(false)
/** 通讯录会话不可用：latched 之后不再回源（本地库照样能查）。 */
const offline = ref(false)
/** 已选过的成员名，用于列表里显示「张三 <a@b>」中的名字。 */
const names = ref<Record<string, string>>({})

const tokens = computed(() => {
  return props.modelValue
    .split(SEPARATOR)
    .map((item) => item.trim())
    .filter(Boolean)
})

let timer: ReturnType<typeof setTimeout> | null = null
/** 中文/日文输入法正在合成：拼音阶段不触发联想，等 `compositionend` 再查一次。 */
let composing = false

function emitTokens(list: string[]) {
  emit('update:modelValue', list.join(', '))
}

function labelOf(email: string): string {
  return names.value[email.toLowerCase()] || email
}

function nameOf(email: string): string {
  const name = names.value[email.toLowerCase()]
  return name ? `${name} <${email}>` : email
}

function addToken(value: string) {
  const text = value.trim().replace(/^[<,;，；]+|[>,;，；]+$/g, '')
  if (!text) return
  const next = [...tokens.value]
  if (!next.some((item) => item.toLowerCase() === text.toLowerCase())) next.push(text)
  emitTokens(next)
}

function removeAt(index: number) {
  const next = [...tokens.value]
  next.splice(index, 1)
  emitTokens(next)
  nextTick(() => inputEl.value?.focus())
}

function commitDraft() {
  const text = draft.value.trim()
  draft.value = ''
  open.value = false
  suggestions.value = []
  activeIndex.value = -1
  if (!text) return
  addToken(text)
}

function onPaste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text') ?? ''
  if (!text) return
  // 粘贴一串地址：直接切好塞进去，避免整串变成单个 token
  const parts = text.split(SEPARATOR).map((item) => item.trim()).filter(Boolean)
  if (parts.length <= 1) return
  event.preventDefault()
  for (const part of parts) addToken(part)
}

function onInput(event: Event) {
  // 输入法合成阶段（如拼音 zhang）的 input 事件只更新输入框，不查联想；
  // Safari 在 `compositionend` 之前也可能补发 input，这里同样跳过。
  if (composing || (event as InputEvent).isComposing) return
  handleValue((event.target as HTMLInputElement).value)
}

function onCompositionStart() {
  composing = true
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}

function onCompositionEnd(event: CompositionEvent) {
  composing = false
  // 提交汉字后浏览器可能不再补发 input（WebKit），这里主动按最终文本查一次。
  handleValue((event.target as HTMLInputElement).value)
}

function handleValue(value: string) {
  const parts = value.split(COMMIT)
  if (parts.length > 1) {
    // 敲/粘了分隔符：前面的部分直接落成标签（含「多个地址一起粘」的情况）
    draft.value = ''
    for (const part of parts) addToken(part)
    if (timer) clearTimeout(timer)
    open.value = false
    suggestions.value = []
    return
  }
  draft.value = value
  const text = value.trim()
  if (timer) clearTimeout(timer)
  if (!text) {
    open.value = false
    suggestions.value = []
    return
  }
  // 本地库始终要查：`offline` 只表示通讯录会话不可用，不代表本地库不能搜。
  timer = setTimeout(() => void query(text), 220)
}

async function query(keyword: string) {
  if (composing) return
  // 本地库先来：不联网、覆盖全公司，登录与否都能用
  const local = await oabSearchLocal(keyword, { limit: props.limit }).catch(() => null)
  if (composing || draft.value.trim() !== keyword) return
  if (local && local.length) {
    applySuggestions(local)
    return
  }
  if (offline.value) {
    applySuggestions([])
    return
  }
  try {
    const found = await oabAutoMatch(keyword, { limit: props.limit })
    if (composing || draft.value.trim() !== keyword) return
    applySuggestions(found.map((item) => ({ ...item, deptDn: '', deptName: '' })))
  } catch {
    // 没登录通讯录 / 网络不通：静默退化成普通输入框
    offline.value = true
    applySuggestions([])
  }
}

function applySuggestions(found: OabMemberHit[]) {
  suggestions.value = found.filter(
    (item) => !tokens.value.some((token) => token.toLowerCase() === item.email.toLowerCase()),
  )
  for (const item of suggestions.value) {
    if (item.name) names.value = { ...names.value, [item.email.toLowerCase()]: item.name }
  }
  activeIndex.value = suggestions.value.length ? 0 : -1
  open.value = suggestions.value.length > 0
}

function pick(item: OabMember | OabMemberHit) {
  addToken(item.email)
  if (item.name) names.value = { ...names.value, [item.email.toLowerCase()]: item.name }
  draft.value = ''
  suggestions.value = []
  activeIndex.value = -1
  open.value = false
  nextTick(() => inputEl.value?.focus())
}

function onKeydown(event: KeyboardEvent) {
  const count = suggestions.value.length
  if (event.key === 'ArrowDown' && count) {
    event.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % count
    return
  }
  if (event.key === 'ArrowUp' && count) {
    event.preventDefault()
    activeIndex.value = (activeIndex.value - 1 + count) % count
    return
  }
  if (event.key === 'Escape') {
    open.value = false
    suggestions.value = []
    activeIndex.value = -1
    return
  }
  if (event.key === 'Enter' || event.key === 'Tab') {
    if (open.value && activeIndex.value >= 0 && suggestions.value[activeIndex.value]) {
      // 有高亮联想时 Enter/Tab 只选中，不提交整个表单
      event.preventDefault()
      pick(suggestions.value[activeIndex.value])
      return
    }
    if (event.key === 'Enter' || draft.value.trim()) {
      event.preventDefault()
      commitDraft()
    }
    return
  }
  if (event.key === 'Backspace' && !draft.value && tokens.value.length) {
    event.preventDefault()
    removeAt(tokens.value.length - 1)
  }
}

function onBlur() {
  // 让联想项的 click 先执行
  setTimeout(() => {
    open.value = false
    commitDraft()
  }, 120)
}
</script>

<style scoped>
.recipient-field {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
}
.recipient-field:focus-within { border-color: var(--primary); }
.recipient-field.disabled { opacity: 0.6; }
.recipient-field input {
  flex: 1;
  min-width: 140px;
  border: none;
  outline: none;
  background: transparent;
  font-size: 13px;
  padding: 2px 0;
}
.token {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  background: var(--chip-bg);
  color: var(--chip-text);
  border-radius: 4px;
  padding: 2px 6px;
  font-size: 12px;
}
.token-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.token-remove {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 11px;
  padding: 0 1px;
  opacity: 0.7;
}
/* 全局 button:hover 会把背景刷成主色，这里要显式压住 */
.token-remove:hover { opacity: 1; background: transparent; }
.suggest {
  position: absolute;
  z-index: 30;
  left: 0;
  right: 0;
  top: calc(100% + 2px);
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  max-height: 240px;
  overflow-y: auto;
}
.suggest li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 13px;
}
.suggest li.active { background: var(--bg-subtle); }
.suggest-name { flex-shrink: 0; font-weight: 500; }
.suggest-dept {
  color: var(--text-muted);
  font-size: 11px;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.suggest-mail { color: var(--text-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; }
</style>
