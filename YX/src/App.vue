<template>
  <router-view />
  <template v-if="isMainWindow">
    <UploadProgress />
    <MeetingInvitePrompt />
    <DiskSyncDialog />
    <DiskTransferCenter />
    <SettingsModal v-if="ui.settingsOpen" />
    <UpdateModal v-if="ui.updateOpen" />
    <GlobalSearch
      v-if="auth.isLoggedIn"
      v-model:open="ui.globalSearchOpen"
      @open="openSearchItem"
    />
    <AiPanel
      v-if="ui.aiPanelOpen && auth.isLoggedIn"
      @open="openSearchItem"
      @close="ui.closeAiPanel()"
    />
  </template>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'
import { useAuthStore } from './stores/auth'
import { useImStore, type ChatSession } from './stores/im'
import { useWeMeetStore } from './stores/wemeet'
import { usePreferencesStore } from './stores/preferences'
import { useUiStore } from './stores/ui'
import { useUpdatesStore } from './stores/updates'
import { useAiStore } from './stores/ai'
import { startMailBadge, stopMailBadge } from './stores/mailUnread'
import { startCalendarReminders, stopCalendarReminders } from './stores/calendarReminders'
import { initDiskSyncScheduler } from './stores/diskSync'
import { authService } from './services/auth'
import { initNotificationClick, showMainWindow } from './services/notifications'
import {
  CALENDAR_REMINDER_ACTION_EVENT,
  type CalendarReminderActionPayload,
} from './services/calendarReminderWindow'
import type { ContactEntry } from './services/contact-client'
import type { PersistedMessage } from './services/im/store'
import type { DiskFile } from './services/disk-client'
import type { SearchAction, SearchItem } from './services/global-search'
import UploadProgress from './components/UploadProgress.vue'
import MeetingInvitePrompt from './components/MeetingInvitePrompt.vue'
import DiskSyncDialog from './components/DiskSyncDialog.vue'
import DiskTransferCenter from './components/DiskTransferCenter.vue'
import SettingsModal from './components/SettingsModal.vue'
import UpdateModal from './components/UpdateModal.vue'
import GlobalSearch from './components/GlobalSearch.vue'
import AiPanel from './components/AiPanel.vue'

const auth = useAuthStore()
const im = useImStore()
const wemeet = useWeMeetStore()
const prefs = usePreferencesStore()
const ui = useUiStore()
const updates = useUpdatesStore()
const ai = useAiStore()
const router = useRouter()
/**
 * 独立写信窗口加载的是同一份前端，但它只需要编辑器：
 * IM 连接、邮件角标、更新检查、通知跳转都只在主窗口里跑一份。
 */
const isMainWindow = getCurrentWindow().label === 'main'

/** 云盘本地同步调度器：主窗口已登录时初始化一次，卸载时释放 */
let disposeDiskSync: (() => void) | null = null

function ensureDiskSyncScheduler() {
  if (!isMainWindow || disposeDiskSync) return
  disposeDiskSync = initDiskSyncScheduler()
}

/** 同一版本只自动弹一次确认窗口，避免定时检查反复打断用户。 */
let promptedVersion = ''

/** 全局 ⌘K：消息、云盘、联系人、会话的综合搜索 */
function onGlobalSearchKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
  if (!auth.isLoggedIn) return
  event.preventDefault()
  ui.openGlobalSearch()
}

/** 全局 ⌘J / Ctrl+J：只在已登录主窗口切换 AI 抽屉。 */
function onAiPanelKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'j') return
  if (!auth.isLoggedIn) return
  event.preventDefault()
  ui.toggleAiPanel()
}

function openSessionFromSearch(session: ChatSession) {
  ui.closeGlobalSearch()
  im.selectSession(session.id)
  void router.push('/chat')
}

function openContactFromSearch(contact: ContactEntry) {
  ui.closeGlobalSearch()
  im.openChat(contact.id, contact.name, contact.fromType)
  im.bumpSessionToTop(contact.id)
  void router.push('/chat')
}

function openMessageFromSearch(message: PersistedMessage) {
  ui.closeGlobalSearch()
  const session = im.sessions.find(item => item.id === message.sessionId)
  const name = session?.name || message.to_name || message.from_name || '会话'
  void router.push({
    path: '/chat',
    query: {
      session: message.sessionId,
      name,
      type: String(message.sessionType),
      msg: message.msg_id,
    },
  })
}

