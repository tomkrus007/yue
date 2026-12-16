/**
 * 腾讯会议会议号清洗与提取。
 *
 * 从日程/邀请里复制出来的内容通常不是裸数字：可能是 `123-456-789` / `123 456 789`，
 * 也可能带「#腾讯会议：」「会议号：」前缀甚至整段多行邀请文本。TMSDK 的
 * `JoinMeetingParams.meeting_code` 只接受纯数字会议号，直接把原始文本交给原生层
 * 可能触发解析异常/闪退，因此所有入会入口都先经过这里。
 */

/** 腾讯会议号常见 9–11 位（兼容企业号，放宽到 8–15 位） */
const MIN_CODE_DIGITS = 8
const MAX_CODE_DIGITS = 15

/** 日期（如 2026-12-16）不应被当作会议号 */
const DATE_ONLY_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/

/** 全角数字/连字符、零宽字符统一成 ASCII，避免肉眼是数字但原生层收到多字节字符 */
function canonicalize(text: string): string {
  return text
    .replace(/[\uFF10-\uFF19]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/[\uFF0D\uFE63\u2212\u2010-\u2015]/g, '-')
    .replace(/[\u00A0\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
}

function digitsOf(value: string): string {
  const digits = value.replace(/[ \t-]/g, '')
  return digits.length >= MIN_CODE_DIGITS && digits.length <= MAX_CODE_DIGITS
    ? digits
    : ''
}

function validDigits(value: string): string {
  if (!/^\d+$/.test(value)) return ''
  return value.length >= MIN_CODE_DIGITS && value.length <= MAX_CODE_DIGITS
    ? value
    : ''
}

/** 锚定在字符串开头的会议号（允许组间空格/短横线，不允许跨行） */
const CODE_AT_START_RE = /^(\d(?:[ \t]*-?[ \t]*\d){7,14})(?!\d)/

/** 「#腾讯会议：」「会议号：」「会议 ID:」等标签 */
const LABEL_RE =
  /(?:腾讯会议号|会议号码|会议号|会议\s*ID|会议ID|Meeting\s*ID|Meeting\s*Code|腾讯会议)/gi

/** 链接里的数字会议号（`/j/123456789` 或 `meeting_code=123456789`） */
const URL_CODE_RES = [
  /meeting\.tencent\.com\/(?:j|join)\/(\d{8,15})(?!\d)/i,
  /[?&](?:meeting_?code|meetingCode)=(\d{8,15})(?!\d)/i,
]

/**
 * 从任意文本中提取纯数字会议号；识别不到返回空串。
 * 返回值只包含 ASCII 数字，可直接交给 TMSDK。
 */
export function extractMeetingCode(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = canonicalize(raw)
  if (!text.trim()) return ''

  // 1) 带标签的会议号：只看标签紧后面的数字，避免误吞后面的日期/时间
  LABEL_RE.lastIndex = 0
  let label: RegExpExecArray | null
  while ((label = LABEL_RE.exec(text))) {
    let rest = text.slice(label.index + label[0].length)
    // 标签和值之间允许冒号、空白（含换行），但值本身必须紧跟在后面
    rest = rest.replace(/^\s*(?:[:：]\s*)?/, '')
    const match = CODE_AT_START_RE.exec(rest)
    if (match) {
      const code = digitsOf(match[1])
      if (code) return code
    }
  }

  // 2) 腾讯会议链接中的数字会议号
  for (const re of URL_CODE_RES) {
    const match = re.exec(text)
    if (match) {
      const code = validDigits(match[1])
      if (code) return code
    }
  }

  // 3) 整段输入就是会议号（允许分组空格/短横线）
  const trimmed = text.trim()
  if (!DATE_ONLY_RE.test(trimmed)) {
    const whole = /^(\d(?:[ \t]*-?[ \t]*\d){7,14})$/.exec(trimmed)
    if (whole) {
      const code = digitsOf(whole[1])
      if (code) return code
    }
  }

  // 4) 日程文本里没有标签时的 3-3-3 / 3-3-4 分组会议号；要求显式分隔，
  //    避免把手机号、时间戳等连续数字误当会议号。
  const grouped =
    /(?:^|[^\d])(\d{3})[ \t-]+(\d{3})[ \t-]+(\d{2,4})(?!\d)/.exec(text)
  if (grouped) {
    const code = validDigits(grouped[1] + grouped[2] + grouped[3])
    if (code) return code
  }

  return ''
}

export const MEETING_CODE_HINT = `${MIN_CODE_DIGITS}–${MAX_CODE_DIGITS} 位数字`
