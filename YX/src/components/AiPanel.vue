<template>
  <aside class="ai-panel" role="dialog" aria-label="AI 助手">
    <header class="ai-header">
      <div class="ai-title-row">
        <div>
          <h2>AI 助手</h2>
          <p>查找信息，确认后替你办事</p>
        </div>
        <div class="title-actions">
          <button type="button" class="icon-button" title="新建会话" aria-label="新建会话" @click="createConversation">
            <AppIcon name="plus" />
          </button>
          <button type="button" class="icon-button" title="关闭 AI 助手" aria-label="关闭" @click="emit('close')">
            <AppIcon name="close" />
          </button>
        </div>
      </div>
      <div class="conversation-row">
        <select
          class="conversation-select"
          aria-label="选择 AI 会话"
          :value="ai.currentConversationId || ''"
          @change="selectConversation"
        >
          <option value="" disabled>{{ ai.conversations.length ? '选择历史会话' : '暂无历史会话' }}</option>
          <option v-for="conversation in ai.conversations" :key="conversation.id" :value="conversation.id">
            {{ conversation.title || '新会话' }}
          </option>
        </select>
        <button
          type="button"
          class="secondary header-button"
          :disabled="!ai.currentConversationId || ai.streaming"
          title="删除当前会话"
          @click="removeCurrentConversation"
        >删除</button>
        <button
          type="button"
          class="secondary header-button"
          :disabled="!ai.conversations.length || ai.streaming"
          title="清空全部 AI 会话"
          @click="clearConversations"
        >清空</button>
      </div>
    </header>

    <div v-if="ai.provider?.supportsTools === false" class="model-warning">
      当前模型不支持工具调用，仅可纯问答；发消息、建日程等操作不可用。可在设置中更换模型。
    </div>

    <div v-if="showPrivacyNotice" class="privacy-notice">
      <p>使用云端模型会把对话与检索到的必要片段发送给你配置的模型服务商；企业环境可改用内网网关或本地 Ollama。</p>
      <button type="button" class="secondary" @click="acknowledgePrivacy">我知道了</button>
    </div>

    <div v-if="displayError" class="error-bar" role="alert">
      <span>{{ displayError }}</span>
      <button type="button" class="secondary" :disabled="ai.streaming" @click="retry">重试</button>
    </div>

    <div ref="messageList" class="message-list">
      <div v-if="!ai.providerLoaded || !ai.loaded" class="center-state">
        <span class="loading-dot"></span>
        <p>正在加载 AI 助手…</p>
      </div>

      <section v-else-if="ai.needsProvider" class="provider-guide">
        <div class="guide-icon">AI</div>
        <h3>先配置模型服务</h3>
        <p>AI 助手尚未配置或未启用。请在设置中填写 Provider、Base URL、模型和 API Key；本地 Ollama 无需 API Key。</p>
        <button type="button" @click="ui.openSettings()">打开设置</button>
      </section>

      <template v-else>
        <div v-if="!visibleMessages.length" class="empty-state">
          <div class="guide-icon">AI</div>
          <h3>需要我帮你做什么？</h3>
          <p>可以搜索联系人、聊天、邮件、日程和云盘；发消息、写邮件、建日程前都会请你确认。</p>
          <div class="example-list">
            <button
              v-for="example in examples"
              :key="example"
              type="button"
              class="example-button"
              @click="useExample(example)"
            >{{ example }}</button>
          </div>
        </div>

        <div
          v-for="message in visibleMessages"
          :key="message.id"
          :class="['message-row', message.role]"
        >
          <div :class="['message-bubble', message.status]">
            <div v-if="message.role === 'user'" class="user-text">{{ message.content }}</div>
            <template v-else>
              <AiMarkdown v-if="message.content" :text="message.content" />
              <p v-else-if="message.status === 'streaming' && !message.toolCalls?.length" class="thinking">
                正在思考<span class="streaming-cursor"></span>
              </p>

              <AiToolCard
                v-for="tool in message.toolCalls || []"
                :key="tool.id"
                :tool="tool"
                @open="forwardOpen"
              />

              <AiConfirmCard
                v-if="pendingFor(message)"
                :action="pendingFor(message)!"
                @confirm="confirmPending(message.pendingActionId!)"
                @cancel="cancelPending(message.pendingActionId!)"
              />

              <div v-if="message.refs?.length" class="message-refs">
                <button
                  v-for="(reference, index) in message.refs"
                  :key="`${reference.label}-${index}`"
                  type="button"
                  class="message-ref"
                  @click="forwardOpen(reference.action)"
                >{{ reference.label }}</button>
              </div>
              <p v-if="message.status === 'streaming' && message.content" class="streaming-label">
                正在生成<span class="streaming-cursor"></span>
              </p>
              <p v-if="message.status === 'cancelled'" class="message-state">已停止生成</p>
              <p v-if="message.error" class="message-error">{{ message.error }}</p>
            </template>
          </div>
        </div>
      </template>
    </div>

    <footer class="input-area">
      <textarea
        ref="inputElement"
        v-model="draft"
        rows="3"
        :disabled="!ai.loaded || ai.needsProvider"
        placeholder="输入问题，Enter 发送，Shift+Enter 换行"
        aria-label="向 AI 助手提问"
        @keydown="onInputKeydown"
      ></textarea>
      <div class="input-footer">
        <span class="input-hint">写操作执行前需确认</span>
        <button v-if="ai.streaming && !executingPending" type="button" class="secondary stop-button" @click="stopGenerating">
          停止生成
        </button>
        <span v-else-if="executingPending" class="executing-hint">正在执行确认的操作，请稍候…</span>
        <button v-else type="button" class="send-button" :disabled="!canSend" @click="sendMessage">
          发送
        </button>
      </div>
    </footer>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useAiStore } from '../stores/ai'
