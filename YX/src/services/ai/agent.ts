/** AI Agent 循环：流式模型输出、工具执行、人工确认与续跑。 */
import { generateAiId, streamAiChat, type AiStreamHandle } from './provider'
import type { AiPendingActionInput } from './store'
import { buildAiSystemPrompt } from './system-prompt'
import { validateToolArguments } from './tools/registry'
import type {
  AiChatMessage,
  AiStreamEvent,
  AiToolCallView,
  AiToolContext,
  AiUiMessage,
  PendingAction,
  ToolDefinition,
  ToolRegistry,
  ToolResult,
} from './types'

const MAX_MODEL_CALLS = 8
const MAX_TOOL_CALLS = 16
const RECENT_USER_TURNS = 12
const TOOL_DATA_BUDGET = 3000
/** 只读本地库的工具；其余可能访问网络（联系人搜索、邮件正文、云盘、历史补拉）。 */
const LOCAL_READ_TOOLS = new Set([
  'search_messages',
  'list_sessions',
  'search_mail',
  'search_calendar',
])

export type AgentRunStatus = 'done' | 'awaiting_confirm' | 'cancelled' | 'error'

export interface AgentRunResult {
  status: AgentRunStatus
  pendingActionId?: string
  error?: string
}

export interface AgentRunOptions {
  accountId: string
  conversationId: string
  registry: ToolRegistry
  /** 已知模型不支持工具调用时传 false，仅做普通问答。 */
  toolsEnabled?: boolean
  /** 当前会话的完整消息数组；新增消息也必须进入这个数组。 */
  messages: AiUiMessage[]
  /** 首轮传入新建的流式助手消息；确认续跑时由 Agent 创建下一条。 */
  assistant?: AiUiMessage
  signal: AbortSignal
  appendMessage(message: AiUiMessage): Promise<void>
  updateMessage(message: AiUiMessage): Promise<void>
  createPending(action: AiPendingActionInput): Promise<PendingAction>
  claimPending(id: string): Promise<PendingAction | null>
  resolvePending(
    id: string,
    status: 'done' | 'failed' | 'cancelled',
    result?: string,
  ): Promise<PendingAction | null>
  onPending(action: PendingAction): void
  onStream?(handle: AiStreamHandle | null): void
}

interface AnalyzedCall {
  call: AiToolCallView
  definition?: ToolDefinition
  args?: Record<string, unknown>
  failure?: ToolResult
  invalidArguments: boolean
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureResult(summary: string, error: string): ToolResult {
  return { ok: false, summary, error }
}

function toolContext(options: AgentRunOptions, confirmed = false): AiToolContext {
  return {
    accountId: options.accountId,
    conversationId: options.conversationId,
    confirmed,
    signal: options.signal,
  }
}

function serializeToolData(data: unknown): unknown {
  if (data === undefined) return undefined
  let json: string
  try {
    json = JSON.stringify(data)
  } catch {
    json = String(data)
  }
  if (json.length <= TOOL_DATA_BUDGET) return data
  return `${json.slice(0, TOOL_DATA_BUDGET)}…（结果已截断）`
}

/** refs 只进入 UI 状态，绝不随工具结果发给模型。 */
export function toolResultContent(result: ToolResult): string {
  const payload: {
    ok: boolean
    summary: string
    data?: unknown
    error?: string
  } = {
    ok: result.ok,
    summary: String(result.summary || '').slice(0, 500),
  }
  if (result.data !== undefined) payload.data = serializeToolData(result.data)
  if (result.error) payload.error = result.error
  return JSON.stringify(payload)
}

function newAssistant(conversationId: string): AiUiMessage {
  return {
    id: generateAiId('msg'),
    conversationId,
    role: 'assistant',
    content: '',
    status: 'streaming',
    createdAt: Date.now(),
  }
}

async function appendAssistant(options: AgentRunOptions): Promise<AiUiMessage> {
  const assistant = newAssistant(options.conversationId)
  await options.appendMessage(assistant)
  return assistant
}

function buildModelMessages(
  messages: AiUiMessage[],
  currentAssistantId: string,
  toolsEnabled: boolean,
): AiChatMessage[] {
  const userIndexes: number[] = []
  messages.forEach((message, index) => {
    if (message.role === 'user') userIndexes.push(index)
  })
  const start = userIndexes.length > RECENT_USER_TURNS
    ? userIndexes[userIndexes.length - RECENT_USER_TURNS]
    : 0
  const answeredToolCalls = new Set(
    messages.filter(message => message.role === 'tool' && message.toolCallId)
      .map(message => message.toolCallId as string),
  )
  const result: AiChatMessage[] = [
    { role: 'system', content: buildAiSystemPrompt() },
  ]
  if (start > 0) {
    result.push({ role: 'system', content: '更早的会话内容已省略；以下只保留最近 12 轮原文。' })
  }
  if (!toolsEnabled) {
    result.push({
      role: 'system',
      content: '当前模型未启用工具调用：不要调用任何工具，直接依据用户输入和上文简洁回答；涉及本地数据时说明无法查询。',
    })
  }
  for (const message of messages.slice(start)) {
    // 当前空白助手消息只是 UI/数据库占位，不是已经发生的模型响应。
    if (message.id === currentAssistantId) continue
    if (message.role === 'assistant') {
      // 纯问答模型不发送 tool_calls，避免上游因历史工具协议拒绝请求。
      if (!toolsEnabled) {
        if (message.content.trim()) result.push({ role: 'assistant', content: message.content })
        continue
      }
      // 失败/取消的空响应不参与重试上下文，避免模型模仿一次中断。
      if (
        (message.status === 'error' || message.status === 'cancelled') &&
        !message.content && !message.toolCalls?.length
      ) continue
      const calls = (message.toolCalls || []).filter(call => answeredToolCalls.has(call.id))
      const chat: AiChatMessage = {
        role: 'assistant',
        content: message.content || null,
      }
      if (calls.length) {
        chat.tool_calls = calls.map(call => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }))
      }
      result.push(chat)
    } else if (message.role === 'tool') {
      if (!toolsEnabled) continue
      if (!message.toolCallId) continue
      result.push({
        role: 'tool',
        content: message.content,
        tool_call_id: message.toolCallId,
        name: message.toolName,
      })
    } else {
      result.push({ role: message.role, content: message.content })
    }
  }
  return result
}

