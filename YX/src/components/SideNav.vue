<template>
  <nav class="side-nav">
    <!-- macOS 原生红绿灯悬浮区（Overlay 标题栏），兼作窗口拖动条 -->
    <div class="nav-drag" data-tauri-drag-region></div>
    <ConnectionStatus />
    <template v-for="id in visibleNav" :key="id">
      <button
        v-if="id === 'search'"
        class="nav-item nav-search"
        title="全局搜索（⌘K）"
        aria-label="全局搜索"
        @click="ui.openGlobalSearch()"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4.2 4.2" />
        </svg>
      </button>
      <button
        v-else-if="id === 'ai'"
        :class="['nav-item', { active: ui.aiPanelOpen }]"
        title="AI 助手（⌘J）"
        aria-label="AI 助手"
        @click="ui.toggleAiPanel()"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m12 3 1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3Z" />
          <path d="m18.5 14 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z" />
        </svg>
      </button>
      <router-link v-else-if="id === 'chat'" to="/chat" :class="['nav-item', { active: active === 'chat' }]" title="消息">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 11.8a8.2 8.2 0 0 1-8.2 8.2H7.5L3 22.5l1.1-4.6A8.2 8.2 0 1 1 21 11.8Z" />
          <path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01" />
        </svg>
        <small v-if="chatUnread" class="nav-badge">{{ chatUnread > 99 ? '99+' : chatUnread }}</small>
      </router-link>
      <button
        v-else-if="id === 'mentions' && mentionCount !== null"
        class="nav-item"
        :title="`@ 提醒中心 · ${mentionCount} 条待处理`"
        aria-label="@ 提醒中心"
        @click="emit('mentions')"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3.8" />
          <path d="M15.8 8.2v5a2.9 2.9 0 0 0 5.8 0v-1.2A9.8 9.8 0 1 0 12 21.8" />
        </svg>
        <small v-if="mentionCount" class="nav-badge">{{ mentionCount > 99 ? '99+' : mentionCount }}</small>
      </button>
      <router-link v-else-if="id === 'mail'" to="/mail" :class="['nav-item', { active: active === 'mail' }]" title="邮件">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
          <path d="m3.5 7 8.5 6 8.5-6" />
        </svg>
        <small v-if="mailUnreadTotal" class="nav-badge">{{ mailUnreadTotal > 99 ? '99+' : mailUnreadTotal }}</small>
      </router-link>
      <router-link v-else-if="id === 'calendar'" to="/calendar" :class="['nav-item', { active: active === 'calendar' }]" title="日程">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3.5" y="5" width="17" height="15" rx="2.5" />
          <path d="M3.5 9.5h17M8 3v4M16 3v4" />
          <path d="M7.5 13h3M13.5 13h3M7.5 16.5h3M13.5 16.5h3" />
        </svg>
      </router-link>
      <router-link v-else-if="id === 'contacts'" to="/contacts" :class="['nav-item', { active: active === 'contacts' }]" title="通讯录">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M16 20v-1.6a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4V20" />
          <circle cx="9" cy="7" r="3.6" />
          <path d="M22 20v-1.6a4 4 0 0 0-3-3.85M16.5 3.5a4 4 0 0 1 0 7.4" />
        </svg>
      </router-link>
      <router-link v-else-if="id === 'disk'" to="/disk" :class="['nav-item', { active: active === 'disk' }]" title="云盘">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.8l2 2.5h7.2a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z" />
        </svg>
      </router-link>
      <router-link v-else-if="id === 'apps'" to="/apps" :class="['nav-item', { active: active === 'apps' }]" title="我的应用">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
          <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
          <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
          <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
        </svg>
      </router-link>
      <router-link v-else-if="id === 'wemeet' && caps?.meeting !== false" to="/wemeet" :class="['nav-item', { active: active === 'wemeet' }]" title="会议">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2.5" y="6.5" width="12.5" height="11" rx="2.5" />
          <path d="m15 12 6-3.6v7.2L15 12Z" />
        </svg>
      </router-link>
      <button
        v-else-if="id === 'zt' && caps?.zero_trust !== false"
        type="button"
        :class="['nav-item', 'zt-toggle', { active: active === 'zt', online: zt.online }]"
        :title="ztTitle"
        :aria-label="ztTitle"
        role="switch"
        :aria-checked="zt.online"
        :disabled="zt.busy"
        @click="onZtToggle"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3 19 6v5.5c0 4.4-2.9 7.6-7 9.5-4.1-1.9-7-5.1-7-9.5V6l7-3Z" />
          <path d="m9 11.8 2.1 2.1 3.9-3.9" />
        </svg>
        <span v-if="zt.busy" class="zt-spinner" aria-hidden="true"></span>
      </button>
    </template>

    <div class="spacer"></div>

    <div class="nav-more" @keydown.esc="menuOpen = false">
      <button
        :class="['nav-item', { active: menuOpen }]"
        title="更多"
        aria-label="更多"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        @click="menuOpen = !menuOpen"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
          <path d="M4 7h16" />
          <path d="M4 12h16" />
          <path d="M4 17h16" />
        </svg>
        <span v-if="hasUpdate" class="nav-dot" aria-hidden="true"></span>
      </button>
      <div v-if="menuOpen" class="nav-menu-backdrop" @click="menuOpen = false"></div>
      <div v-if="menuOpen" class="nav-menu" role="menu" aria-label="更多">
        <button role="menuitem" @click="onSettings">设置</button>
        <button role="menuitem" @click="onCheckUpdates">
          检查更新<span v-if="hasUpdate" class="menu-badge">新版本</span>
        </button>
        <button v-if="active === 'chat'" role="menuitem" @click="onLogs">日志</button>
        <button role="menuitem" class="danger" @click="onLogout">退出</button>
      </div>
    </div>
  </nav>

  <!-- 零信任开关的错误提示：固定在导航栏右侧弹出，可手动关闭或到时自动消失 -->
  <Teleport to="body">
    <div v-if="zt.error" class="zt-toast" role="alert">
      <span class="zt-toast-text">{{ zt.error }}</span>
      <button type="button" class="zt-toast-close" title="关闭" aria-label="关闭" @click="zt.clearError()">×</button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useImStore } from '../stores/im'
