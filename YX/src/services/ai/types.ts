/**
 * AI 助手跨模块契约（P0 + P1）。
 *
 * 本文件是前端各层（provider / agent / tools / store / UI）共享的唯一类型来源，
 * 子任务不要修改；需要扩展时由主 Agent 统一更新。
 */
import type { SearchAction } from '../global-search'

/* ------------------------------ 模型消息 ------------------------------ */

export type AiRole = 'system' | 'user' | 'assistant' | 'tool'

export interface AiToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

/** 发给 OpenAI 兼容接口的消息体。 */
export interface AiChatMessage {
  role: AiRole
  content: string | null
  tool_calls?: AiToolCall[]
  tool_call_id?: string
  name?: string
}

export interface AiToolSchema {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/* ------------------------------ 工具信封 ------------------------------ */

/** 深链引用：直接复用全局搜索的动作结构，UI 点击后交给 App.openSearchItem。 */
export interface SearchRef {
  label: string
  action: SearchAction
}

export interface ToolResult<T = unknown> {
  ok: boolean
  /** 给模型看的简短结论，不超过 500 字 */
  summary: string
  /** 已裁剪的结构化数据（单条结果控制在 ~4KB） */
  data?: T
  /** 给界面渲染的深链引用，模型不可伪造 */
  refs?: SearchRef[]
  /** 失败时的可行动说明 */
  error?: string
}

/* ------------------------------ 写操作确认 ------------------------------ */

export interface PendingActionPreviewField {
  label: string
  value: string
}

export interface PendingActionPreview {
  title: string
  fields: PendingActionPreviewField[]
  risk: 'normal' | 'high'
}

export type PendingActionStatus =
  | 'pending'
  | 'executing'
  | 'cancelled'
  | 'done'
  | 'failed'

export interface PendingAction {
  id: string
  accountId: string
  conversationId: string
  tool: string
  args: Record<string, unknown>
  preview: PendingActionPreview
  status: PendingActionStatus
  result: string | null
  createdAt: number
  resolvedAt: number | null
}

export interface AiToolContext {
  accountId: string
  conversationId: string
  /** true 仅在用户确认后重新调用写工具时传入 */
  confirmed?: boolean
  signal?: AbortSignal
}

export interface PreparedPendingAction {
  /** 规范化后的参数（校验/补全后的值，用于持久化和执行） */
  args: Record<string, unknown>
  preview: PendingActionPreview
}

export type AiToolKind = 'read' | 'write'

export interface ToolDefinition {
  name: string
  description: string
  /** JSON Schema：type 为 object，包含 properties 与 required */
  parameters: Record<string, unknown>
  kind: AiToolKind
  /** 写工具：校验参数并生成确认卡片（无副作用）；参数不合法时 throw Error */
  prepare?: (
    args: Record<string, unknown>,
    ctx: AiToolContext,
  ) => Promise<PreparedPendingAction>
  /** 读工具直接执行；写工具仅在确认后调用，ctx.confirmed === true */
  execute: (
    args: Record<string, unknown>,
    ctx: AiToolContext,
  ) => Promise<ToolResult>
}

export interface ToolRegistry {
  register(def: ToolDefinition): void
  get(name: string): ToolDefinition | undefined
  list(): ToolDefinition[]
  schemas(): AiToolSchema[]
}

/* ------------------------------ 流式协议 ------------------------------ */

export type AiStreamEvent =
  | { type: 'text'; delta: string }
  | {
      type: 'tool_call_delta'
      index: number
      id?: string
      name?: string
      arguments?: string
    }
  | {
      type: 'usage'
      prompt_tokens?: number
      completion_tokens?: number
      total_tokens?: number
    }
  | { type: 'done'; finish_reason?: string }
  | { type: 'error'; message: string; retryable?: boolean }

export interface AiChatRequest {
  requestId: string
  accountId: string
  messages: AiChatMessage[]
  tools: AiToolSchema[]
}

/* ------------------------------ Provider ------------------------------ */

export interface AiProviderView {
  accountId: string
  provider: string
  baseUrl: string
  model: string
  enabled: boolean
  hasKey: boolean
  /** 已保存 Key 的末 4 位，未保存为空串 */
  keyTail: string
  temperature: number | null
  maxTokens: number | null
  /** 最近一次「测试连接」探测结果；null 表示未探测。 */
  supportsTools: boolean | null
  updatedAt: number
}

export interface AiProviderInput {
  provider: string
  baseUrl: string
  model: string
  enabled: boolean
  temperature?: number | null
  maxTokens?: number | null
}

export interface AiProviderTestResult {
  ok: boolean
  message: string
  models: string[]
  toolsSupported: boolean | null
}

export interface AiProviderPreset {
  id: string
  label: string
  baseUrl: string
  needsKey: boolean
  models: string[]
}

export const AI_PROVIDERS: AiProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    needsKey: true,
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'qwen',
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode',
    needsKey: true,
    models: ['qwen-plus', 'qwen-max'],
  },
  {
    id: 'moonshot',
    label: 'Moonshot',
    baseUrl: 'https://api.moonshot.cn',
    needsKey: true,
    models: ['moonshot-v1-8k'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com',
    needsKey: true,
    models: ['gpt-4o-mini'],
  },
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    baseUrl: 'http://localhost:11434',
    needsKey: false,
    models: ['qwen2.5'],
  },
  {
    id: 'custom',
    label: '自定义',
    baseUrl: '',
    needsKey: true,
    models: [],
  },
]

/* ------------------------------ 会话与 UI ------------------------------ */

export interface AiConversation {
  id: string
  accountId: string
  title: string
  createdAt: number
  updatedAt: number
}

export type AiMessageStatus = 'streaming' | 'done' | 'cancelled' | 'error'

export type AiToolCallStatus =
  | 'running'
  | 'done'
  | 'error'
  | 'awaiting_confirm'
  | 'executing'
  | 'cancelled'

/** UI 层工具卡片状态（由 agent/store 维护并持久化在 assistant 消息上）。 */
export interface AiToolCallView {
  id: string
  name: string
  arguments: string
  status: AiToolCallStatus
  summary?: string
  error?: string
  refs?: SearchRef[]
  pendingActionId?: string
}

/** 前端展示的一条消息。工具结果折叠进 assistant.toolCalls，不单独展示 tool 气泡。 */
export interface AiUiMessage {
  id: string
  conversationId: string
  role: AiRole
  content: string
  status: AiMessageStatus
  createdAt: number
  toolCalls?: AiToolCallView[]
  /** role === 'tool' 时对应 assistant tool_call 的 id */
  toolCallId?: string
  toolName?: string
  toolSummary?: string
  refs?: SearchRef[]
  /** 助手等待用户确认的待确认动作 id */
  pendingActionId?: string
  error?: string
}
