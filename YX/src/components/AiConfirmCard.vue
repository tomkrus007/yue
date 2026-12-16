<template>
  <section :class="['confirm-card', { high: action.preview.risk === 'high' }]">
    <div class="confirm-heading">
      <strong>{{ action.preview.title }}</strong>
      <span v-if="action.preview.risk === 'high'" class="risk-label">高风险</span>
    </div>
    <p class="confirm-note">
      {{ action.preview.risk === 'high'
        ? '这是高风险操作，请仔细核对目标与内容，确认后才会执行。'
        : '请核对以下内容，确认后才会执行。' }}
    </p>

    <dl class="preview-fields">
      <template v-for="(field, index) in action.preview.fields" :key="`${field.label}-${index}`">
        <dt>{{ field.label }}</dt>
        <dd>{{ field.value }}</dd>
      </template>
    </dl>

    <div v-if="action.status === 'pending'" class="confirm-actions">
      <button type="button" class="secondary" @click="emit('cancel')">取消</button>
      <button type="button" :class="{ danger: action.preview.risk === 'high' }" @click="emit('confirm')">
        确认执行
      </button>
    </div>
    <p v-else-if="action.status === 'executing'" class="action-state executing">正在执行，请勿重复操作…</p>
    <div v-else class="action-result">
      <p :class="['action-state', action.status]">{{ statusText }}</p>
      <p v-if="action.result" class="result-text">{{ action.result }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { PendingAction } from '../services/ai/types'

const props = defineProps<{ action: PendingAction }>()
const emit = defineEmits<{ confirm: []; cancel: [] }>()

const statusText = computed(() => {
  switch (props.action.status) {
    case 'done': return '执行完成'
    case 'failed': return '执行失败'
    case 'cancelled': return '已取消'
    case 'executing': return '正在执行'
    default: return '等待确认'
  }
})
</script>

<style scoped>
.confirm-card {
  margin-top: 9px;
  padding: 10px;
  border: 1px solid var(--primary);
  border-radius: 8px;
  background: var(--primary-soft);
}
.confirm-card.high { border-color: var(--danger); background: var(--danger-soft); }
.confirm-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.confirm-heading strong { font-size: 13px; }
.risk-label {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--danger);
  color: #fff;
  font-size: 10px;
}
.confirm-note { margin-top: 5px; color: var(--text-muted); font-size: 11px; line-height: 1.5; }
.preview-fields { margin-top: 9px; font-size: 12px; }
.preview-fields dt { margin-top: 6px; color: var(--text-muted); font-size: 11px; }
.preview-fields dd { margin-top: 2px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 11px; }
.confirm-actions button { padding: 5px 12px; font-size: 12px; }
.action-result { margin-top: 9px; }
.action-state { font-size: 12px; font-weight: 600; }
.action-state.executing { color: var(--info-text); }
.action-state.done { color: var(--success); }
.action-state.failed { color: var(--danger); }
.action-state.cancelled { color: var(--text-muted); }
.result-text {
  margin-top: 5px;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
