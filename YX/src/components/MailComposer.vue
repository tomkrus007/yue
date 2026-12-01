<template>
  <div v-if="open" class="modal-backdrop" @click.self="emit('close')">
    <form class="modal compose" @submit.prevent="emit('submit')">
      <h3>{{ draftId ? '编辑草稿' : '写信' }}</h3>
      <label>
        收件人
        <RecipientField v-model="to" placeholder="多个地址用逗号分隔，可输入姓名联想" />
      </label>
      <label>
        抄送
        <RecipientField v-model="cc" placeholder="可留空" :limit="5" />
      </label>
      <label>
        主题
        <input v-model.trim="subject" placeholder="可留空" />
      </label>
      <label class="grow">
        正文
        <textarea v-model="body" rows="10" placeholder="纯文本正文"></textarea>
      </label>
      <div class="attach-edit">
        <button type="button" class="ghost" @click="emit('pick-attachments')">添加附件</button>
        <ul v-if="attachments.length" class="attach-edit-list">
          <li v-for="(path, index) in attachments" :key="path">
            <span class="attach-name">{{ baseName(path) }}</span>
            <button type="button" class="draft-remove" @click="emit('remove-attachment', index)">✕</button>
          </li>
        </ul>
      </div>
      <p class="hint">
        {{ savedHint || '草稿自动保存在本地；点「存草稿」会同时同步到服务器邮箱' }}
      </p>
      <p v-if="error" class="compose-error">{{ error }}</p>
      <div class="actions">
        <button type="button" class="ghost" @click="emit('close')">取消</button>
        <button type="button" class="ghost" :disabled="busy" @click="emit('save-draft')">存草稿</button>
        <button
          v-if="error && canQueue"
          type="button"
          class="ghost"
          :disabled="busy"
          title="发送失败时先把这封信留在本地，联网后再试"
          @click="emit('queue-outbox')"
        >
          存入待发送
        </button>
        <button type="submit" class="primary" :disabled="busy">
          {{ busy ? '发送中…' : '发送' }}
        </button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
/**
 * 写信弹窗（写信 / 编辑草稿 / 回复 / 转发共用）。
 *
 * 只负责渲染与回传编辑：草稿落盘、发送、附件选择都留在 `MailView`。
 * 拆出来是为了让 W3（离线队列、附件 UI）有独立落点，行为保持原样。
 */
import { computed } from 'vue'
import RecipientField from './RecipientField.vue'

const props = defineProps<{
  open: boolean
  draftId: string
  to: string
  cc: string
  subject: string
  body: string
  attachments: string[]
  savedHint: string
  busy: boolean
  /** 发送失败原因；非空时显示在弹窗内。 */
  error: string
  /** 是否真的尝试过发送（只有发送失败才允许「存入发件箱」，补填收件人这类错误不能存）。 */
  canQueue: boolean
}>()

const emit = defineEmits<{
  (event: 'update:to', value: string): void
  (event: 'update:cc', value: string): void
  (event: 'update:subject', value: string): void
  (event: 'update:body', value: string): void
  (event: 'close'): void
  (event: 'save-draft'): void
  (event: 'submit'): void
  (event: 'pick-attachments'): void
  (event: 'remove-attachment', index: number): void
  (event: 'queue-outbox'): void
}>()

const to = computed({
  get: () => props.to,
  set: (value: string) => emit('update:to', value),
})
const cc = computed({
  get: () => props.cc,
  set: (value: string) => emit('update:cc', value),
})
const subject = computed({
  get: () => props.subject,
  set: (value: string) => emit('update:subject', value),
})
const body = computed({
  get: () => props.body,
  set: (value: string) => emit('update:body', value),
})

function baseName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}
</script>

<style scoped>
/* 弹窗基础样式与 MailView 的「设置账号」弹窗同源；scoped 不跨组件生效，这里保留一份。 */
.modal-backdrop {
  position: fixed; inset: 0; z-index: 80; background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
}
.modal {
  width: 380px; max-height: 86vh; overflow-y: auto; background: var(--surface);
  border-radius: 12px; box-shadow: var(--shadow-2); padding: 18px 20px;
  display: flex; flex-direction: column; gap: 10px;
}
.modal.compose { width: 520px; }
.modal h3 { font-size: 15px; font-weight: 600; }
.modal label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); }
.modal input, .modal textarea {
  border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px;
  font-size: 13px; color: var(--text); background: var(--surface);
}
.modal input:focus, .modal textarea:focus { border-color: var(--primary); outline: none; }
.modal textarea { resize: vertical; font-family: inherit; }
.hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.compose-error {
  margin: 0; padding: 6px 9px; border-radius: 6px; font-size: 12px; line-height: 1.5;
  background: var(--danger-soft); color: var(--danger);
}
.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.grow { flex: 1; }
.attach-edit { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.attach-edit-list { list-style: none; display: flex; flex-direction: column; gap: 4px; width: 100%; }
.attach-edit-list li { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.attach-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.draft-remove {
  width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0;
  font-size: 10px; color: var(--text-muted);
  background: transparent; padding: 0;
}
.draft-remove:hover { background: var(--danger-soft); color: var(--danger); }
.ghost { padding: 4px 10px; font-size: 12px; border: 1px solid var(--border); border-radius: 6px; color: var(--text); background: var(--surface); }
.ghost:hover { background: var(--hover); }
.ghost:disabled { opacity: 0.5; cursor: default; }
.primary { padding: 6px 16px; font-size: 13px; border-radius: 6px; background: var(--primary); color: #fff; }
.primary:hover { background: var(--primary-hover); }
</style>
