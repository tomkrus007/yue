<template>
  <button
    type="button"
    class="nav-profile"
    :class="{ offline: !online }"
    :title="`${displayName} · 消息服务：${label}（点击查看详情）`"
    :aria-label="`${displayName} · 消息服务：${label}，查看用户详情`"
    @click="detailOpen = true"
  >
    <ContactAvatar class="nav-avatar" :id="userId" :type="1" :name="displayName" />
  </button>

  <Teleport to="body">
    <div v-if="detailOpen" class="profile-modal-mask" @click.self="detailOpen = false">
      <section class="profile-modal" role="dialog" aria-modal="true" aria-label="用户详情">
        <header>
          <h4>用户详情</h4>
          <button class="secondary small" title="关闭" aria-label="关闭" @click="detailOpen = false"><AppIcon name="close" /></button>
        </header>
        <div class="profile-modal-body">
          <ContactDetailPanel
            v-if="userId"
            modal
            kind="user"
            :id="userId"
            :name="displayName"
            @chat="onChat"
            @close="detailOpen = false"
          />
          <div v-else class="empty">未获取到当前用户信息</div>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useImStore } from '../stores/im'
import { authService } from '../services/auth'
import ContactAvatar from './ContactAvatar.vue'
import ContactDetailPanel from './ContactDetailPanel.vue'
import AppIcon from './AppIcon.vue'

const router = useRouter()
const auth = useAuthStore()
const im = useImStore()
const online = computed(() => im.connected && im.authed)
const label = computed(() => !im.connected ? '未连接' : im.authed ? '已鉴权' : '连接中')
const displayName = computed(() => auth.user?.name || authService.getCurrentUserName() || '用户')
const userId = computed(() => auth.user?.id || authService.getCurrentUserId())
const detailOpen = ref(false)

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && detailOpen.value) detailOpen.value = false
}
onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => window.removeEventListener('keydown', onKeydown))

/** 详情里点「发消息」：打开与自己的会话并跳到消息页。 */
function onChat(name: string) {
  detailOpen.value = false
  if (!userId.value) return
  im.openChat(userId.value, name || displayName.value, 1)
  void router.push('/chat')
}
</script>

<style scoped>
.nav-profile {
  position: relative;
  margin-bottom: 8px;
  flex-shrink: 0;
  line-height: 1;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.nav-profile:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.nav-profile:hover .nav-avatar { filter: brightness(0.97); }
.nav-profile.offline .nav-avatar { filter: grayscale(1); opacity: 0.5; }
.nav-avatar {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  box-sizing: border-box;
  background: var(--surface-2);
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 600;
  transition: filter 0.2s, opacity 0.2s;
}

.profile-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
}
.profile-modal {
  width: min(520px, 94vw);
  max-height: min(720px, 88vh);
  background: var(--surface);
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.profile-modal > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}
.profile-modal > header h4 { margin: 0; font-size: 14px; }
.profile-modal > header .small { padding: 4px 10px; font-size: 12px; }
.profile-modal-body { flex: 1; overflow-y: auto; min-height: 0; }
.empty { padding: 32px 20px; text-align: center; color: var(--text-muted); font-size: 13px; }
</style>
