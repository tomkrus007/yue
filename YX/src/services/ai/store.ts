/** AI 本地存储命令封装；所有参数均遵循 Rust 命令的 camelCase 契约。 */
import { invoke } from '@tauri-apps/api/core'
import type {
  AiConversation,
  AiMessageStatus,
  AiRole,
  AiToolCallView,
  PendingAction,
  PendingActionPreview,
  PendingActionStatus,
} from './types'

export interface AiStoredMessage {
  id: string
  conversationId: string
  role: AiRole
  content: string
  /** Rust 旧数据可能直接返回 JSON 值，读取时统一归一成 JSON 字符串。 */
  toolCalls?: string | null
  toolCallId?: string | null
  toolName?: string | null
  status?: AiMessageStatus
  createdAt: number
}

/** Rust 返回的原始消息：toolCalls 可能是数组，也可能被旧数据存成字符串。 */
type RawStoredMessage = Omit<AiStoredMessage, 'toolCalls'> & { toolCalls?: unknown }

export interface AiMessageInput {
  id: string
  role: AiRole
  content: string
  /** 传数组（不要先 JSON.stringify）：Rust 负责序列化后入库。 */
  toolCalls?: AiToolCallView[] | null
  toolCallId?: string | null
  toolName?: string | null
  status?: AiMessageStatus
  createdAt?: number
}

export interface AiMessagePatch {
  content?: string
  /** 传数组；null 表示清空；undefined 表示不改。 */
  toolCalls?: AiToolCallView[] | null
  status?: AiMessageStatus
  toolCallId?: string | null
  toolName?: string | null
}

export interface AiPendingActionInput {
  id?: string
  conversationId: string
  tool: string
  args: Record<string, unknown>
  preview: PendingActionPreview
}

function parseJsonValue<T>(value: T | string): T | string {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value) as T
  } catch {
    return value
  }
}

function normalizeMessage(message: RawStoredMessage): AiStoredMessage {
  const rawCalls = message.toolCalls
  let toolCalls: string | null | undefined = rawCalls as string | null | undefined
  if (rawCalls != null && typeof rawCalls !== 'string') {
    try {
      toolCalls = JSON.stringify(rawCalls)
    } catch {
      toolCalls = null
    }
  }
  return { ...message, toolCalls } as AiStoredMessage
}

function normalizePending(action: PendingAction): PendingAction {
  const raw = action as PendingAction & { args: unknown; preview: unknown }
  const parsedArgs = parseJsonValue(raw.args)
  const parsedPreview = parseJsonValue(raw.preview)
  return {
    ...action,
    args:
      parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)
        ? (parsedArgs as Record<string, unknown>)
        : {},
    preview: parsedPreview as PendingActionPreview,
  }
}

export async function listAiConversations(accountId: string): Promise<AiConversation[]> {
  return invoke<AiConversation[]>('ai_conv_list', { accountId })
}

export async function createAiConversation(
  accountId: string,
  title: string,
): Promise<AiConversation> {
  return invoke<AiConversation>('ai_conv_create', { accountId, title })
}

export async function renameAiConversation(
  accountId: string,
  id: string,
  title: string,
): Promise<void> {
  await invoke<void>('ai_conv_rename', { accountId, id, title })
}

export async function deleteAiConversation(accountId: string, id: string): Promise<void> {
  await invoke<void>('ai_conv_delete', { accountId, id })
}

export async function clearAiConversations(accountId: string): Promise<void> {
  await invoke<void>('ai_conv_clear', { accountId })
}

export async function listAiMessages(
  accountId: string,
  conversationId: string,
): Promise<AiStoredMessage[]> {
  const rows = await invoke<RawStoredMessage[]>('ai_msg_list', { accountId, conversationId })
  return rows.map(normalizeMessage)
}

export async function appendAiMessage(
  accountId: string,
  conversationId: string,
  message: AiMessageInput,
): Promise<AiStoredMessage> {
  const row = await invoke<RawStoredMessage>('ai_msg_append', {
    accountId,
    conversationId,
    message,
  })
  return normalizeMessage(row)
}

export async function updateAiMessage(
  accountId: string,
  id: string,
  patch: AiMessagePatch,
): Promise<void> {
  await invoke<void>('ai_msg_update', { accountId, id, patch })
}

export async function createAiPendingAction(
  accountId: string,
  action: AiPendingActionInput,
): Promise<PendingAction> {
  const row = await invoke<PendingAction>('ai_pending_create', { accountId, action })
  return normalizePending(row)
}

export async function listAiPendingActions(
  accountId: string,
  conversationId: string,
): Promise<PendingAction[]> {
  const rows = await invoke<PendingAction[]>('ai_pending_list', {
    accountId,
    conversationId,
  })
  return rows.map(normalizePending)
}

export async function claimAiPendingAction(
  accountId: string,
  id: string,
): Promise<PendingAction | null> {
  const row = await invoke<PendingAction | null>('ai_pending_claim', { accountId, id })
  return row ? normalizePending(row) : null
}

export async function resolveAiPendingAction(
  accountId: string,
  id: string,
  status: Extract<PendingActionStatus, 'done' | 'failed' | 'cancelled'>,
  result?: string,
): Promise<PendingAction | null> {
  const row = await invoke<PendingAction | null>('ai_pending_resolve', {
    accountId,
    id,
    status,
    result,
  })
  return row ? normalizePending(row) : null
}
