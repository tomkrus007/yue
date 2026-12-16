/**
 * AI 消息的轻量 Markdown 解析。
 *
 * 这里只生成结构化节点，由 Vue 模板插值渲染，不生成 HTML 字符串，
 * 因此模型输出中的 HTML、脚本和事件属性都不会进入 DOM。
 */

export interface AiMarkdownTextNode {
  kind: 'text' | 'bold' | 'code'
  text: string
}

export interface AiMarkdownLinkNode {
  kind: 'link'
  text: string
  url: string
}

export type AiMarkdownInlineNode = AiMarkdownTextNode | AiMarkdownLinkNode

export interface AiMarkdownParagraph {
  kind: 'paragraph'
  lines: AiMarkdownInlineNode[][]
}

export interface AiMarkdownCodeBlock {
  kind: 'code'
  language: string
  text: string
}

export type AiMarkdownBlock = AiMarkdownParagraph | AiMarkdownCodeBlock

const INLINE_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s]+)/g
const MARKDOWN_LINK_PATTERN = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/
const TRAILING_URL_PUNCTUATION = /[.,!?;，。！？；：、]+$/

/** 解析行内代码、粗体和 HTTP(S) 链接；其它标记按普通文本保留。 */
function parseInline(line: string): AiMarkdownInlineNode[] {
  const nodes: AiMarkdownInlineNode[] = []
  let cursor = 0

  for (const match of line.matchAll(INLINE_PATTERN)) {
    const token = match[0]
    const index = match.index ?? 0
    if (index > cursor) {
      nodes.push({ kind: 'text', text: line.slice(cursor, index) })
    }

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push({ kind: 'code', text: token.slice(1, -1) })
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push({ kind: 'bold', text: token.slice(2, -2) })
    } else {
      const markdownLink = token.match(MARKDOWN_LINK_PATTERN)
      if (markdownLink) {
        nodes.push({ kind: 'link', text: markdownLink[1], url: markdownLink[2] })
      } else {
        const url = token.replace(TRAILING_URL_PUNCTUATION, '')
        nodes.push({ kind: 'link', text: url, url })
        const trailing = token.slice(url.length)
        if (trailing) nodes.push({ kind: 'text', text: trailing })
      }
    }
    cursor = index + token.length
  }

  if (cursor < line.length) {
    nodes.push({ kind: 'text', text: line.slice(cursor) })
  }
  return nodes.length ? nodes : [{ kind: 'text', text: '' }]
}

/** 支持三反引号代码块、段落换行以及少量行内语法。 */
export function parseAiMarkdown(source: string): AiMarkdownBlock[] {
  const blocks: AiMarkdownBlock[] = []
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let paragraph: string[] = []

  const flushParagraph = () => {
    if (!paragraph.length) return
    blocks.push({ kind: 'paragraph', lines: paragraph.map(parseInline) })
    paragraph = []
  }

  let index = 0
  while (index < lines.length) {
    const fence = lines[index].match(/^\s*```(.*)$/)
    if (!fence) {
      if (!lines[index].trim()) {
        flushParagraph()
      } else {
        paragraph.push(lines[index])
      }
      index += 1
      continue
    }

    flushParagraph()
    const language = fence[1].trim()
    const code: string[] = []
    index += 1
    while (index < lines.length && !/^\s*```/.test(lines[index])) {
      code.push(lines[index])
      index += 1
    }
    if (index < lines.length) index += 1
    blocks.push({ kind: 'code', language, text: code.join('\n') })
  }

  flushParagraph()
  return blocks
}
