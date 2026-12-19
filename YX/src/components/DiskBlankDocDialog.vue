<template>
  <div v-if="open" class="blank-mask" @click.self="close">
    <section
      class="blank-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="新建协作文档"
    >
      <header>
        <h3>新建协作文档</h3>
        <button
          type="button"
          class="secondary small"
          :disabled="submitting"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <div class="blank-target">
        <div class="target-name">
          位置：{{ dirName || dirId || '-' }}
        </div>
        <div class="hint">
          创建后可在当前目录中点击「在线编辑」打开协作文档；名称不能为空，且不能包含
          \ / : * ? " &lt; &gt; | 等字符。
        </div>
      </div>

      <div class="field">
        <div class="field-label">类型</div>
        <div class="kind-list" role="radiogroup" aria-label="协作文档类型">
          <button
            v-for="option in BLANK_DOC_KINDS"
            :key="option.kind"
            type="button"
            class="kind-option"
            :class="{ active: kind === option.kind }"
            role="radio"
            :aria-checked="kind === option.kind"
            :disabled="submitting"
            @click="selectKind(option.kind)"
          >
            <span class="kind-label">{{ option.label }}</span>
            <span class="kind-ext">.{{ option.extension }}</span>
          </button>
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="disk-blank-name">名称</label>
        <div class="name-row">
          <input
            id="disk-blank-name"
            ref="inputRef"
            v-model="name"
            :disabled="submitting"
            maxlength="250"
            autocomplete="off"
            spellcheck="false"
            :placeholder="currentDefaultName"
            @keydown.enter.prevent="submit"
            @keydown.esc.prevent="close"
          />
          <span v-if="!hasMatchingExtension" class="name-ext">
            .{{ kind }}
          </span>
        </div>
        <p v-if="validationError" class="field-error">{{ validationError }}</p>
        <p v-else-if="finalName" class="name-preview">
          将创建：{{ finalName }}
        </p>
      </div>

      <p v-if="error" class="blank-error" role="alert">{{ error }}</p>

      <footer>
        <button
          type="button"
          class="secondary small"
          :disabled="submitting"
          @click="close"
        >
          取消
        </button>
        <button
          type="button"
          class="small"
          :disabled="!canSubmit"
          @click="submit"
        >
          {{ submitting ? '创建中…' : '创建' }}
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import {
  BLANK_DOC_KINDS,
  blankFileName,
  createBlankFile,
  type BlankDocKind,
  type BlankFileResult,
} from '../services/disk-misc'

const props = defineProps<{
  open: boolean
  /** 目标目录 id（个人盘 = 当前用户 id，团队/部门/公开文档按对应盘 id） */
  dirId: string
  /** 可选：目标目录名称，仅用于展示 */
  dirName?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'created', payload: {
    kind: BlankDocKind
    name: string
    file: BlankFileResult
  }): void
}>()

const inputRef = ref<HTMLInputElement | null>(null)
const kind = ref<BlankDocKind>('doc')
const name = ref('')
const error = ref('')
const submitting = ref(false)

const currentOption = computed(
  () =>
    BLANK_DOC_KINDS.find((option) => option.kind === kind.value) ||
    BLANK_DOC_KINDS[0]!,
)
const currentDefaultName = computed(() => currentOption.value.defaultBaseName)

const hasMatchingExtension = computed(() => {
  const lower = name.value.trim().toLowerCase()
  return lower.endsWith('.' + kind.value) || lower.endsWith('.' + kind.value + 'x')
})

const validationError = computed(() => {
  if (!props.open) return ''
  if (!String(props.dirId || '').trim()) return '缺少目标目录'
  try {
    blankFileName(kind.value, name.value)
    return ''
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e)
  }
})

const finalName = computed(() => {
  try {
    return blankFileName(kind.value, name.value)
  } catch {
    return ''
  }
})

const canSubmit = computed(
  () => !submitting.value && !validationError.value && !!finalName.value,
)

function selectKind(next: BlankDocKind) {
  if (submitting.value || next === kind.value) return
  const previousDefault = currentDefaultName.value
  const current = name.value.trim()
  kind.value = next
  if (!current || current === previousDefault) {
    name.value = currentDefaultName.value
  }
}

function focusInput() {
  void nextTick(() => {
    const el = inputRef.value
    if (!el) return
    el.focus()
    el.select()
  })
}

watch(
  () => props.open,
  (open) => {
    error.value = ''
    submitting.value = false
    if (!open) return
    kind.value = 'doc'
    name.value = BLANK_DOC_KINDS[0]!.defaultBaseName
    focusInput()
  },
  { immediate: true },
)

function close() {
  if (submitting.value) return
  emit('update:open', false)
}

async function submit() {
  if (submitting.value) return
  error.value = ''
  if (validationError.value) {
    error.value = validationError.value
    return
  }
  const targetDir = String(props.dirId || '').trim()
  const fileName = finalName.value
  if (!targetDir) {
    error.value = '缺少目标目录'
    return
  }
  if (!fileName) {
    error.value = '名称不能为空'
    return
  }
  submitting.value = true
  try {
    const file = await createBlankFile(targetDir, fileName)
    emit('created', { kind: kind.value, name: fileName, file })
    emit('update:open', false)
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.blank-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.blank-dialog {
  width: min(460px, 100%); max-height: min(86vh, 760px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 16px;
  font-size: 13px;
}
.blank-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.blank-dialog h3 { font-size: 16px; font-weight: 600; }

.blank-target {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.target-name { word-break: break-all; line-height: 1.5; font-weight: 500; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }

.field { display: flex; flex-direction: column; gap: 8px; }
.field-label { font-size: 13px; font-weight: 600; }

.kind-list {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px;
}
.kind-option {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
  padding: 8px 10px;
  background: var(--surface-2); color: var(--text);
  border: 1px solid var(--border); border-radius: 8px;
  text-align: left; cursor: pointer; transition: border-color 0.15s, background 0.15s;
}
.kind-option:hover:not(:disabled) { background: var(--hover); }
.kind-option.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
}
.kind-option:disabled { opacity: 0.6; cursor: not-allowed; }
.kind-label { font-size: 13px; font-weight: 500; }
.kind-ext { font-size: 11px; color: var(--text-muted); }
.kind-option.active .kind-ext { color: var(--primary-soft-text); }

.name-row {
  display: flex; align-items: center; gap: 8px;
}
.name-row input { flex: 1; min-width: 0; font-size: 13px; }
.name-ext {
  flex: none; padding: 4px 8px; border-radius: 6px;
  background: var(--bg-subtle); border: 1px solid var(--divider);
  color: var(--text-muted); font-size: 12px; line-height: 1.4;
}
.name-preview {
  color: var(--text-muted); font-size: 12px; line-height: 1.5;
  word-break: break-all;
}
.field-error {
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
}

.blank-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.blank-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.blank-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
