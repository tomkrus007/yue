<template>
  <section :class="['tool-card', `status-${tool.status}`]">
    <div class="tool-heading">
      <span class="tool-name">{{ toolName }}</span>
      <span class="tool-status">{{ statusText }}</span>
    </div>
    <p v-if="tool.summary" class="tool-summary">{{ tool.summary }}</p>
    <p v-if="tool.error" class="tool-error">{{ tool.error }}</p>

    <details v-if="hasDetails" class="tool-details">
      <summary>参数与结果摘要</summary>
      <div class="detail-block">
        <span class="detail-label">调用参数</span>
        <pre>{{ formattedArguments }}</pre>
      </div>
      <div v-if="tool.summary" class="detail-block">
        <span class="detail-label">结果摘要</span>
        <p>{{ tool.summary }}</p>
      </div>
      <div v-if="tool.error" class="detail-block">
        <span class="detail-label">失败原因</span>
        <p class="tool-error">{{ tool.error }}</p>
      </div>
    </details>

    <div v-if="tool.refs?.length" class="tool-refs">
      <button
        v-for="(reference, index) in tool.refs"
        :key="`${reference.label}-${index}`"
        type="button"
        class="ref-chip"
        :title="`打开 ${reference.label}`"
        @click="emit('open', reference.action)"
      >{{ reference.label }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { SearchAction } from '../services/global-search'
import type { AiToolCallView } from '../services/ai/types'

const props = defineProps<{ tool: AiToolCallView }>()
const emit = defineEmits<{ open: [action: SearchAction] }>()

const TOOL_NAMES: Record<string, string> = {
  search_contacts: '搜索联系人',
  get_contact: '联系人详情',
  list_sessions: '搜索会话',
  search_messages: '搜索聊天记录',
  read_messages: '读取聊天记录',
  send_message: '发送消息',
  search_mail: '搜索邮件',
  read_mail: '读取邮件',
  compose_mail: '写邮件',
  reply_mail: '回复邮件',
  send_mail: '发送邮件',
  search_calendar: '搜索日程',
  create_calendar_event: '创建日程',
  respond_calendar_event: '回复日程',
  search_disk: '搜索云盘',
}

const STATUS_NAMES: Record<AiToolCallView['status'], string> = {
  running: '执行中',
  done: '完成',
  error: '失败',
  awaiting_confirm: '待确认',
  executing: '执行中',
  cancelled: '已取消',
}

const toolName = computed(() => TOOL_NAMES[props.tool.name] || props.tool.name)
const statusText = computed(() => STATUS_NAMES[props.tool.status])
const hasDetails = computed(() => Boolean(
  props.tool.arguments.trim() || props.tool.summary || props.tool.error,
))
const formattedArguments = computed(() => {
  const raw = props.tool.arguments.trim()
  if (!raw) return '无参数'
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return props.tool.arguments
  }
})
</script>

<style scoped>
.tool-card {
  margin-top: 8px;
  padding: 8px 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
  font-size: 12px;
}
.tool-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.tool-name { font-weight: 600; color: var(--text); }
.tool-status { flex-shrink: 0; color: var(--text-muted); font-size: 11px; }
.status-running .tool-status,
.status-executing .tool-status { color: var(--info-text); }
.status-done .tool-status { color: var(--success); }
.status-error .tool-status { color: var(--danger); }
.status-awaiting_confirm .tool-status { color: var(--warning-text); }
.tool-summary { margin-top: 5px; color: var(--text-muted); line-height: 1.5; white-space: pre-wrap; }
.tool-error { margin-top: 5px; color: var(--danger); line-height: 1.5; white-space: pre-wrap; }
.tool-details { margin-top: 7px; color: var(--text-muted); }
.tool-details summary { cursor: pointer; user-select: none; font-size: 11px; }
.detail-block { margin-top: 7px; }
.detail-label { display: block; margin-bottom: 3px; font-size: 11px; }
.detail-block p { line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
pre {
  max-height: 180px;
  overflow: auto;
  padding: 6px;
  border-radius: 5px;
  background: var(--surface);
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.tool-refs { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
.ref-chip {
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--link);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ref-chip:hover { background: var(--hover); }
</style>