import { useUiStore } from '../stores/ui'
import type { SearchAction } from '../services/global-search'
import type { AiUiMessage, PendingAction } from '../services/ai/types'
import AiMarkdown from './AiMarkdown.vue'
import AiToolCard from './AiToolCard.vue'
import AiConfirmCard from './AiConfirmCard.vue'

const emit = defineEmits<{
  open: [action: SearchAction]
  close: []
}>()

const PRIVACY_KEY = 'yx.ai.privacyAck'
const examples = [
  '帮我找一下上周王总发来的预算邮件',
  '明天下午 3 点和张三开会，发日程邀请',
  '在项目群里说说明天 10 点开会',
  '搜一下云盘里关于年度总结的文件',
]

const ai = useAiStore()
const ui = useUiStore()
const draft = ref('')
const actionError = ref('')
const inputElement = ref<HTMLTextAreaElement | null>(null)
const messageList = ref<HTMLElement | null>(null)
const privacyAcknowledged = ref(readPrivacyAcknowledgement())

const visibleMessages = computed(() =>
  ai.messages.filter(message => message.role === 'user' || message.role === 'assistant'),
)
const canSend = computed(() =>
  !ai.streaming && Boolean(draft.value.trim()) && ai.enabled && !ai.needsProvider && ai.loaded,
)
/** 已确认的写操作执行期间不能再按“停止”制造“已取消”的错觉。 */
const executingPending = computed(() =>
  Object.values(ai.pendingActions).some(action =>
    action.conversationId === ai.currentConversationId && action.status === 'executing',
  ),
)
const displayError = computed(() => actionError.value || ai.error)
const showPrivacyNotice = computed(() => ai.enabled && !privacyAcknowledged.value)

function readPrivacyAcknowledgement(): boolean {
  try {
    return localStorage.getItem(PRIVACY_KEY) === '1'
  } catch {
    return false
  }
}

function acknowledgePrivacy(): void {
  privacyAcknowledged.value = true
  try {
    localStorage.setItem(PRIVACY_KEY, '1')
  } catch {
    /* 存储不可用时仅不再提示本次打开 */
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runAction(action: () => Promise<void>): Promise<void> {
  actionError.value = ''
  try {
    await action()
  } catch (error) {
    actionError.value = errorText(error)
  }
}

async function createConversation(): Promise<void> {
  await runAction(async () => {
    await ai.newConversation()
  })
  draft.value = ''
  await nextTick()
  inputElement.value?.focus()
}

async function selectConversation(event: Event): Promise<void> {
  const id = (event.target as HTMLSelectElement).value
  if (!id) return
  await runAction(() => ai.selectConversation(id))
}

async function removeCurrentConversation(): Promise<void> {
  const id = ai.currentConversationId
  if (!id || !window.confirm('确定删除当前会话吗？该操作不可恢复。')) return
  await runAction(() => ai.deleteConversation(id))
}

async function clearConversations(): Promise<void> {
  if (!window.confirm('确定清空本账号的全部 AI 会话吗？该操作不可恢复。')) return
  await runAction(() => ai.clearAllConversations())
}

async function sendMessage(): Promise<void> {
  const text = draft.value.trim()
  if (!canSend.value || !text) return
  draft.value = ''
  await runAction(() => ai.send(text))
}

async function stopGenerating(): Promise<void> {
  await runAction(() => ai.cancel())
}

async function retry(): Promise<void> {
  await runAction(() => ai.retry())
}

async function confirmPending(id: string): Promise<void> {
  await runAction(() => ai.confirmPending(id))
}

async function cancelPending(id: string): Promise<void> {
  await runAction(() => ai.cancelPending(id))
}

function pendingFor(message: AiUiMessage): PendingAction | undefined {
  return message.pendingActionId ? ai.pendingActions[message.pendingActionId] : undefined
}

function forwardOpen(action: SearchAction): void {
  emit('open', action)
}

function useExample(text: string): void {
  draft.value = text
  void nextTick(() => {
    inputElement.value?.focus()
    inputElement.value?.setSelectionRange(text.length, text.length)
  })
}

function onInputKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey) return
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void sendMessage()
}