function openDiskFromSearch(file: DiskFile) {
  ui.closeGlobalSearch()
  void router.push({
    path: '/disk',
    query: {
      file: file.id,
      type: file.type,
      name: file.name,
      mode: file.type === 'D' ? 'open' : 'reveal',
    },
  })
}

/** 全局搜索的统一入口：每个数据源给出自己的深链参数，这里只负责跳转。 */
function openSearchItem(item: SearchItem | SearchAction): void {
  const action = 'action' in item ? item.action : item
  switch (action.kind) {
    case 'session':
      openSessionFromSearch(action.session)
      return
    case 'message':
      openMessageFromSearch(action.message)
      return
    case 'contact':
      openContactFromSearch(action.contact)
      return
    case 'disk':
      openDiskFromSearch(action.file)
      return
    case 'share':
      ui.closeGlobalSearch()
      void router.push({
        path: '/disk',
        query: { share: action.share.id, way: String(action.share.way || 1) },
      })
      return
    case 'oab':
      ui.closeGlobalSearch()
      void router.push({ path: '/contacts', query: { oab: action.member.email } })
      return
    case 'mail': {
      ui.closeGlobalSearch()
      const hit = action.hit
      const query: Record<string, string> = { kind: hit.kind }
      if (hit.kind === 'draft' || hit.kind === 'outbox') {
        query.id = hit.id
      } else {
        query.mailbox = hit.mailbox
        query.uid = String(hit.uid)
        query.subject = hit.subject
        query.from = hit.from
        query.fromName = hit.fromName
        if (hit.date) query.date = hit.date
        query.seen = hit.seen ? '1' : '0'
      }
      void router.push({ path: '/mail', query })
      return
    }
    case 'calendar':
      ui.closeGlobalSearch()
      void router.push({
        path: '/calendar',
        query: {
          event: action.event.href,
          start: String(action.event.startAt),
          collection: action.event.collection,
        },
      })
      return
    case 'app':
      ui.closeGlobalSearch()
      void router.push({ path: '/apps', query: { app: action.app.id } })
      return
    case 'favorite':
      ui.closeGlobalSearch()
      void router.push({
        path: '/chat',
        query: {
          favorites: '1',
          favq: action.favorite.keyword || action.favorite.sourceDisplayName || action.favorite.sourceName || '',
        },
      })
      return
    case 'todo':
      ui.closeGlobalSearch()
      void openUrl(action.url).catch(() => {})
      return
  }
}

/** 检查更新并按用户选择处理：仅红点 / 弹窗确认 / 后台静默安装。 */
async function runUpdateCheck() {
  if (!prefs.autoCheckUpdates) return
  const found = await updates.check()
  if (!found || ui.updateOpen) return
  if (prefs.updateAction === 'prompt') {
    if (promptedVersion === updates.info?.version) return
    promptedVersion = updates.info?.version ?? ''
    ui.openUpdate()
    await showMainWindow()
  } else if (prefs.updateAction === 'silent') {
    await updates.install()
  }
}

let updateTimer: ReturnType<typeof setInterval> | null = null
let unlistenReminderAction: UnlistenFn | null = null

/** 定时检查：间隔来自设置（默认 1 小时），配置变化时重建定时器。 */
function scheduleUpdateChecks() {
  if (updateTimer) {
    clearInterval(updateTimer)
    updateTimer = null
  }
  if (!isMainWindow || !prefs.loaded || !prefs.autoCheckUpdates) return
  updateTimer = setInterval(
    () => void runUpdateCheck(),
    prefs.updateCheckIntervalHours * 3_600_000,
  )
}