import { useUiStore } from '../stores/ui'
import { useWeMeetStore } from '../stores/wemeet'
import { useUpdatesStore } from '../stores/updates'
import { useAiStore } from '../stores/ai'
import { useZtStore } from '../stores/zt'
import ConnectionStatus from './ConnectionStatus.vue'
import { useCapabilities } from '../services/platform'
import { authService } from '../services/auth'
import { mailUnreadTotal } from '../stores/mailUnread'
import { usePreferencesStore, type NavItemId } from '../stores/preferences'

withDefaults(defineProps<{
  active: 'chat' | 'mail' | 'calendar' | 'contacts' | 'disk' | 'apps' | 'zt' | 'wemeet'
  /** 传入待处理 @ 数量时显示提醒中心入口；null 表示该页面不显示 */
  mentionCount?: number | null
}>(), { mentionCount: null })
const emit = defineEmits<{ mentions: []; logs: [] }>()

const router = useRouter()
const auth = useAuthStore()
const im = useImStore()
const ui = useUiStore()
const wemeet = useWeMeetStore()
const updates = useUpdatesStore()
const ai = useAiStore()
const zt = useZtStore()
const prefs = usePreferencesStore()
const menuOpen = ref(false)
/** 按设置里的顺序与显隐渲染左侧图标。 */
const visibleNav = computed<NavItemId[]>(() =>
  prefs.navItems.filter(item => item.visible).map(item => item.id),
)
const { caps, loadCapabilities } = useCapabilities()
let ztTimer: ReturnType<typeof setInterval> | undefined
let ztErrorTimer: ReturnType<typeof setTimeout> | undefined
onMounted(() => {
  void loadCapabilities()
  void zt.refresh(true)
  ztTimer = setInterval(() => {
    if (!zt.busy) void zt.refresh(true)
  }, 10000)
})
onUnmounted(() => {
  if (ztTimer) clearInterval(ztTimer)
  if (ztErrorTimer) clearTimeout(ztErrorTimer)
})
/** 错误提示 8 秒后自动关闭；新错误重置计时。 */
watch(
  () => zt.error,
  (msg) => {
    if (ztErrorTimer) clearTimeout(ztErrorTimer)
    ztErrorTimer = undefined
    if (!msg) return
    ztErrorTimer = setTimeout(() => zt.clearError(), 8000)
  },
)
const ztTitle = computed(() => {
  if (zt.busy) return '零信任分流 · 处理中…'
  return zt.online
    ? '零信任分流：已开启（点击关闭）'
    : '零信任分流：未开启（点击登录）'
})
function onZtToggle() {
  if (zt.busy) return
  void zt.toggle()
}
/** 全部 + 折叠两个分组的未读之和（tabs 内已排除服务号） */
const chatUnread = computed(() => im.tabs.reduce((sum, t) => sum + t.unread, 0))
/** 有可用更新时在「更多」按钮上打一个红点，引导用户去设置里安装。 */
const hasUpdate = computed(() => updates.info !== null)

