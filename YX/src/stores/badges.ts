/**
 * 托盘标题 / Dock 角标。
 *
 * IM 与邮件各自只上报自己的未读数，这里合成一个总数再写系统角标，
 * 避免两边各自写 `set_tray_unread` 时互相覆盖（后跑的会把先跑的盖掉）。
 */
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { computed, ref, watch } from 'vue'
import { logEvent } from '../services/app-log'

const imUnread = ref(0)
const mailUnread = ref(0)

/** IM + 邮件未读合计，托盘、Dock 与侧栏共用同一口径。 */
export const totalUnread = computed(() => imUnread.value + mailUnread.value)

function normalize(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
}

export function setImUnread(count: number): void {
  imUnread.value = normalize(count)
}

export function setMailUnread(count: number): void {
  mailUnread.value = normalize(count)
}

/**
 * 托盘 / Dock 角标是应用级的：只让主窗口写。写信等其它窗口加载时如果也写一次 0，
 * 会把主窗口还在显示的未读数清掉。
 */
const isMainWindow = getCurrentWindow().label === 'main'

watch(
  totalUnread,
  (count) => {
    if (!isMainWindow) return
    void getCurrentWindow()
      .setBadgeCount(count > 0 ? count : undefined)
      .catch((e) => logEvent('提醒', 'Dock 未读角标更新失败：' + String(e)))
    invoke('set_tray_unread', { count })
      .then(() => logEvent('提醒', `托盘未读已更新：${count}`))
      .catch((e) => logEvent('提醒', '托盘未读更新失败：' + String(e)))
  },
  { immediate: true },
)
