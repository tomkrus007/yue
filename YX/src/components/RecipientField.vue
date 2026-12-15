<template>
  <div
    ref="fieldEl"
    class="recipient-field"
    :class="{ disabled, 'drop-target': dropActive, movable: draggable }"
    :data-drag-group="draggable ? dragGroup : undefined"
    @recipient-move="onReceiveMove"
    @click.capture="onRootClickCapture"
  >
    <span v-for="(token, index) in tokens" :key="token + index" class="token-wrap">
      <span v-if="dropIndex === index" class="drop-marker" aria-hidden="true"></span>
      <span
        class="token"
        :class="{ dragging: drag.index === index && drag.fieldId === fieldId, movable: !disabled }"
        :title="nameOf(token)"
        @pointerdown="onTokenPointerDown($event, index)"
      >
        <span class="token-label">{{ labelOf(token) }}</span>
        <button
          v-if="!disabled"
          type="button"
          class="token-remove"
          title="移除"
          @pointerdown.stop
          @click.stop="removeAt(index)" aria-label="移除"><AppIcon name="close" /></button>
      </span>
    </span>
    <span v-if="dropIndex === tokens.length" class="drop-marker" aria-hidden="true"></span>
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
      @focus="onFocus"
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
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { oabAutoMatch, oabSearchLocal, type OabMember, type OabMemberHit } from '../services/oab'
import { nextFieldId } from './recipientDrag'

/** 跨栏拖动时通过自定义事件传过来的载荷。 */
interface MoveDetail {
  email: string
  index: number
  name: string
}

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    disabled?: boolean
    /** 联想条数上限 */
    limit?: number
    /** 是否允许拖动标签调整顺序 / 跨栏搬移（目前只有写信页打开）。 */
    draggable?: boolean
    /** 同一次拖拽允许互通的容器名；名字不同则拒绝接收，避免把日程参会人拖到邮件里。 */
    dragGroup?: string
  }>(),
  { placeholder: '多个地址用逗号分隔', disabled: false, limit: 8, draggable: false, dragGroup: 'default' },
)

const emit = defineEmits<{ (event: 'update:modelValue', value: string): void }>()

/** 分隔符：与 `MailView.splitAddresses` 一致。 */
const SEPARATOR = /[,;，；\s]+/
/** 只有逗号/分号会立刻落成标签；空格留给「张三 <a@b>」这种带名字的输入。 */
const COMMIT = /[,;，；]/

const draft = ref('')
const inputEl = ref<HTMLInputElement | null>(null)
const fieldEl = ref<HTMLElement | null>(null)
const suggestions = ref<OabMemberHit[]>([])
const activeIndex = ref(-1)
/** 输入框是否展开联想（打字后为 true，选中/失焦后收起）。 */
const open = ref(false)
/** 通讯录会话不可用：latched 之后不再回源（本地库照样能查）。 */
const offline = ref(false)
/** 已选过的成员名，用于列表里显示「张三 <a@b>」中的名字。 */
const names = ref<Record<string, string>>({})

/** 本字段实例 id：同一次拖拽里区分「自己拖自己」与「跨字段搬运」。 */
const fieldId = nextFieldId()
/** 拖拽悬停时插入标记落在哪个下标（0..tokens.length，-1 表示不显示）。 */
const dropIndex = ref(-1)
/** 是否正处于拖放状态且指针在本字段范围内。 */
const dropActive = ref(false)

/**
 * 当前拖拽会话。指针在哪个字段按下就由哪个字段接管整段手势，
 * 中途跨到另一个字段只是「目标」变化，收尾统一由发起方处理。
 */
interface DragState {
  /** 发起拖拽的字段。 */
  fieldId: number
  /** 被拖标签在源字段里的下标。 */
  index: number
  /** 被拖的邮箱。 */
  email: string
  /** 指针按下时的坐标，用于区分「点击」与「拖动」。 */
  startX: number
  startY: number
  /** 已经越过拖动阈值，进入真正的拖拽。 */
  active: boolean
}
const drag = ref<DragState>({ fieldId: 0, index: -1, email: '', startX: 0, startY: 0, active: false })

