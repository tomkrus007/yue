/**
 * 邮件未读（全局）。
 *
 * 托盘与 Dock 角标要同时反映 IM 与邮件，所以邮件未读不能只在邮件页里维护：
 * - 计数只读本地 `mail.db` 的统计，不额外连 IMAP；
 * - 后台每 3 分钟对 INBOX 做一次小批量增量同步，让停在聊天页时角标也能更新；
 * - 邮件页打开时由页面自己的 60 秒轮询负责同步，后台暂停，避免重复建连接。
 */
import { computed, ref, watch } from 'vue'
import { loadAccount, mailSync, mailUnread, type MailAccount } from '../services/mail'
import { logEvent } from '../services/app-log'
import { setMailUnread } from './badges'

/** 后台增量同步间隔。 */
const BACKGROUND_SYNC_MS = 3 * 60_000

const perMailbox = ref<Record<string, number>>({})

/** 各文件夹未读之和；口径与邮件页左侧徽标一致。 */
export const mailUnreadTotal = computed(() =>
  Object.values(perMailbox.value).reduce((sum, count) => sum + count, 0),
)

let account: MailAccount | null = null
let timer: ReturnType<typeof setInterval> | undefined
let mailPageActive = false
let ticking = false

watch(mailUnreadTotal, (count) => setMailUnread(count), { immediate: true })

/** 邮件页挂载时置 true：后台轮询让位给页面的 60 秒同步。 */
export function setMailPageActive(active: boolean): void {
  mailPageActive = active
}

/** 文件夹未读（IMAP 原始名）。 */
export function unreadOf(mailbox: string): number {
  return perMailbox.value[mailbox] ?? 0
}

/** 只读本地库刷新计数；失败保持上一次的值，不打断界面。 */
export async function refreshMailUnread(): Promise<void> {
  if (!account) return
  try {
    const rows = await mailUnread(account.email)
    const next: Record<string, number> = {}
    for (const row of rows) next[row.mailbox] = row.unread
    perMailbox.value = next
  } catch {
    // 本地库异常时保持原值
  }
}

async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    if (!mailPageActive && account) {
      // 只为角标服务，拉最新一小批即可；离线/认证失败静默，等下一轮。
      await mailSync(account, 'INBOX', 50).catch(() => {})
    }
    await refreshMailUnread()
  } finally {
    ticking = false
  }
}

/** 登录后启动；账号变更（设置里改邮箱）后重新调用即可。 */
export function startMailBadge(): void {
  stopMailBadge()
  account = loadAccount()
  if (!account) {
    perMailbox.value = {}
    return
  }
  void tick()
  timer = setInterval(() => {
    void tick()
  }, BACKGROUND_SYNC_MS)
  logEvent('邮件', `未读角标已启动：${account.email}`)
}

export function stopMailBadge(): void {
  if (timer) clearInterval(timer)
  timer = undefined
  account = null
  perMailbox.value = {}
}
