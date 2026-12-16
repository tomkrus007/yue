/** AI 助手 Pinia 状态：账号隔离、会话持久化与 Agent 生命周期。 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { authService } from '../services/auth'
import {
  cancelAgentPending,
  confirmAgentPending,
  runAgent,
  type AgentRunOptions,
  type AgentRunResult,
} from '../services/ai/agent'
import {
  clearAiAccountData,
  generateAiId,
  getAiProvider,
  type AiStreamHandle,
} from '../services/ai/provider'
import {
  appendAiMessage,
  claimAiPendingAction,
  clearAiConversations,
  createAiConversation,
  createAiPendingAction,
  deleteAiConversation,
  listAiConversations,
  listAiMessages,
  listAiPendingActions,
  renameAiConversation,
  resolveAiPendingAction,
  updateAiMessage,
  type AiMessageInput,
  type AiStoredMessage,
} from '../services/ai/store'
import { createDefaultToolRegistry } from '../services/ai/tools/registry'
import type {
  AiConversation,
  AiProviderView,
  AiToolCallView,
  AiUiMessage,
  PendingAction,
} from '../services/ai/types'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseToolCalls(raw: string | null | undefined): AiToolCallView[] | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? (value as AiToolCallView[]) : undefined
  } catch {
    return undefined
  }
}

function storedToUi(message: AiStoredMessage): AiUiMessage {
  let toolSummary: string | undefined
  if (message.role === 'tool') {
    try {
      const result = JSON.parse(message.content) as { summary?: unknown }
      if (typeof result.summary === 'string') toolSummary = result.summary
    } catch {
      // 损坏的历史工具消息仍保留原文，不能影响整段会话加载。
    }
  }
  return {
    id: message.id,
    conversationId: message.conversationId,
    role: message.role,
    content: message.content,
    status: message.status || 'done',
    createdAt: message.createdAt,
    toolCalls: parseToolCalls(message.toolCalls),
    toolCallId: message.toolCallId || undefined,
    toolName: message.toolName || undefined,
    toolSummary,
    pendingActionId: parseToolCalls(message.toolCalls)?.find(call => call.pendingActionId)?.pendingActionId,
  }
}

function messageInput(message: AiUiMessage): AiMessageInput {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    toolCalls: message.toolCalls,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    status: message.status,
    createdAt: message.createdAt,
  }
}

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

  const registry = createDefaultToolRegistry()
  let initTask: { account: string; promise: Promise<void> } | null = null
  let selectionVersion = 0
  let activeController: AbortController | null = null
  let activeStream: AiStreamHandle | null = null
  let activeRun: Promise<AgentRunResult> | null = null

  const enabled = computed(() => provider.value?.enabled === true)
  const needsProvider = computed(() => {
    if (!providerLoaded.value) return false
    const p = provider.value
    if (!p || !p.enabled || !p.baseUrl.trim() || !p.model.trim()) return true
    return p.provider !== 'ollama' && !p.hasKey
  })
  const pendingList = computed(() =>
    Object.values(pendingActions.value).filter(action =>
      action.status === 'pending' && action.conversationId === currentConversationId.value,
    ),
  )

  function applyPending(action: PendingAction): void {
    if (action.accountId !== accountId.value || action.conversationId !== currentConversationId.value) return
    pendingActions.value[action.id] = action
  }

  async function refreshProvider(): Promise<void> {
    const account = accountId.value
    if (!account) {
      provider.value = null
      providerLoaded.value = true
      return
    }
    try {
      const value = await getAiProvider(account)
      if (account !== accountId.value) return
      provider.value = value
      error.value = ''
    } catch (cause) {
      if (account !== accountId.value) return
      provider.value = null
      error.value = `AI 配置加载失败：${errorText(cause)}`
    } finally {
      if (account === accountId.value) providerLoaded.value = true
    }
  }

  async function loadConversations(): Promise<void> {
    const account = accountId.value
    if (!account) {
      conversations.value = []
      return
    }
    try {
      const list = await listAiConversations(account)
      if (account !== accountId.value) return
      conversations.value = list
      if (
        currentConversationId.value &&
        !list.some(conversation => conversation.id === currentConversationId.value)
      ) {
        currentConversationId.value = null
        messages.value = []
        pendingActions.value = {}
      }
    } catch (cause) {
      if (account === accountId.value) error.value = `AI 会话加载失败：${errorText(cause)}`
    }
  }

  async function init(id?: string): Promise<void> {
    const target = id || authService.getCurrentUserId()
    if (!target) {
      reset()
      return
    }
    if (loaded.value && accountId.value === target) return
    if (initTask?.account === target) return initTask.promise
    if (accountId.value !== target) reset()
    accountId.value = target
    providerLoaded.value = false
    const task = (async () => {
      await Promise.all([refreshProvider(), loadConversations()])
      if (accountId.value === target) loaded.value = true
    })()
    initTask = { account: target, promise: task }
    try {
      await task
    } finally {
      if (initTask?.account === target) initTask = null
    }
  }

  async function newConversation(): Promise<AiConversation | null> {
    if (streaming.value) return null
    const account = accountId.value || authService.getCurrentUserId()
    if (!account) return null
    if (!accountId.value) await init(account)
    try {
      const conversation = await createAiConversation(account, '新会话')
      if (account !== accountId.value) return null
      conversations.value = [
        conversation,
        ...conversations.value.filter(item => item.id !== conversation.id),
      ]
      currentConversationId.value = conversation.id
      messages.value = []
      pendingActions.value = {}
      error.value = ''
      return conversation
    } catch (cause) {
      error.value = `创建 AI 会话失败：${errorText(cause)}`
      return null
    }
  }

  async function selectConversation(id: string): Promise<void> {
    const account = accountId.value
    if (!account) return
    if (streaming.value) await cancel()
    const version = ++selectionVersion
    currentConversationId.value = id
    messages.value = []
    pendingActions.value = {}
    error.value = ''
    try {
      const [stored, pending] = await Promise.all([
        listAiMessages(account, id),
        listAiPendingActions(account, id),
      ])
      if (
        version !== selectionVersion || account !== accountId.value ||
        currentConversationId.value !== id
      ) return
      // 上次进程在执行中被关闭时，动作会停在 executing；重进会话时明确标成
      // failed 并提示核对，避免确认卡片永远禁用、输入区一直显示“正在执行”。
      const reconciled = await Promise.all(pending.map(async (action) => {
        if (action.status !== 'executing') return action
        const resolved = await resolveAiPendingAction(
          account,
          action.id,
          'failed',
          '上次执行被中断，请核对是否已经发送/创建成功',
        ).catch(() => null)
        return resolved || {
          ...action,
          status: 'failed' as const,
          result: '上次执行被中断，请核对是否已经发送/创建成功',
        }
      }))
      if (
        version !== selectionVersion || account !== accountId.value ||
        currentConversationId.value !== id
      ) return
      const loadedMessages = stored.map(storedToUi)
      // 进程在流式生成中被关闭时，库里会留下 streaming 消息；重进会话时
      // 收敛成 cancelled，避免界面永远显示“正在思考/正在生成”。
      const interrupted = loadedMessages.filter(message => message.status === 'streaming')
      for (const message of interrupted) {
        message.status = 'cancelled'
        if (!message.content) message.error = '上次生成已中断'
        for (const call of message.toolCalls || []) {
          if (call.status === 'running' || call.status === 'executing') {
            call.status = 'cancelled'
            call.summary = '上次生成已中断'
          }
        }
        await updateAiMessage(account, message.id, {
          status: 'cancelled',
          toolCalls: message.toolCalls,
        }).catch(() => undefined)
      }
      messages.value = loadedMessages
      pendingActions.value = Object.fromEntries(reconciled.map(action => [action.id, action]))
    } catch (cause) {
      if (version === selectionVersion && currentConversationId.value === id) {
        error.value = `AI 消息加载失败：${errorText(cause)}`
      }
    }
  }

  async function deleteConversation(id: string): Promise<void> {
    const account = accountId.value
    if (!account) return
    if (streaming.value && currentConversationId.value === id) await cancel()
    try {
      await deleteAiConversation(account, id)
      if (account !== accountId.value) return
      conversations.value = conversations.value.filter(conversation => conversation.id !== id)
      if (currentConversationId.value === id) {
        currentConversationId.value = null
        messages.value = []
        pendingActions.value = {}
        selectionVersion += 1
        const next = conversations.value[0]
        if (next) await selectConversation(next.id)
      }
    } catch (cause) {
      error.value = `删除 AI 会话失败：${errorText(cause)}`
    }
  }

  async function clearAllConversations(): Promise<void> {
    const account = accountId.value
    if (!account) return
    if (streaming.value) await cancel()
    try {
      await clearAiConversations(account)
      if (account !== accountId.value) return
      selectionVersion += 1
      conversations.value = []
      currentConversationId.value = null
      messages.value = []
      pendingActions.value = {}
      error.value = ''
    } catch (cause) {
      error.value = `清空 AI 会话失败：${errorText(cause)}`
    }
  }

  async function appendCurrentMessage(message: AiUiMessage): Promise<void> {
    const account = accountId.value
    if (!account) throw new Error('当前账号未登录')
    messages.value.push(message)
    await appendAiMessage(account, message.conversationId, messageInput(message))
  }

  async function persistMessage(account: string, message: AiUiMessage): Promise<void> {
    await updateAiMessage(account, message.id, {
      content: message.content,
      toolCalls: message.toolCalls,
      status: message.status,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
    })
  }

  function beginAgent(
    run: (options: AgentRunOptions) => Promise<AgentRunResult>,
    assistant?: AiUiMessage,
  ): Promise<AgentRunResult> {
    const account = accountId.value
    const conversationId = currentConversationId.value
    if (!account || !conversationId) {
      return Promise.resolve({ status: 'error', error: '请先创建 AI 会话' })
    }
    const runMessages = messages.value
    const controller = new AbortController()
    activeController = controller
    streaming.value = true
    const options: AgentRunOptions = {
      accountId: account,
      conversationId,
      registry,
      toolsEnabled: provider.value?.supportsTools !== false,
      messages: runMessages,
      assistant,
      signal: controller.signal,
      appendMessage: async message => {
        runMessages.push(message)
        await appendAiMessage(account, conversationId, messageInput(message))
      },
      updateMessage: message => persistMessage(account, message),
      createPending: action => createAiPendingAction(account, action),
      claimPending: id => claimAiPendingAction(account, id),
      resolvePending: (id, status, result) => resolveAiPendingAction(account, id, status, result),
      onPending: applyPending,
      onStream: handle => {
        if (activeController === controller) activeStream = handle
      },
    }
    let task!: Promise<AgentRunResult>
    task = (async () => {
      try {
        const result = await run(options)
        if (activeRun === task) {
          error.value = result.status === 'error' ? result.error || 'AI 处理失败' : ''
        }
        return result
      } catch (cause) {
        if (activeRun === task) error.value = errorText(cause)
        return { status: 'error', error: errorText(cause) }
      } finally {
        if (activeRun === task) {
          streaming.value = false
          activeRun = null
          activeController = null
          activeStream = null
        }
      }
    })()
    activeRun = task
    return task
  }

  async function send(text: string): Promise<void> {
    if (streaming.value || activeRun) {
      error.value = '正在生成，请停止或等待当前回答完成'
      return
    }
    const content = text.trim()
    if (!content) return
    if (!loaded.value) await init()
    if (needsProvider.value) {
      error.value = '请先在设置中配置并启用 AI 模型'
      return
    }
    if (!accountId.value) return
    let created = false
    if (!currentConversationId.value) {
      const conversation = await newConversation()
      if (!conversation) return
      created = true
    }
    const conversationId = currentConversationId.value
    if (!conversationId || streaming.value || activeRun) return
    error.value = ''
    streaming.value = true
    const now = Date.now()
    const user: AiUiMessage = {
      id: generateAiId('msg'),
      conversationId,
      role: 'user',
      content,
      status: 'done',
      createdAt: now,
    }
    const assistant: AiUiMessage = {
      id: generateAiId('msg'),
      conversationId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: now + 1,
    }
    try {
      await appendCurrentMessage(user)
      await appendCurrentMessage(assistant)
    } catch (cause) {
      streaming.value = false
      error.value = `保存 AI 消息失败：${errorText(cause)}`
      return
    }
    if (created && accountId.value) {
      const title = content.slice(0, 30)
      try {
        await renameAiConversation(accountId.value, conversationId, title)
        const conversation = conversations.value.find(item => item.id === conversationId)
        if (conversation) conversation.title = title
      } catch {
        // 标题同步失败不影响本轮问答。
      }
    }
    // 持久化或重命名期间用户可能已经点了停止。
    if (!streaming.value) return
    await beginAgent(options => runAgent(options), assistant)
  }

  async function cancel(): Promise<void> {
    const run = activeRun
    activeController?.abort()
    const stream = activeStream
    if (stream) {
      try {
        await stream.cancel()
      } catch {
        // Agent 仍会把当前消息标成 cancelled，取消本身不显示为新的模型错误。
      }
    }
    if (run) {
      await run
    } else {
      const account = accountId.value
      const interrupted = messages.value.filter(message => message.status === 'streaming')
      for (const message of interrupted) {
        message.status = 'cancelled'
        if (account) await persistMessage(account, message).catch(() => undefined)
      }
      streaming.value = false
    }
  }

  async function confirmPending(id: string): Promise<void> {
    if (streaming.value || activeRun) return
    const action = pendingActions.value[id]
    if (!action || action.status !== 'pending') return
    error.value = ''
    await beginAgent(options => confirmAgentPending(options, id))
  }

  async function cancelPending(id: string): Promise<void> {
    if (streaming.value || activeRun) return
    const action = pendingActions.value[id]
    if (!action || action.status !== 'pending') return
    error.value = ''
    await beginAgent(options => cancelAgentPending(options, id))
  }

  async function retry(): Promise<void> {
    if (streaming.value || activeRun) return
    if (needsProvider.value) {
      error.value = '请先在设置中配置并启用 AI 模型'
      return
    }
    const conversationId = currentConversationId.value
    if (!conversationId || !messages.value.some(message => message.role === 'user')) return
    const assistant: AiUiMessage = {
      id: generateAiId('msg'),
      conversationId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: Date.now(),
    }
    error.value = ''
    streaming.value = true
    try {
      await appendCurrentMessage(assistant)
    } catch (cause) {
      streaming.value = false
      error.value = `保存 AI 消息失败：${errorText(cause)}`
      return
    }
    if (!streaming.value) return
    await beginAgent(options => runAgent(options), assistant)
  }

  function reset(): void {
    selectionVersion += 1
    activeController?.abort()
    if (activeStream) void activeStream.cancel().catch(() => undefined)
    activeController = null
    activeStream = null
    activeRun = null
    accountId.value = null
    provider.value = null
    providerLoaded.value = false
    conversations.value = []
    currentConversationId.value = null
    messages.value = []
    streaming.value = false
    pendingActions.value = {}
    error.value = ''
    loaded.value = false
    initTask = null
  }

  async function handleLogout(id?: string | null): Promise<void> {
    const target = id || accountId.value || authService.getCurrentUserId()
    if (streaming.value || activeRun) await cancel()
    if (target) {
      try {
        await clearAiAccountData(target)
      } catch {
        // 本地 AI 数据清理失败也不能阻断退出登录。
      }
    }
    reset()
  }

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
