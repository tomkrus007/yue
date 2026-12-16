import { panItemToDiskFile, searchDiskIndex, type PanDiskItem } from '../../disk-pan'
import type { ToolRegistry, ToolResult } from '../types'

type DiskSearchType = 'name' | 'content' | 'both'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clampLimit(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 8
  return Math.max(1, Math.min(20, Math.floor(parsed)))
}

function isoTime(value: unknown): string | null {
  const time = Number(value)
  if (!Number.isFinite(time) || time <= 0) return null
  return new Date(time).toISOString()
}

/** T3 实现：云盘工具。 */
export function registerDiskTools(registry: ToolRegistry): void {
  registry.register({
    name: 'search_disk',
    kind: 'read',
    description: '搜索云盘索引中的文件名与全文片段，只返回元数据和命中片段，不读取文件正文。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '文件名或正文关键词' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 8 },
        type: { type: 'string', enum: ['name', 'content', 'both'], default: 'both' },
        dir_path: { type: 'string', description: '可选，限定搜索的目录路径或目录 ID' },
      },
      required: ['query'],
    },
    execute: async (args, ctx): Promise<ToolResult> => {
      const query = String(args.query ?? '').trim()
      if (!query) return { ok: false, summary: '云盘搜索失败：关键词不能为空', error: '请提供 query' }
      const rawType = String(args.type ?? 'both')
      const searchType: DiskSearchType = ['name', 'content', 'both'].includes(rawType)
        ? rawType as DiskSearchType
        : 'both'
      const limit = clampLimit(args.limit)
      const dirPath = String(args.dir_path ?? '').trim() || undefined
      const wantName = searchType === 'name' || searchType === 'both'
      const wantContent = (searchType === 'content' || searchType === 'both') && query.length >= 2
      if (!wantName && !wantContent) {
        return {
          ok: true,
          summary: '全文检索至少需要 2 个字符；请补充关键词，或改用文件名搜索。',
          data: { query, type: searchType, count: 0, results: [] },
        }
      }
      try {
        const requests: Array<Promise<{ match: 'name' | 'content'; items: PanDiskItem[] }>> = []
        if (wantName) {
          requests.push(searchDiskIndex(query, { limit, type: 1, dirPath }, ctx.signal)
            .then(result => ({ match: 'name' as const, items: result.items })))
        }
        if (wantContent) {
          requests.push(searchDiskIndex(query, { limit, type: 2, dirPath }, ctx.signal)
            .then(result => ({ match: 'content' as const, items: result.items })))
        }
        const settled = await Promise.allSettled(requests)
        const merged = new Map<string, PanDiskItem>()
        const failures: string[] = []
        settled.forEach((result, index) => {
          if (result.status === 'rejected') {
            failures.push(`${index === 0 && wantName ? '文件名' : '全文'}搜索失败：${errorText(result.reason)}`)
            return
          }
          for (const item of result.value.items) {
            const existing = merged.get(item.id)
            if (existing) {
              if (result.value.match === 'content' && item.content) {
                merged.set(item.id, { ...existing, content: item.content })
              }
            } else {
              merged.set(item.id, { ...item })
            }
          }
        })
        const items = [...merged.values()].slice(0, limit)
        if (!items.length && failures.length) {
          return {
            ok: false,
            summary: `云盘搜索失败：${failures.join('；')}`.slice(0, 500),
            error: failures.join('；'),
          }
        }
        const shortQueryNotice = searchType === 'both' && query.length < 2
          ? '关键词不足 2 个字符，本次仅查文件名。'
          : ''
        return {
          ok: failures.length === 0,
          summary: `${items.length ? `找到 ${items.length} 条云盘索引结果。` : '云盘索引无匹配结果。'}仅返回索引元数据与全文片段，不读取文件正文；updatedAt 统一为 ISO 时间。${shortQueryNotice}${failures.join('；')}`.slice(0, 500),
          data: {
            query,
            type: searchType,
            count: items.length,
            results: items.map(item => ({
              id: item.id,
              name: item.name,
              type: item.type,
              path: item.path || '',
              size: Number(item.size) || 0,
              updatedAt: isoTime(item.updatedAt),
              snippet: String(item.content || '').slice(0, 300) || undefined,
            })),
          },
          refs: items.map(item => {
            const file = panItemToDiskFile(item)
            return { label: file.name, action: { kind: 'disk', file } }
          }),
          error: failures.length ? failures.join('；') : undefined,
        }
      } catch (error) {
        const message = errorText(error)
        return {
          ok: false,
          summary: `云盘搜索失败：${message}。请检查 pan-index 服务是否可达。`.slice(0, 500),
          error: message,
        }
      }
    },
  })
}