function analyzeCall(options: AgentRunOptions, call: AiToolCallView): AnalyzedCall {
  const definition = options.registry.get(call.name)
  if (!definition) {
    return {
      call,
      invalidArguments: false,
      failure: failureResult('工具不可用', `未注册的工具：${call.name || '（ unnamed ）'}`),
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(call.arguments || '{}')
  } catch (error) {
    return {
      call,
      definition,
      invalidArguments: true,
      failure: failureResult('工具参数 JSON 解析失败', asErrorMessage(error)),
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      call,
      definition,
      invalidArguments: true,
      failure: failureResult('工具参数不合法', '工具参数必须是 JSON 对象'),
    }
  }
  const args = parsed as Record<string, unknown>
  const errors = validateToolArguments(definition, args)
  if (errors.length) {
    return {
      call,
      definition,
      invalidArguments: true,
      failure: failureResult('工具参数校验失败', errors.join('；')),
    }
  }
  return { call, definition, args, invalidArguments: false }
}

function readTimeout(name: string): number {
  if (name === 'search_disk') return 6000
  return LOCAL_READ_TOOLS.has(name) ? 1500 : 6000
}

async function executeReadTool(
  definition: ToolDefinition,
  args: Record<string, unknown>,
  options: AgentRunOptions,
): Promise<ToolResult> {
  const execution = definition.execute(args, toolContext(options)).catch(error =>
    failureResult('工具执行失败', asErrorMessage(error)),
  )
  let timer: ReturnType<typeof setTimeout> | null = null
  const signal = options.signal
  const onAbort = () => finish(failureResult('工具执行已取消', '用户已取消'))
  const finish = (result: ToolResult) => {
    cleanup()
    settled?.(result)
  }
  let settled: ((result: ToolResult) => void) | null = null
  const cleanup = () => {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  const boundary = new Promise<ToolResult>(resolve => {
    settled = resolve
    timer = setTimeout(() => {
      finish(failureResult(`${definition.name} 执行超时`, '工具执行超时'))
    }, readTimeout(definition.name))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([execution, boundary])
  } finally {
    cleanup()
  }
}

async function recordToolResult(
  options: AgentRunOptions,
  assistant: AiUiMessage,
  item: AnalyzedCall,
  result: ToolResult,
): Promise<void> {
  item.call.status = result.ok ? 'done' : 'error'
  item.call.summary = result.summary
  item.call.error = result.error
  item.call.refs = result.refs
  const message: AiUiMessage = {
    id: generateAiId('msg'),
    conversationId: options.conversationId,
    role: 'tool',
    content: toolResultContent(result),
    status: 'done',
    createdAt: Date.now(),
    toolCallId: item.call.id,
    toolName: item.call.name,
    toolSummary: result.summary,
    refs: result.refs,
  }
  await options.appendMessage(message)
  await options.updateMessage(assistant)
}

async function setRunError(
  options: AgentRunOptions,
  assistant: AiUiMessage,
  message: string,
): Promise<AgentRunResult> {
  assistant.status = 'error'
  assistant.error = message
  if (!assistant.content) assistant.content = message
  for (const call of assistant.toolCalls || []) {
    if (call.status === 'running') {
      call.status = 'error'
      call.error = message
      call.summary = '生成或执行中断'
    }
  }
  await options.updateMessage(assistant)
  return { status: 'error', error: message }
}

async function setCancelled(
  options: AgentRunOptions,
  assistant: AiUiMessage | undefined,
): Promise<AgentRunResult> {
  if (assistant) {
    assistant.status = 'cancelled'
    for (const call of assistant.toolCalls || []) {
      if (call.status === 'running') {
        call.status = 'cancelled'
        call.summary = '已停止生成'
      }
    }
    await options.updateMessage(assistant)
  }
  return { status: 'cancelled' }
}

async function runLoop(options: AgentRunOptions): Promise<AgentRunResult> {
  let assistant = options.assistant
  let modelCalls = 0
  let toolCalls = 0
  let invalidArgumentRounds = 0
  try {
    while (modelCalls < MAX_MODEL_CALLS) {
      if (options.signal.aborted) return setCancelled(options, assistant)
      if (!assistant) assistant = await appendAssistant(options)
      modelCalls += 1
      assistant.status = 'streaming'
      const handle = streamAiChat({
        requestId: generateAiId('chat'),
        accountId: options.accountId,
        messages: buildModelMessages(options.messages, assistant.id, options.toolsEnabled !== false),
        tools: options.toolsEnabled === false ? [] : options.registry.schemas(),
      })
      options.onStream?.(handle)
      const abortStream = () => {
        void handle.cancel().catch(() => undefined)
      }
      options.signal.addEventListener('abort', abortStream, { once: true })
      let streamError = ''
      const streamedCalls = new Map<number, AiToolCallView>()
      try {
        for await (const event of handle.events as AsyncIterable<AiStreamEvent>) {
          if (options.signal.aborted) break
          if (event.type === 'text') {
            assistant.content += event.delta
          } else if (event.type === 'tool_call_delta') {
            const views = assistant.toolCalls || (assistant.toolCalls = [])
            let call = streamedCalls.get(event.index)
            if (!call) {
              call = {
                id: `index:${event.index}`,
                name: '',
                arguments: '',
                status: 'running',
              }
              streamedCalls.set(event.index, call)
              views.push(call)
            }
            // 暂存 index 键，流结束后换成完整 id；id/name 与 arguments 都可能分片。
            if (event.id) call.id = call.id.startsWith('index:') ? event.id : call.id + event.id
            if (event.name) call.name += event.name
            if (event.arguments) call.arguments += event.arguments
          } else if (event.type === 'error') {
            streamError = event.message
            break
          } else if (event.type === 'done') {
            break
          }
          // usage 目前只表示本次调用已结束计费统计，UI 不展示。
        }
      } finally {
        options.signal.removeEventListener('abort', abortStream)
        options.onStream?.(null)
      }
      if (options.signal.aborted) return setCancelled(options, assistant)
      if (streamError) return setRunError(options, assistant, streamError)

      const indexed = (assistant.toolCalls || []).filter(call => call.id.startsWith('index:'))
      indexed.forEach((call, index) => {
        call.id = generateAiId(`call${index}`)
      })
      for (const call of assistant.toolCalls || []) {
        if (!call.id) call.id = generateAiId('call')
      }
      assistant.status = 'done'
      await options.updateMessage(assistant)
      const calls = assistant.toolCalls || []
      if (options.toolsEnabled === false && calls.length) {
        // 纯问答模型不应产生工具调用；即使它输出了类工具结构也不执行。
        for (const call of calls) {
          if (call.status === 'running') {
            call.status = 'cancelled'
            call.summary = '当前模型不支持工具调用，已忽略'
          }
        }
        await options.updateMessage(assistant)
        return { status: 'done' }
      }
      if (!calls.length) return { status: 'done' }

      let cursor = 0
      while (cursor < calls.length) {
        if (options.signal.aborted) return setCancelled(options, assistant)
        const batch: AnalyzedCall[] = []
        let write: AnalyzedCall | null = null
        while (cursor < calls.length) {
          if (toolCalls >= MAX_TOOL_CALLS) {
            return setRunError(options, assistant, '本轮工具调用已超过 16 次，请拆分问题后重试。')
          }
          const item = analyzeCall(options, calls[cursor])
          toolCalls += 1
          cursor += 1
          if (item.definition?.kind === 'write' && item.args && !item.failure) {
            write = item
            break
          }
          batch.push(item)
        }

        const results = await Promise.all(batch.map(async item => {
          if (item.failure) return item.failure
          return executeReadTool(item.definition!, item.args!, options)
        }))
        for (let index = 0; index < batch.length; index += 1) {
          if (options.signal.aborted) return setCancelled(options, assistant)
          await recordToolResult(options, assistant, batch[index], results[index])
        }
        const invalidInRound = batch.some(item => item.invalidArguments)
        if (invalidInRound && invalidArgumentRounds >= 1) {
          return setRunError(options, assistant, '工具参数连续两次不合法，请补充或调整问题后重试。')
        }
        if (invalidInRound) invalidArgumentRounds += 1

        if (write) {
          let prepared
          try {
            if (!write.definition!.prepare) throw new Error('写工具缺少确认预览生成器')
            prepared = await write.definition!.prepare(write.args!, toolContext(options))
          } catch (error) {
            await recordToolResult(
              options,
              assistant,
              write,
              failureResult('无法生成确认信息', asErrorMessage(error)),
            )
            continue
          }
          const pending = await options.createPending({
            id: generateAiId('pending'),
            conversationId: options.conversationId,
            tool: write.call.name,
            args: prepared.args,
            preview: prepared.preview,
          })
          write.call.status = 'awaiting_confirm'
          write.call.pendingActionId = pending.id
          write.call.summary = '等待用户确认'
          assistant.pendingActionId = pending.id
          // 同一模型响应中排在写操作后的调用本轮不执行，续跑上下文也不会携带它们。
          for (; cursor < calls.length; cursor += 1) {
            calls[cursor].status = 'error'
            calls[cursor].summary = '本轮一次只处理一个写操作，请在当前操作完成后重试'
          }
          await options.updateMessage(assistant)
          options.onPending(pending)
          return { status: 'awaiting_confirm', pendingActionId: pending.id }
        }
      }
      assistant = undefined
    }
    if (!assistant) assistant = await appendAssistant(options)
    return setRunError(options, assistant, '本轮模型调用已超过 8 次，请拆分问题后重试。')
  } catch (error) {
    if (options.signal.aborted) return setCancelled(options, assistant)
    return setRunError(options, assistant || newAssistant(options.conversationId), asErrorMessage(error))
  }
}

export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
  return runLoop(options)
}

function findPendingAssistant(options: AgentRunOptions, id: string): AiUiMessage | undefined {
  return [...options.messages].reverse().find(message =>
    message.toolCalls?.some(call => call.pendingActionId === id),
  )
}

export async function confirmAgentPending(
  options: AgentRunOptions,
  id: string,
): Promise<AgentRunResult> {
  const claimed = await options.claimPending(id)
  // null 表示已被其它点击领取或已进入终态，绝不能重复执行。
  if (!claimed) return { status: 'done' }
  options.onPending(claimed)
  const assistant = findPendingAssistant(options, id)
  const view = assistant?.toolCalls?.find(call => call.pendingActionId === id)
  if (view) view.status = 'executing'
  if (assistant) await options.updateMessage(assistant)

  let result: ToolResult
  const definition = options.registry.get(claimed.tool)
  try {
    if (!definition) throw new Error(`未注册的工具：${claimed.tool}`)
    // 用户在确认后、真正执行前点了停止/清空：不要产生新的副作用。
    if (options.signal.aborted) {
      result = failureResult('操作已取消', '用户已取消执行')
    } else {
      result = await definition.execute(claimed.args, toolContext(options, true))
    }
  } catch (error) {
    result = failureResult('写操作执行失败', asErrorMessage(error))
  }
  const brief = result.ok ? result.summary : result.error || result.summary
  const resolved = await options.resolvePending(id, result.ok ? 'done' : 'failed', brief)
  if (resolved) options.onPending(resolved)

  if (assistant && view) {
    const item: AnalyzedCall = {
      call: view,
      definition,
      args: claimed.args,
      invalidArguments: false,
    }
    await recordToolResult(options, assistant, item, result)
  }
  if (options.signal.aborted) return setCancelled(options, assistant)
  return runLoop({ ...options, assistant: undefined })
}

export async function cancelAgentPending(
  options: AgentRunOptions,
  id: string,
): Promise<AgentRunResult> {
  // Rust 只允许 pending → cancelled；已 claim 的动作返回 null，此处直接忽略。
  const cancelled = await options.resolvePending(id, 'cancelled', '用户已取消')
  if (!cancelled) return { status: 'done' }
  options.onPending(cancelled)
  const assistant = findPendingAssistant(options, id)
  const view = assistant?.toolCalls?.find(call => call.pendingActionId === id)
  if (assistant && view) {
    await recordToolResult(
      options,
      assistant,
      { call: view, args: cancelled.args, invalidArguments: false },
      failureResult('用户已取消', '用户已取消'),
    )
    view.status = 'cancelled'
    await options.updateMessage(assistant)
  }
  if (options.signal.aborted) return setCancelled(options, assistant)
  return runLoop({ ...options, assistant: undefined })
}