/** 判定为「开始拖动」的位移阈值（px），避免误吞普通点击。 */
const DRAG_THRESHOLD = 4

/** 指针捕获：记下 id 与元素，收尾时释放。 */
let capturedPointerId = -1
let captureEl: HTMLElement | null = null

/**
 * 拖拽结束后的同一次手势还会补发一个 `click`。如果这个 click 落在
 * `<label>` 包裹层或移除按钮上，会误触发标签移除；这里在捕获阶段直接吞掉。
 */
let suppressClick = false
let suppressClickTimer: ReturnType<typeof setTimeout> | null = null

function onRootClickCapture(event: MouseEvent) {
  if (!suppressClick) return
  suppressClick = false
  if (suppressClickTimer) {
    clearTimeout(suppressClickTimer)
    suppressClickTimer = null
  }
  event.preventDefault()
  event.stopPropagation()
}

const tokens = computed(() => {
  return props.modelValue
    .split(SEPARATOR)
    .map((item) => item.trim())
    .filter(Boolean)
})

/** 找出指针所在、且允许接收本次拖拽的字段容器（同组、可拖、未禁用）。 */
function hitField(x: number, y: number): HTMLElement | null {
  // 限定在本字段所在表单范围内找，避免多开写信窗口时误命中另一个窗口的字段
  const scope = fieldEl.value?.closest('form') ?? document
  const nodes = Array.from(scope.querySelectorAll<HTMLElement>('.recipient-field[data-drag-group]'))
  for (const node of nodes) {
    if (node.dataset.dragGroup !== props.dragGroup) continue
    const rect = node.getBoundingClientRect()
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return node
  }
  return null
}

/** 根据指针在目标字段内的横向位置，算出插入标记应落在哪个下标。 */
function hitIndex(host: HTMLElement, x: number): number {
  // 只量真实标签：`.token-wrap` 里可能已经插了落点标记，量它会把自己算偏
  const chips = Array.from(host.querySelectorAll<HTMLElement>('.token'))
  for (let i = 0; i < chips.length; i += 1) {
    const rect = chips[i].getBoundingClientRect()
    // 越过标签横向中线即插到它后面
    if (x < rect.left + rect.width / 2) return i
  }
  return chips.length
}

function onTokenPointerDown(event: PointerEvent, index: number) {
  // 只有左键、未禁用、且开启了拖动才接管；输入法合成中不拖
  if (!props.draggable || props.disabled || event.button !== 0 || composing) return
  const email = tokens.value[index]
  if (!email) return
  // 外层是 <label>，不阻止默认行为时浏览器会把这次按下当成点击转发给输入框，
  // 并可能开启文本选择，干扰后续 pointermove。
  event.preventDefault()
  drag.value = {
    fieldId,
    index,
    email,
    startX: event.clientX,
    startY: event.clientY,
    active: false,
  }
  const el = fieldEl.value
  // 捕获指针：即使手指/鼠标移出标签甚至移出窗口，事件仍回到这里。
  // 用整栏容器而不是标签本身：标签在排序/搬运过程中可能被重排移除。
  try {
    el?.setPointerCapture(event.pointerId)
    capturedPointerId = event.pointerId
    captureEl = el
  } catch {
    // 某些环境不支持捕获，退回 window 监听即可
  }
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerCancel)
}

function onPointerMove(event: PointerEvent) {
  const state = drag.value
  if (!state.email || state.fieldId !== fieldId) return

  if (!state.active) {
    // 还没越过阈值：仍可能是普通点击，什么都不做
    if (Math.abs(event.clientX - state.startX) < DRAG_THRESHOLD &&
        Math.abs(event.clientY - state.startY) < DRAG_THRESHOLD) return
    state.active = true
    // 拖动开始时收起联想并在全局加抓取光标
    open.value = false
    suggestions.value = []
    activeIndex.value = -1
    document.body.classList.add('recipient-dragging')
  }

  event.preventDefault()
  // 目标字段可能是自己，也可能是另一栏（收件人 ↔ 抄送）
  const host = hitField(event.clientX, event.clientY)
  if (!host) {
    dropActive.value = false
    dropIndex.value = -1
    clearForeignMarker()
    return
  }
  const isSelf = host === fieldEl.value
  dropActive.value = isSelf
  if (isSelf) {
    dropIndex.value = hitIndex(host, event.clientX)
    clearForeignMarker()
    return
  }
  // 跨栏：目标组件不参与本次手势，直接在它的 DOM 里画落点，不依赖它的内部状态
  dropIndex.value = -1
  showForeignMarker(host, hitIndex(host, event.clientX))
}

