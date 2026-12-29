/**
 * 写信窗口的 HTML 正文工具。
 *
 * 富文本编辑器直接产出 HTML；草稿、待发送、SMTP 都用同一份 HTML 源码，由 Rust
 * 侧再生成 `text/plain` 备选正文。引用别人的邮件时必须先净化：邮件 HTML 来自
 * 外部，脚本、表单、`javascript:` 链接都要挡掉，只保留排版相关标签。
 */

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DIV',
  'DL',
  'DT',
  'DD',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
])

/** 引用邮件时允许保留的标签（排版为主，脚本/表单/媒体一律丢弃）。 */
const ALLOWED_TAGS = new Set([
  'A',
  'ADDRESS',
  'B',
  'BIG',
  'BLOCKQUOTE',
  'BR',
  'CAPTION',
  'CENTER',
  'CITE',
  'CODE',
  'COL',
  'COLGROUP',
  'DD',
  'DEL',
  'DIV',
  'DL',
  'DT',
  'EM',
  'FONT',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HR',
  'I',
  'INS',
  'LI',
  'OL',
  'P',
  'PRE',
  'Q',
  'S',
  'SMALL',
  'SPAN',
  'STRIKE',
  'STRONG',
  'SUB',
  'SUP',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'U',
  'UL',
])

const DROP_TAGS = new Set([
  'BASE',
  'BUTTON',
  'EMBED',
  'FORM',
  'HEAD',
  'IFRAME',
  'INPUT',
  'LINK',
  'MATH',
  'META',
  'NOSCRIPT',
  'OBJECT',
  'OPTION',
  'SCRIPT',
  'SELECT',
  'STYLE',
  'SVG',
  'TEXTAREA',
  'TITLE',
  'VIDEO',
  'AUDIO',
])

const ALLOWED_ATTRS = new Set([
  'align',
  'alt',
  'bgcolor',
  'border',
  'cellpadding',
  'cellspacing',
  'color',
  'colspan',
  'dir',
  'face',
  'height',
  'href',
  'lang',
  'rowspan',
  'size',
  'span',
  'start',
  'style',
  'title',
  'type',
  'valign',
  'width',
])

/** 编辑器里出现这些样式会把正文定死/盖住工具栏，直接去掉。 */
const UNSAFE_STYLE = /(position\s*:|top\s*:|left\s*:|right\s*:|bottom\s*:|z-index\s*:|behavior\s*:|-moz-binding|expression\s*\(|url\s*\()/i

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 纯文本转 HTML：只转义并保留换行，不解析任何标签。 */
export function textToHtml(text: string): string {
  return escapeHtml(text).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>')
}

/** HTML 取纯文本：判断「正文是否只剩签名」、生成引用抬头时用。 */
export function htmlToText(html: string): string {
  if (!html) return ''
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return html
  }
  let out = ''
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue ?? ''
        continue
      }
      if (!(child instanceof HTMLElement)) continue
      const tag = child.tagName
      if (DROP_TAGS.has(tag)) continue
      if (tag === 'BR') {
        out += '\n'
        continue
      }
      const block = BLOCK_TAGS.has(tag)
      if (block && out && !out.endsWith('\n')) out += '\n'
      walk(child)
      if (block && out && !out.endsWith('\n')) out += '\n'
    }
  }
  walk(doc.body)
  return out.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

function filterStyle(style: string): string {
  return style
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item && !UNSAFE_STYLE.test(item))
    .join('; ')
}

/**
 * 净化签名 HTML。
 *
 * 签名由用户自己编辑，允许保留图片（粘贴/拖入的 `data:` 图片和 http(s) 图片），
 * 但脚本、表单、iframe、事件属性仍然挡掉。图片只认位图，SVG 等可执行内容丢弃。
 */
