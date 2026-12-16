/**
 * AI 模型接入（契约桩，T2 实现）。
 * 所有模型 HTTP 都由 Rust 代理；这里只做 invoke 封装与 Channel → 异步流转换。
 */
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

export function generateAiId(_prefix = 'ai'): string {
  throw new Error('AI provider 尚未实现')
}

export async function getAiProvider(_accountId: string): Promise<AiProviderView> {
  throw new Error('AI provider 尚未实现')
}

export async function saveAiProvider(
  _accountId: string,
  _input: AiProviderInput,
  _apiKey?: string,
  _clearKey?: boolean,
): Promise<AiProviderView> {
  throw new Error('AI provider 尚未实现')
}

export async function testAiProvider(_accountId: string): Promise<AiProviderTestResult> {
  throw new Error('AI provider 尚未实现')
}

export async function clearAiAccountData(_accountId: string): Promise<void> {
  throw new Error('AI provider 尚未实现')
}

export function streamAiChat(_req: AiChatRequest): AiStreamHandle {
  throw new Error('AI provider 尚未实现')
}