onMounted(async () => {
  if (!isMainWindow) return
  if (auth.isLoggedIn) ensureDiskSyncScheduler()
  window.addEventListener('keydown', onGlobalSearchKey)
  window.addEventListener('keydown', onAiPanelKey)
  // 独立日程提醒窗口点「查看日程」：唤起主窗口并跳到对应日程详情。
  void listen<CalendarReminderActionPayload>(CALENDAR_REMINDER_ACTION_EVENT, (event) => {
    const payload = event.payload
    if (!payload || payload.action !== 'open') return
    void showMainWindow()
    if (!auth.isLoggedIn) return
    const query: Record<string, string> = {}
    if (payload.href) query.event = payload.href
    if (typeof payload.startAt === 'number' && payload.startAt > 0) {
      query.start = String(payload.startAt)
    }
    if (payload.collection) query.collection = payload.collection
    void router.push({ path: '/calendar', query }).catch(() => {})
  })
    .then((unlisten) => {
      unlistenReminderAction = unlisten
    })
    .catch(() => {
      // 监听失败不影响主窗口启动
    })
  // 点击系统通知：先唤起窗口，再跳到对应会话并定位到那条消息。
  // 通知只负责唤起，找不到目标（通知已被回收）时就把窗口带到前台。
  initNotificationClick((target) => {
    void showMainWindow()
    if (!target || !auth.isLoggedIn) return
    const query: Record<string, string> = {
      session: target.sessionId,
      name: target.sessionName,
      type: String(target.sessionType),
    }
    if (target.messageId) query.msg = target.messageId
    void router.push({ path: '/chat', query }).catch(() => {})
  })
  // 恢复登录态时接上自动续期（原版提前 60 秒刷新），
  // 否则后台休眠/长时间挂起后 token 过期只能等 99 或 401 才补救。
  authService.bindAutoRefresh()
  // 恢复登录态时预取用户信息
  if (auth.isLoggedIn && !auth.user) {
    authService.getCurrentUser().catch(() => {})
  }
  // 本地配置（含 @ 提醒中心开关）必须先就绪，再开始接收离线消息，
  // 否则关闭提醒后仍会把启动瞬间到达的 @ 记成待处理。
  await prefs.load()
  // 启动时按本地配置先检查一次更新，并执行所选处理方式；
  // 之后由 scheduleUpdateChecks 按设置间隔（默认 1 小时）继续检查。
  void runUpdateCheck()
  scheduleUpdateChecks()
  // IM 连接是全局的：不能随聊天页卸载而断开（否则切到其它页面就显示"未连接"）
  if (auth.isLoggedIn) {
    im.start()
    void ai.init().catch(() => {})
    // 邮件未读并入托盘/Dock 角标（与 IM 合并），后台定时增量同步 INBOX
    startMailBadge()
    // 日程提醒：后台定时检查本地日程，到点为每个日程打开独立提醒窗口
    startCalendarReminders()
    // 会议只登记事件监听，真正初始化等到用户点「发起/加入」
    void wemeet.start()
  }
})

watch(
  () => [prefs.autoCheckUpdates, prefs.updateCheckIntervalHours],
  () => scheduleUpdateChecks(),
)

watch(
  () => auth.isLoggedIn,
  (logged) => {
    if (!isMainWindow) return
    if (logged) {
      ensureDiskSyncScheduler()
      void prefs.load().then(() => {
        im.start()
        startCalendarReminders()
      })
      void ai.init().catch(() => {})
      startMailBadge()
      void wemeet.start()
    } else {
      ui.closeGlobalSearch()
      ui.closeAiPanel()
      ai.reset()
      im.stop()
      stopMailBadge()
      stopCalendarReminders()
      // 退出登录：释放 SDK 并清掉该账号的会议缓存（与官方 cleanWeMeetCache 一致）
      wemeet.stop(true)
    }
  },
)

// 凭证确实失效（续期与静默重登都失败）时，无论在哪个页面都回到登录页；
// 原来只在聊天页监听，停在别的页面时会出现「一直收不到消息也不提示」。
watch(
  () => im.needLogin,
  (msg) => {
    if (!isMainWindow || !msg) return
    // 凭证失效同样按退出登录处理：先按当前账号清 AI 会话，再清登录态。
    void ai.handleLogout(authService.getCurrentUserId()).catch(() => {})
    im.resetLocal()
    auth.logout()
    void router.replace('/login')
  },
)

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalSearchKey)
  window.removeEventListener('keydown', onAiPanelKey)
  unlistenReminderAction?.()
  unlistenReminderAction = null
  stopCalendarReminders()
  disposeDiskSync?.()
  disposeDiskSync = null
})
</script>