/** 跨栏拖动时插入到目标字段里的临时落点标记。 */
let foreignMarker: HTMLElement | null = null

function showForeignMarker(host: HTMLElement, index: number) {
  host.classList.add('drop-target')
  if (!foreignMarker) {
    // 动态创建的元素拿不到 scoped 样式的 scope id，这里直接写内联样式
    foreignMarker = document.createElement('span')
    foreignMarker.className = 'drop-marker'
    foreignMarker.setAttribute('aria-hidden', 'true')
    foreignMarker.style.cssText =
      'display:inline-block;width:2px;align-self:stretch;min-height:20px;border-radius:1px;background:var(--primary);'
  }
  const chips = Array.from(host.querySelectorAll<HTMLElement>('.token'))
  const anchor = chips[index] ?? null
  if (anchor?.parentElement) {
    anchor.parentElement.insertBefore(foreignMarker, anchor)
  } else {
    // 落在末尾：插到输入框之前
    const input = host.querySelector('input')
    host.insertBefore(foreignMarker, input)
  }
}

function clearForeignMarker() {
  if (!foreignMarker) return
  const host = foreignMarker.closest<HTMLElement>('.recipient-field')
  host?.classList.remove('drop-target')
  foreignMarker.remove()
  foreignMarker = null
}

function onPointerUp(event: PointerEvent) {
  const state = drag.value
  // 先取快照，再清理全局状态（cleanupPointer 会把 drag 重置掉）
  const snapshot = state.fieldId === fieldId && state.active
    ? { index: state.index, email: state.email }
    : null
  cleanupPointer()
  if (!snapshot) return
  // 拖动后的兼容 click 必须吞掉：否则会落到移除按钮/外层 label 上误删联系人
  suppressClick = true
  if (suppressClickTimer) clearTimeout(suppressClickTimer)
  suppressClickTimer = setTimeout(() => {
    suppressClick = false
    suppressClickTimer = null
  }, 0)

  const host = hitField(event.clientX, event.clientY)
  if (!host) return
  const index = hitIndex(host, event.clientX)

  if (host === fieldEl.value) {
    reorder(snapshot.index, index)
    return
  }
  // 跨栏：把邮箱交给目标字段挂的处理器
  host.dispatchEvent(
    new CustomEvent<MoveDetail>('recipient-move', {
      detail: {
        email: snapshot.email,
        index,
        name: names.value[snapshot.email.toLowerCase()] ?? '',
      },
    }),
  )
  // 源字段删掉搬走的那个
  const next = [...tokens.value]
  next.splice(snapshot.index, 1)
  emitTokens(next)
}

function onPointerCancel() {
  cleanupPointer()
}

/** 收尾：摘监听、清视觉状态。 */
function cleanupPointer() {
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerCancel)
  // 释放指针捕获（元素可能已被重排移走，忽略失败）
  try {
    if (captureEl && capturedPointerId >= 0 && captureEl.hasPointerCapture(capturedPointerId)) {
      captureEl.releasePointerCapture(capturedPointerId)
    }
  } catch {
    // 忽略：捕获可能已随元素移除自动释放
  }
  capturedPointerId = -1
  captureEl = null
  document.body.classList.remove('recipient-dragging')
  clearForeignMarker()
  dropActive.value = false
  dropIndex.value = -1
  if (drag.value.active || drag.value.email) {
    drag.value = { fieldId: 0, index: -1, email: '', startX: 0, startY: 0, active: false }
  }
}

/** 同一栏内按目标下标重排。 */
function reorder(from: number, to: number) {
  if (from === to || from + 1 === to) return
  const list = [...tokens.value]
  const [moved] = list.splice(from, 1)
  list.splice(from < to ? to - 1 : to, 0, moved)
  emitTokens(list)
}

