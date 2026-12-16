/**
 * AI 模型接入。所有模型 HTTP 都由 Rust 代理，这里只做 invoke 封装与
 * Channel → 异步流转换，API Key 不进入前端状态。
 */
import { Channel, invoke } from '@tauri-apps/api/core'
import type {
  AiChatRequest,
  AiProviderInput,
  AiProviderTestResult,
  AiProviderView,
  AiStreamEvent,
} from './types'

export interface AiStreamHandle {
  events: AsyncIterable<AiStreamEvent>
  cancel(): Promise<void>
}

export function generateAiId(prefix = 'ai'): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return `${prefix}_${uuid}`
  const random = Math.random().toString(36).slice(2, 12)
  return `${prefix}_${Date.now().toString(36)}_${random}`
}

export async function getAiProvider(accountId: string): Promise<AiProviderView> {
  return invoke<AiProviderView>('ai_provider_get', { accountId })
}

export async function saveAiProvider(
  accountId: string,
  input: AiProviderInput,
  apiKey?: string,
  clearKey?: boolean,
): Promise<AiProviderView> {
  return invoke<AiProviderView>('ai_provider_save', {
    accountId,
    input,
    apiKey,
    clearKey,
  })
}

export async function testAiProvider(accountId: string): Promise<AiProviderTestResult> {
  return invoke<AiProviderTestResult>('ai_provider_test', { accountId })
}

export async function clearAiAccountData(accountId: string): Promise<void> {
  await invoke<void>('ai_conv_clear', { accountId })
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export function streamAiChat(req: AiChatRequest): AiStreamHandle {
  const channel = new Channel<AiStreamEvent>()
  const queue: AiStreamEvent[] = []
  let waiting: (() => void) | null = null
  let ended = false
  let cancelled = false

  const wake = () => {
    const notify = waiting
    waiting = null
    notify?.()
  }
  const finish = () => {
    if (ended) return
    ended = true
    wake()
  }

  channel.onmessage = event => {
    if (ended || cancelled) return
    queue.push(event)
    if (event.type === 'done' || event.type === 'error') ended = true
    wake()
  }

  const invocation = Promise.resolve().then(() => invoke<void>('ai_chat_stream', {
    requestId: req.requestId,
    accountId: req.accountId,
    messages: req.messages,
    tools: req.tools,
    onEvent: channel,
  }))
  void invocation.then(finish).catch(error => {
    if (cancelled) {
      finish()
      return
    }
    // invoke 自身的失败也必须进入同一条事件流，调用方无需再维护一套异常协议。
    queue.push({ type: 'error', message: errorMessage(error) })
    finish()
  })

  const events: AsyncIterable<AiStreamEvent> = {
    [Symbol.asyncIterator](): AsyncIterator<AiStreamEvent> {
      return {
        async next(): Promise<IteratorResult<AiStreamEvent>> {
          while (!queue.length && !ended && !cancelled) {
            await new Promise<void>(resolve => {
              waiting = resolve
            })
          }
          const event = queue.shift()
          if (event) return { value: event, done: false }
          return { value: undefined, done: true }
        },
        async return(): Promise<IteratorResult<AiStreamEvent>> {
          finish()
          return { value: undefined, done: true }
        },
      }
    },
  }

  return {
    events,
    async cancel(): Promise<void> {
      if (cancelled) return
      cancelled = true
      finish()
      try {
        await invoke<void>('ai_cancel', { requestId: req.requestId })
      } finally {
        // cancel 的 invoke 失败由 Agent 的取消状态呈现，不能重新唤醒事件流。
        finish()
      }
    },
  }
}