export function sanitizeSignatureHtml(html: string): string {
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(String(html), 'text/html')
  } catch {
    return textToHtml(String(html))
  }
  const out = document.createElement('div')
  const allowed = new Set([...ALLOWED_TAGS, 'IMG'])

  const walk = (node: Node, parent: HTMLElement) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        parent.appendChild(document.createTextNode(child.nodeValue ?? ''))
        continue
      }
      if (!(child instanceof HTMLElement)) continue
      const tag = child.tagName
      if (DROP_TAGS.has(tag)) continue
      if (!allowed.has(tag)) {
        walk(child, parent)
        continue
      }
      if (tag === 'IMG') {
        const src = (child.getAttribute('src') ?? '').trim()
        if (!/^(?:data:image\/(?:png|jpe?g|gif|webp|bmp);base64,|https?:\/\/)/i.test(src)) continue
        const img = document.createElement('img')
        img.setAttribute('src', src)
        const alt = (child.getAttribute('alt') ?? '').trim()
        if (alt) img.setAttribute('alt', alt)
        const width = (child.getAttribute('width') ?? '').trim()
        if (/^\d+$/.test(width)) img.setAttribute('width', width)
        const height = (child.getAttribute('height') ?? '').trim()
        if (/^\d+$/.test(height)) img.setAttribute('height', height)
        const style = filterStyle(child.getAttribute('style') ?? '')
        if (style) img.setAttribute('style', style)
        parent.appendChild(img)
        continue
      }
      const safe = document.createElement(tag.toLowerCase())
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        if (!ALLOWED_ATTRS.has(name)) continue
        if (name === 'style') {
          const style = filterStyle(attr.value)
          if (style) safe.setAttribute('style', style)
          continue
        }
        if (name === 'href') {
          const href = attr.value.trim()
          if (!/^(https?:|mailto:)/i.test(href)) continue
          safe.setAttribute('href', href)
          safe.setAttribute('target', '_blank')
          safe.setAttribute('rel', 'noopener noreferrer')
          continue
        }
        safe.setAttribute(name, attr.value)
      }
      walk(child, safe)
      parent.appendChild(safe)
    }
  }

  walk(doc.body, out)
  return out.innerHTML
}

export interface SanitizeMailHtmlOptions {
  /**
   * 保留正文里的内嵌位图（`data:image/...;base64,...`）。
   *
   * 转发邮件时开启：读信页已把 `cid:` 内嵌图片转成 data URL，丢掉就看不到原图；
   * 远程 `http(s)` 图片仍然不保留，避免转发时加载追踪像素。
   */
  keepInlineImages?: boolean
}

/** 可与 Rust 发送侧 `decode_data_image` 对应的内嵌位图 data URL。 */
const INLINE_DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i

/**
 * 净化引用邮件的 HTML。
 *
 * 只保留排版标签和安全的行内样式；链接限定 http/https/mailto。脚本、表单、
 * iframe 整个丢弃，未知标签保留子节点。远程图片不随引用加载（和读信页一样，
 * 避免远程追踪像素），只保留 alt 文本占位；需要时可通过 `keepInlineImages`
 * 保留已内嵌的 data URL 图片。
 */
export function sanitizeMailHtml(
  html: string,
  options: SanitizeMailHtmlOptions = {},
): string {
  const keepInlineImages = options.keepInlineImages === true
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(String(html), 'text/html')
  } catch {
    return textToHtml(String(html))
  }
  const out = document.createElement('div')

  const walk = (node: Node, parent: HTMLElement) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        parent.appendChild(document.createTextNode(child.nodeValue ?? ''))
        continue
      }
      if (!(child instanceof HTMLElement)) continue
      const tag = child.tagName
      if (DROP_TAGS.has(tag)) continue
      if (tag === 'IMG') {
        const src = (child.getAttribute('src') ?? '').trim()
        if (keepInlineImages && INLINE_DATA_IMAGE.test(src)) {
          const img = document.createElement('img')
          img.setAttribute('src', src)
          const alt = (child.getAttribute('alt') ?? '').trim()
          if (alt) img.setAttribute('alt', alt)
          for (const attr of ['width', 'height'] as const) {
            const value = (child.getAttribute(attr) ?? '').trim()
            if (/^\d+(?:%|px)?$/i.test(value)) img.setAttribute(attr, value)
          }
          const style = filterStyle(child.getAttribute('style') ?? '')
          if (style) img.setAttribute('style', style)
          parent.appendChild(img)
          continue
        }
        const alt = (child.getAttribute('alt') ?? '').trim()
        if (alt) parent.appendChild(document.createTextNode(`[${alt}]`))
        continue
      }
      if (!ALLOWED_TAGS.has(tag)) {
        walk(child, parent)
        continue
      }
      const safe = document.createElement(tag.toLowerCase())
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        if (!ALLOWED_ATTRS.has(name)) continue
        if (name === 'style') {
          const style = filterStyle(attr.value)
          if (style) safe.setAttribute('style', style)
          continue
        }
        if (name === 'href') {
          const href = attr.value.trim()
          if (!/^(https?:|mailto:)/i.test(href)) continue
          safe.setAttribute('href', href)
          safe.setAttribute('target', '_blank')
          safe.setAttribute('rel', 'noopener noreferrer')
          continue
        }
        safe.setAttribute(name, attr.value)
      }
      walk(child, safe)
      parent.appendChild(safe)
    }
  }

  walk(doc.body, out)
  return out.innerHTML
}
