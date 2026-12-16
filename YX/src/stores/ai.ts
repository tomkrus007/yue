/**
 * AI 助手状态（契约桩，T2 实现）。
 * 对外导出字段与方法签名固定，T4 的 UI 只依赖这里。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type {
  AiConversation,
  AiProviderView,
  AiUiMessage,
  PendingAction,
} from '../services/ai/types'

export const useAiStore = defineStore('ai', () => {
  const accountId = ref<string | null>(null)
  const provider = ref<AiProviderView | null>(null)
  const providerLoaded = ref(false)
  const conversations = ref<AiConversation[]>([])
  const currentConversationId = ref<string | null>(null)
  const messages = ref<AiUiMessage[]>([])
  const streaming = ref(false)
  const pendingActions = ref<Record<string, PendingAction>>({})
  const error = ref('')
  const loaded = ref(false)

  const enabled = computed(() => provider.value?.enabled === true)
  const needsProvider = computed(() => {
    if (!providerLoaded.value) return false
    const p = provider.value
    if (!p || !p.enabled || !p.baseUrl.trim() || !p.model.trim()) return true
    return p.provider !== 'ollama' && !p.hasKey
  })
  const pendingList = computed(() =>
    Object.values(pendingActions.value).filter(action => action.status === 'pending'),
  )

  async function init(_id?: string): Promise<void> {
    throw new Error('AI store 尚未实现')
  }

  async function refreshProvider(): Promise<void> {}
  async function loadConversations(): Promise<void> {}
  async function newConversation(): Promise<AiConversation | null> {
    return null
  }
  async function selectConversation(_id: string): Promise<void> {}
  async function deleteConversation(_id: string): Promise<void> {}
  async function clearAllConversations(): Promise<void> {}
  async function send(_text: string): Promise<void> {}
  async function cancel(): Promise<void> {}
  async function confirmPending(_id: string): Promise<void> {}
  async function cancelPending(_id: string): Promise<void> {}
  async function retry(): Promise<void> {}
  function reset(): void {}
  async function handleLogout(_id?: string | null): Promise<void> {}

  return {
    accountId,
    provider,
    providerLoaded,
    conversations,
    currentConversationId,
    messages,
    streaming,
    pendingActions,
    error,
    loaded,
    enabled,
    needsProvider,
    pendingList,
    init,
    refreshProvider,
    loadConversations,
    newConversation,
    selectConversation,
    deleteConversation,
    clearAllConversations,
    send,
    cancel,
    confirmPending,
    cancelPending,
    retry,
    reset,
    handleLogout,
  }
})
