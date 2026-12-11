/**
 * 邮件未读（全局）。
 *
 * 托盘与 Dock 角标要同时反映 IM 与邮件，所以邮件未读不能只在邮件页里维护：
 * - 计数只读本地 `mail.db` 的统计，不额外连 IMAP；
 * - 后台每 3 分钟对 INBOX 做一次小批量增量同步，让停在聊天页时角标也能更新；
 * - 只有邮件页正在显示收件箱时，才由页面的轮询接手收件箱同步。
 */
import { computed, ref, watch } from 'vue'
import { loadAccount, mailRuleReplay, mailSync, mailUnread, type MailAccount } from '../services/mail'
import { logEvent } from '../services/app-log'
import { setMailUnread } from './badges'

/** 后台增量同步间隔。 */
const BACKGROUND_SYNC_MS = 3 * 60_000
const WAKE_CHECK_MS = 1_000
const WAKE_GAP_MS = 5_000

const perMailbox = ref<Record<string, number>>({})

/** 各文件夹未读之和；口径与邮件页左侧徽标一致。 */
export const mailUnreadTotal = computed(() =>
  Object.values(perMailbox.value).reduce((sum, count) => sum + count, 0),
)
export const mailAutoReplayRevision = ref(0)

let account: MailAccount | null = null
let timer: ReturnType<typeof setInterval> | undefined
let wakeTimer: ReturnType<typeof setInterval> | undefined
let lastWakeCheck = 0
let replayPending = false
let mailInboxActive = false
let ticking = false

watch(mailUnreadTotal, (count) => setMailUnread(count), { immediate: true })

/** 收件箱打开时，后台轮询让位给页面的 60 秒同步。 */
export function setMailInboxActive(active: boolean): void {
  mailInboxActive = active
}

/** 文件夹未读（IMAP 原始名）。 */
export function unreadOf(mailbox: string): number {
  return perMailbox.value[mailbox] ?? 0
}

/**
 * 读库请求串行化。
 *
 * 后台轮询、页面同步、点开邮件后重算都会触发这里；并发读本地库时返回顺序不保证，
 * 早发出的旧计数晚到就会把刚清掉的角标又写回去（表现为「看完新邮件角标不消失」）。
 * 串成一条链后，最后一次读库的结果一定是最后落地的。
 */
let unreadQueue: Promise<void> = Promise.resolve()

async function readUnread(): Promise<void> {
  const current = account
  if (!current) return
  try {
    const rows = await mailUnread(current.email)
    // 读库期间切换了账号：这份结果属于旧账号，丢弃。
    if (account !== current) return
    const next: Record<string, number> = {}
    for (const row of rows) next[row.mailbox] = row.unread
    perMailbox.value = next
  } catch {
    // 本地库异常时保持原值
  }
}

/** 只读本地库刷新计数；失败保持上一次的值，不打断界面。 */
export function refreshMailUnread(): Promise<void> {
  const next = unreadQueue.then(readUnread, readUnread)
  unreadQueue = next
  return next
}

async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  const current = account
  try {
    if (current && replayPending) {
      replayPending = false
      try {
        const result = await mailRuleReplay(current)
        if (account === current && result.filed) mailAutoReplayRevision.value++
      } catch {
        // 唤醒时网络可能还未恢复，下次轮询继续尝试。
        if (account === current) replayPending = true
      }
    }
    if (account !== current) return
    if (!mailInboxActive && current) await mailSync(current, 'INBOX', 50).catch(() => {})
    await refreshMailUnread()
  } finally {
    ticking = false
    if (account && account !== current) void tick()
  }
}

function checkWake(): boolean {
  const now = Date.now()
  // 主窗口关闭后台节流，隐藏窗口时也能用定时器间隔识别休眠。
  const woke = now - lastWakeCheck >= WAKE_GAP_MS
  lastWakeCheck = now
  if (woke) replayPending = true
  return woke
}

function syncWhenVisible(): void {
  if (document.visibilityState !== 'visible') return
  checkWake()
  if (replayPending || !mailInboxActive) void tick()
}

/** 登录后启动；账号变更（设置里改邮箱）后重新调用即可。 */
export function startMailBadge(): void {
  const next = loadAccount()
  if (
    account && next && account.email === next.email && account.host === next.host &&
    account.username === next.username && account.imapPort === next.imapPort
  ) {
    void tick()
    return
  }
  stopMailBadge()
  account = next
  if (!account) {
    perMailbox.value = {}
    return
  }
  replayPending = true
  void tick()
  timer = setInterval(() => {
    void tick()
  }, BACKGROUND_SYNC_MS)
  lastWakeCheck = Date.now()
  wakeTimer = setInterval(() => {
    if (checkWake()) void tick()
  }, WAKE_CHECK_MS)
  window.addEventListener('focus', syncWhenVisible)
  document.addEventListener('visibilitychange', syncWhenVisible)
  logEvent('邮件', `未读角标已启动：${account.email}`)
}

export function stopMailBadge(): void {
  if (timer) clearInterval(timer)
  if (wakeTimer) clearInterval(wakeTimer)
  timer = undefined
  wakeTimer = undefined
  replayPending = false
  window.removeEventListener('focus', syncWhenVisible)
  document.removeEventListener('visibilitychange', syncWhenVisible)
  account = null
  perMailbox.value = {}
}