/** 接收从另一栏拖来的邮箱。 */
function onReceiveMove(event: Event) {
  const detail = (event as CustomEvent<MoveDetail>).detail
  if (!detail?.email) return
  const list = [...tokens.value]
  // 已存在就不重复加，只把它挪到目标位置
  const existing = list.findIndex((item) => item.toLowerCase() === detail.email.toLowerCase())
  if (existing >= 0) list.splice(existing, 1)
  const at = Math.max(0, Math.min(detail.index, list.length))
  list.splice(at, 0, detail.email)
  if (detail.name) {
    names.value = { ...names.value, [detail.email.toLowerCase()]: detail.name }
  }
  emitTokens(list)
}

let timer: ReturnType<typeof setTimeout> | null = null
/** 中文/日文输入法正在合成：拼音阶段不触发联想，等 `compositionend` 再查一次。 */
let composing = false
/** `compositionend` 之后 WebKit 仍会补发一个 isComposing=false 的 keydown（如 Enter 上屏），
 *  用一个很短的时间窗挡掉，避免把上屏动作当成「提交草稿 / 删标签」。 */
let compositionEndAt = 0

/** 当前按键是否属于输入法合成过程（不应触发任何自定义键行为）。 */
function isComposingKey(event: KeyboardEvent): boolean {
  if (composing || event.isComposing || event.keyCode === 229) return true
  return Date.now() - compositionEndAt < 40
}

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
  compositionEndAt = Date.now()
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
  // 输入法合成阶段（如拼音还没上屏）按键交给输入法处理：此时 `draft` 仍是旧值（通常是空），
  // 退格是在删拼音而不是删标签，误判会把已选收件人/抄送全清掉。
  if (isComposingKey(event)) return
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
  if (
    event.key === 'Backspace' &&
    !draft.value &&
    !(event.target as HTMLInputElement).value &&
    tokens.value.length
  ) {
    event.preventDefault()
    removeAt(tokens.value.length - 1)
  }
}

let blurTimer: ReturnType<typeof setTimeout> | null = null

function onFocus() {
  // 快速重新聚焦：取消上一次失焦排队的提交，避免把刚输入的草稿清掉/误落成标签
  if (blurTimer) {
    clearTimeout(blurTimer)
    blurTimer = null
  }
}

function onBlur() {
  // 失焦意味着合成结束（某些情况下 WebKit 不补发 compositionend，这里兜底复位）
  composing = false
  if (blurTimer) clearTimeout(blurTimer)
  // 让联想项的 click 先执行
  blurTimer = setTimeout(() => {
    blurTimer = null
    open.value = false
    commitDraft()
  }, 120)
}

// 组件卸载时若还处于拖拽中，必须摘掉 window 上的监听
onBeforeUnmount(() => {
  cleanupPointer()
  if (blurTimer) clearTimeout(blurTimer)
  if (suppressClickTimer) clearTimeout(suppressClickTimer)
  if (timer) clearTimeout(timer)
})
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
/* 拖拽经过时的落点提示 */
.recipient-field.drop-target {
  border-color: var(--primary);
  background: var(--bg-subtle);
}
/* 标签外层：不参与 flex 换行计算，仅用来挂插入标记 */
.token-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
}
/* 插入位置指示条 */
.drop-marker {
  display: inline-block;
  width: 2px;
  align-self: stretch;
  min-height: 20px;
  border-radius: 1px;
  background: var(--primary);
}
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
/* 可拖动的标签：抓取手势 */
.token.movable { cursor: grab; touch-action: none; }
.token.movable:hover { filter: brightness(0.97); }
/* 正在被拖出的标签：半透明占位，提示它将移动到别处 */
.token.dragging { opacity: 0.4; cursor: grabbing; }
/* 拖动进行中：全局抓取光标，避免经过其它元素时光标变来变去 */
:global(body.recipient-dragging),
:global(body.recipient-dragging *) {
  cursor: grabbing !important;
  user-select: none !important;
}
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
