/**
 * 读信正文的渲染准备。
 *
 * 邮件 HTML 来自外部，不能直接当页面渲染：这里先净化（去掉脚本、事件属性、
 * 会加载别的文档的标签），再追加一段链接桥脚本，最后交给读信 iframe。
 *
 * iframe 只开 `allow-scripts`、不开 `allow-same-origin`：邮件内容拿不到宿主页面
 * 的 DOM（不透明源），但链接点击/右键必须回到宿主处理——应用内导航会被 CSP
 * 挡掉，`target=_blank` 在沙箱里也不生效——所以由桥脚本 postMessage 出来。
 */

import { escapeHtml, textToHtml } from './mailHtml'
import { splitTextLinks } from './im/autolink'

/** 整体丢弃的标签：能执行代码、加载别的文档或改掉整篇文档的都不要。 */
const DROP_TAGS = new Set([
  'APPLET',
  'BASE',
  'EMBED',
  'FRAME',
  'FRAMESET',
  'IFRAME',
  'LINK',
  'META',
  'OBJECT',
  'SCRIPT',
  'TEMPLATE',
])

const UNSAFE_URL = /^\s*(?:javascript|vbscript|data:text\/html)/i

/** 宿主用来校验消息来源的字段；正文里同一份 token 只注入一次。 */
export const MAIL_LINK_SOURCE = 'yx-mail'

export type MailLinkMessage = {
  source?: string
  token?: string
  action?: string
  href?: string
  x?: number
  y?: number
}

/**
 * 链接桥脚本。脚本正文必须保持稳定：打包版里 Tauri 会给 `script-src` 追加产物 JS
 * 的 sha256，导致 `'unsafe-inline'` 失效，这段内联脚本只能靠
 * `tauri.conf.json` 中登记的同内容 sha256 放行。改动脚本文字后必须同步重算哈希
 * （`printf %s "$script" | openssl dgst -sha256 -binary | base64`）。
 */
function linkBridge(): string {
  return `(function () {
  var token = '';
  if (document.body) token = document.body.getAttribute('data-yx-mail-token') || '';
  function anchorOf(node) {
    while (node && node.nodeType === 1) {
      var tag = node.tagName ? node.tagName.toUpperCase() : '';
      if ((tag === 'A' || tag === 'AREA') &&
          (node.hasAttribute('href') || node.hasAttribute('xlink:href'))) return node;
      node = node.parentNode;
    }
    return null;
  }
  function hrefOf(node) {
    var anchor = anchorOf(node);
    if (!anchor) return '';
    var href = anchor.getAttribute('href');
    if (href == null) href = anchor.getAttribute('xlink:href');
    return (href || '').trim();
  }
  function send(payload) {
    payload.source = '${MAIL_LINK_SOURCE}';
    payload.token = token;
    try { parent.postMessage(payload, '*'); } catch (error) {}
  }
  document.addEventListener('click', function (event) {
    var href = hrefOf(event.target);
    if (!href || href.charAt(0) === '#') return;
    event.preventDefault();
    event.stopPropagation();
    var selection = document.getSelection();
    if (selection && !selection.isCollapsed) return;
    send({ action: 'open', href: href });
  }, true);
  document.addEventListener('auxclick', function (event) {
    if (event.button !== 1) return;
    var href = hrefOf(event.target);
    if (!href || href.charAt(0) === '#') return;
    event.preventDefault();
    send({ action: 'open', href: href });
  }, true);
  document.addEventListener('contextmenu', function (event) {
    var href = hrefOf(event.target);
    if (!/^(https?:|mailto:)/i.test(href)) return;
    event.preventDefault();
    send({ action: 'menu', href: href, x: event.clientX, y: event.clientY });
  }, true);
})();`
}

/** 不把文字再包成链接的容器：已有链接、脚本、样式和表单文本。 */
const NO_LINKIFY_TAGS = new Set(['A', 'SCRIPT', 'STYLE', 'TEXTAREA', 'TITLE', 'OPTION'])

/**
 * 把正文里裸露的 URL 文本转成 `<a>`（很多通知邮件只写网址不给 href）。
 *
 * 只改文本节点，已有链接和标签结构不动；点这些新锚点仍由链接桥统一回传宿主。
 */
function linkifyTextNodes(doc: Document): void {
  if (!doc.body) return
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text)
  for (const node of textNodes) {
    const parent = node.parentElement
    if (!parent) continue
    let ancestor: Element | null = parent
    let skip = false
    while (ancestor) {
      if (NO_LINKIFY_TAGS.has(ancestor.tagName.toUpperCase())) {
        skip = true
        break
      }
      ancestor = ancestor.parentElement
    }
    if (skip) continue
    const segments = splitTextLinks(node.nodeValue ?? '')
    if (!segments.some((segment) => segment.href)) continue
    const fragment = doc.createDocumentFragment()
    for (const segment of segments) {
      if (!segment.href) {
        fragment.appendChild(doc.createTextNode(segment.text))
        continue
      }
      const anchor = doc.createElement('a')
      anchor.setAttribute('href', segment.href)
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noopener noreferrer')
      anchor.textContent = segment.text
      fragment.appendChild(anchor)
    }
    node.parentNode?.replaceChild(fragment, node)
  }
}

/** 去掉正文里能执行的东西；排版标签、`<style>` 和内嵌图片都保留，尽量不改观感。 */
function stripUnsafe(doc: Document) {
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    if (DROP_TAGS.has(element.tagName.toUpperCase())) {
      element.remove()
      continue
    }
    for (const attr of Array.from(element.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on') || name === 'srcdoc') {
        element.removeAttribute(attr.name)
        continue
      }
      if (
        (name === 'href' ||
          name === 'src' ||
          name === 'action' ||
          name === 'formaction' ||
          name === 'xlink:href') &&
        UNSAFE_URL.test(attr.value)
      ) {
        element.removeAttribute(attr.name)
      }
    }
  }
}

/**
 * 准备读信正文：净化外部邮件 HTML，再追加链接桥脚本。
 *
 * `token` 由调用方每次渲染生成，用来校验 iframe 发回来的链接消息。
 */
export function prepareReaderHtml(html: string, token: string): string {
  const bridge = linkBridge()
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(String(html), 'text/html')
  } catch {
    return `<!doctype html><html><body data-yx-mail-token="${escapeHtml(token)}">${textToHtml(String(html))}<script>${bridge}</script></body></html>`
  }
  stripUnsafe(doc)
  linkifyTextNodes(doc)
  const body = doc.body ?? doc.documentElement
  body.setAttribute('data-yx-mail-token', token)
  const script = doc.createElement('script')
  script.textContent = bridge
  body.appendChild(script)
  return `<!doctype html>${doc.documentElement.outerHTML}`
}