function onSettings() {
  menuOpen.value = false
  ui.openSettings()
}

function onCheckUpdates() {
  menuOpen.value = false
  ui.openUpdate()
  void updates.check()
}

function onLogs() {
  menuOpen.value = false
  emit('logs')
}

function onLogout() {
  menuOpen.value = false
  // AI 清理异步启动，不阻塞现有登出与路由跳转；失败也不能形成未捕获异常。
  const accountId = authService.getCurrentUserId()
  void ai.handleLogout(accountId).catch(() => {})
  ui.closeAiPanel()
  // 登出时释放腾讯会议 SDK，避免 helper 进程残留
  wemeet.stop()
  im.resetLocal()
  auth.logout()
  router.replace('/login')
}
</script>

<style scoped>
.side-nav {
  background: var(--sidebar-bg);
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 0 10px;
  gap: 6px;
  color: var(--sidebar-fg);
  position: relative;
  /* 抬到会话面板之上，底部「更多」菜单才能浮到右侧列上 */
  z-index: 45;
}
/* 与右侧 48px 标题带等高，红绿灯就落在这块空白里 */
.nav-drag { height: var(--titlebar-height); width: 100%; flex-shrink: 0; }
.nav-item {
  width: 36px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  color: inherit;
  background: transparent;
  padding: 0;
  text-decoration: none;
  position: relative;
  transition: background 0.15s, color 0.15s;
}
.nav-item:hover { background: var(--sidebar-hover); color: var(--text); }
.nav-item.active { background: var(--sidebar-active-bg); color: var(--sidebar-active-fg); }
.nav-item:disabled { cursor: progress; }
.nav-item.zt-toggle.online {
  color: var(--success);
  background: var(--success-soft);
}
.zt-spinner {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 16px;
  height: 16px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: zt-spin 0.8s linear infinite;
  opacity: 0.85;
}
@keyframes zt-spin { to { transform: rotate(360deg); } }
.zt-toast {
  position: fixed;
  left: 64px;
  top: 52px;
  z-index: 120;
  max-width: min(380px, calc(100vw - 80px));
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--danger);
  background: var(--surface);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.6;
  box-shadow: var(--shadow-2);
}
.zt-toast-text { flex: 1; word-break: break-word; }
.zt-toast-close {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-size: 16px;
  line-height: 20px;
  cursor: pointer;
}
.zt-toast-close:hover { background: var(--danger-soft); }
.nav-item svg { width: 20px; height: 20px; }
.nav-more { position: relative; }
.nav-menu-backdrop { position: fixed; inset: 0; z-index: 55; }
.nav-menu {
  position: absolute;
  left: 4px;
  bottom: calc(100% + 7px);
  min-width: 104px;
  padding: 4px;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow-2);
  z-index: 60;
}
.nav-menu button {
  display: flex;
  align-items: center;
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--text);
  background: transparent;
  text-align: left;
}
.nav-menu button:hover { background: var(--hover); }
.nav-menu button.danger { color: var(--danger); }
.nav-menu button .menu-badge { margin-left: 6px; font-size: 11px; color: var(--primary); }
.nav-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--danger);
}
.nav-badge {
  position: absolute;
  top: 1px;
  right: 1px;
  min-width: 15px;
  height: 15px;
  padding: 0 3px;
  border-radius: 8px;
  background: var(--danger);
  color: #fff;
  font-size: 10px;
  line-height: 15px;
  text-align: center;
}
.spacer { flex: 1; }
</style>