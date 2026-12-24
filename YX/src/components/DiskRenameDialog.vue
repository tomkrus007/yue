<template>
  <div v-if="open" class="rename-mask" @click.self="close">
    <section class="rename-dialog" role="dialog" aria-modal="true" aria-label="重命名">
      <header>
        <h3>重命名</h3>
        <button
          class="secondary small"
          :disabled="submitting"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <div v-if="item" class="rename-target">
        <div class="target-name">
          {{ item.type === 'D' ? '文件夹' : '文件' }}：{{ item.name }}
        </div>
        <div class="hint">
          名称不能为空，且不能包含 \ / : * ? " &lt; &gt; | 等字符。
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="disk-rename-input">新名称</label>
        <input
          id="disk-rename-input"
          ref="inputRef"
          v-model="name"
          :disabled="submitting"
          maxlength="255"
          autocomplete="off"
          spellcheck="false"
          @keydown.enter.prevent="submit"
          @keydown.esc.prevent="close"
        />
        <p v-if="validationError" class="field-error">{{ validationError }}</p>
      </div>

      <p v-if="error" class="rename-error" role="alert">{{ error }}</p>

      <footer>
        <button class="secondary small" :disabled="submitting" @click="close">
          取消
        </button>
        <button class="small" :disabled="!canSubmit" @click="submit">
          {{ submitting ? '保存中…' : '保存' }}
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useDiskStore, type DiskFileRef } from '../stores/disk'

const props = defineProps<{
  open: boolean
  /** 待重命名条目（文件或目录） */
  item: DiskFileRef | null
  /** 名称初值；缺省使用 item.name */
  initialName?: string
  /** 自定义提交逻辑（群聊抽屉等非当前云盘列表场景）；缺省走 disk store */
  renameHandler?: (item: DiskFileRef, name: string) => Promise<void>
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 重命名成功，列表需要刷新 */
  (e: 'renamed', name: string): void
}>()

const disk = useDiskStore()

const inputRef = ref<HTMLInputElement | null>(null)
const name = ref('')
const error = ref('')
const submitting = ref(false)

const trimmedName = computed(() => name.value.trim())
const originalName = computed(() => props.initialName ?? props.item?.name ?? '')

const validationError = computed(() => {
  if (!props.open) return ''
  const value = trimmedName.value
  if (!value) return '名称不能为空'
  if (value.length > 255) return '名称不能超过 255 个字符'
  if (/[\\/:*?"<>|]/.test(value)) {
    return '名称不能包含 \\ / : * ? " < > | 等字符'
  }
  if (value === '.' || value === '..') return '名称不合法'
  return ''
})

const canSubmit = computed(
  () => !submitting.value && !!props.item && !validationError.value,
)

function focusInput() {
  void nextTick(() => {
    const el = inputRef.value
    if (!el) return
    el.focus()
    const value = el.value
    const dot = props.item?.type === 'F' ? value.lastIndexOf('.') : -1
    if (dot > 0) el.setSelectionRange(0, dot)
    else el.select()
  })
}

watch(
  () => [props.open, props.item?.id, props.item?.name, props.initialName] as const,
  ([open]) => {
    error.value = ''
    if (!open) {
      submitting.value = false
      return
    }
    submitting.value = false
    name.value = props.initialName ?? props.item?.name ?? ''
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
  const item = props.item
  if (!item) {
    error.value = '缺少待重命名的条目'
    return
  }
  if (validationError.value) {
    error.value = validationError.value
    return
  }
  const nextName = trimmedName.value
  if (nextName === originalName.value) {
    emit('update:open', false)
    return
  }
  submitting.value = true
  try {
    if (props.renameHandler) await props.renameHandler(item, nextName)
    else await disk.rename(item, nextName)
    emit('renamed', nextName)
    emit('update:open', false)
  } catch (e: any) {
    error.value = e?.message || String(e)
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.rename-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.rename-dialog {
  width: min(440px, 100%); max-height: min(86vh, 760px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 16px;
  font-size: 13px;
}
.rename-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.rename-dialog h3 { font-size: 16px; font-weight: 600; }

.rename-target {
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
.rename-dialog input {
  font-size: 13px;
}
.field-error {
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
}

.rename-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.rename-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.rename-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