async function scrollToBottom(): Promise<void> {
  await nextTick()
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight
}

watch(() => ai.messages, () => void scrollToBottom(), { deep: true, flush: 'post' })
watch(() => ai.streaming, () => void scrollToBottom(), { flush: 'post' })
watch(() => ai.currentConversationId, () => {
  actionError.value = ''
  void scrollToBottom()
})
watch(() => ai.enabled, () => {
  // 设置页确认合规并刷新 Provider 后，已打开的抽屉也不再重复展示提示。
  privacyAcknowledged.value = readPrivacyAcknowledgement()
})

onMounted(() => {
  void ai.init().catch(error => {
    actionError.value = `AI 助手初始化失败：${errorText(error)}`
  })
  void nextTick(() => inputElement.value?.focus())
  void scrollToBottom()
})
</script>

<style scoped>
.ai-panel {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 70;
  width: min(420px, 100vw);
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-2);
  color: var(--text);
}
.ai-header { flex-shrink: 0; padding: 13px 14px 10px; border-bottom: 1px solid var(--border); }
.ai-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
h2 { font-size: 16px; font-weight: 600; }
.ai-title-row p { margin-top: 3px; color: var(--text-muted); font-size: 11px; }
.title-actions { display: flex; gap: 4px; }
.icon-button {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  padding: 0;
  background: transparent;
  color: var(--text-muted);
}
.icon-button:hover { background: var(--hover); color: var(--text); }
.conversation-row { display: flex; align-items: center; gap: 6px; margin-top: 11px; }
.conversation-select {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 4px 7px;
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.conversation-select:focus { border-color: var(--primary); }
.header-button { flex-shrink: 0; padding: 5px 8px; font-size: 11px; }
.model-warning {
  flex-shrink: 0;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--warning-soft);
  color: var(--warning-text);
  font-size: 11px;
  line-height: 1.5;
}
.privacy-notice {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--warning-soft);
  color: var(--warning-text);
}
.privacy-notice p { flex: 1; font-size: 11px; line-height: 1.55; }
.privacy-notice button { flex-shrink: 0; padding: 4px 8px; font-size: 11px; }
.error-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 11px;
}
.error-bar span { flex: 1; line-height: 1.45; overflow-wrap: anywhere; }
.error-bar button { flex-shrink: 0; padding: 3px 8px; font-size: 11px; }
.message-list { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 12px; }
.center-state,
.provider-guide,
.empty-state { padding: 38px 16px; text-align: center; color: var(--text-muted); }
.center-state p { margin-top: 10px; font-size: 12px; }
.loading-dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--primary);
  animation: pulse 1.1s ease-in-out infinite;
}
.guide-icon {
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  margin: 0 auto 12px;
  border-radius: 12px;
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-size: 16px;
  font-weight: 700;
}
.provider-guide h3,
.empty-state h3 { color: var(--text); font-size: 15px; }
.provider-guide p,
.empty-state > p { margin-top: 8px; font-size: 12px; line-height: 1.65; }
.provider-guide > button { margin-top: 16px; padding: 7px 16px; font-size: 12px; }
.example-list { display: flex; flex-direction: column; gap: 7px; margin-top: 18px; }
.example-button {
  padding: 9px 11px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  text-align: left;
  font-size: 12px;
  line-height: 1.5;
}
.example-button:hover { background: var(--hover); }
.message-row { display: flex; margin-bottom: 12px; }
.message-row.user { justify-content: flex-end; }
.message-row.assistant { justify-content: flex-start; }
.message-bubble {
  max-width: 92%;
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bubble-other);
  font-size: 13px;
}
.message-row.user .message-bubble { border-color: transparent; background: var(--bubble-me); }
.user-text { line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.thinking,
.streaming-label,
.message-state { color: var(--text-muted); font-size: 11px; }
.streaming-label { margin-top: 6px; }
.message-state { margin-top: 6px; }
.message-error { margin-top: 6px; color: var(--danger); font-size: 11px; line-height: 1.5; }
.streaming-cursor {
  display: inline-block;
  width: 5px;
  height: 12px;
  margin-left: 4px;
  vertical-align: -2px;
  background: var(--primary);
  animation: pulse 0.8s ease-in-out infinite;
}
.message-refs { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.message-ref {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--link);
  font-size: 11px;
}
.message-ref:hover { background: var(--hover); }
.input-area { flex-shrink: 0; padding: 10px 12px 12px; border-top: 1px solid var(--border); }
.input-area textarea {
  min-height: 72px;
  max-height: 160px;
  resize: vertical;
  padding: 9px 10px;
  font-size: 13px;
  line-height: 1.5;
}
.input-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 8px; }
.input-hint { color: var(--text-muted); font-size: 10px; }
.executing-hint { color: var(--text-muted); font-size: 11px; }
.send-button,
.stop-button { min-width: 66px; padding: 6px 12px; font-size: 12px; }
@keyframes pulse { 0%, 100% { opacity: 0.3; } 50% { opacity: 1; } }
</style>
