<template>
  <div class="zt-layout">
    <SideNav active="zt" />

    <main class="zt-main">
      <header class="zt-head" data-tauri-drag-region="deep">
        <div>
          <h2>零信任</h2>
          <div class="sub">由本机官方零信任客户端提供隧道；YX 只负责登录与状态展示</div>
        </div>
        <div class="head-actions">
          <span :class="['pill', stateClass]">{{ zt.stateLabel }}</span>
          <button class="small secondary" :disabled="zt.busy" @click="refresh()">刷新</button>
        </div>
      </header>

      <div v-if="zt.error" class="banner err">{{ zt.error }}</div>

      <div class="banner">
        登录后会调用官方客户端的本机 SDK（<code>127.0.0.1:35440-35443</code> 的
        <code>/trustagent</code>），把当前云上越秀的 AccessToken 交给它完成零信任登录，
        等价于官方 App 登录后自动做的事。登录成功后内网流量由官方客户端的 utun 与内网路由接管。
      </div>

      <section class="card">
        <div class="card-title">本机零信任客户端</div>
        <div class="grid">
          <div class="field">
            <span>状态</span>
            <b>{{ zt.status ? `${zt.status.state}（:${zt.status.port}）` : '未检测到' }}</b>
          </div>
          <div class="field">
            <span>网关认证方式</span>
            <b>{{ authTypes.length ? authTypes.join(' / ') : '—' }}</b>
          </div>
          <div class="field-wide row">
            <button class="small" :disabled="zt.busy" @click="login">
              {{ zt.busy ? '处理中…' : '用登录态登录零信任' }}
            </button>
            <button class="small secondary" :disabled="zt.busy" @click="logout">注销</button>
            <span v-if="zt.notice" class="hint">{{ zt.notice }}</span>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-title">与 Clash 共存</div>
        <div class="hint">
          零信任登录后可能把系统默认路由指向它的 utun，导致 Clash 的 TUN 失效。发现 Clash 异常时执行：
        </div>
        <pre class="code">netstat -rn -f inet | grep default
sudo route delete default -ifscope utun8</pre>
        <div class="hint">
          之后公网回到 Clash，内网仍走零信任（它的 <code>/32</code> 路由保留）。
          重新登录零信任后可能再次被抢走，重复上面两步即可。
        </div>
      </section>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import SideNav from '../components/SideNav.vue'
import { useAuthStore } from '../stores/auth'
import { useZtStore } from '../stores/zt'
import { ztSdkAuthTypes } from '../services/zt'

const auth = useAuthStore()
const router = useRouter()
const zt = useZtStore()

const authTypes = ref<string[]>([])

const stateClass = computed(() => (zt.online ? 'on' : 'off'))

/** 认证方式需要网关可达；在线时才拉取，离线清空。 */
async function loadAuthTypes(): Promise<void> {
  if (!zt.online) {
    authTypes.value = []
    return
  }
  try {
    authTypes.value = await ztSdkAuthTypes()
  } catch {
    authTypes.value = []
  }
}

watch(
  () => zt.online,
  (online) => {
    if (online) void loadAuthTypes()
    else authTypes.value = []
  },
  { immediate: true },
)

async function refresh(): Promise<void> {
  await zt.refresh()
  await loadAuthTypes()
}

async function login(): Promise<void> {
  await zt.login()
  await loadAuthTypes()
}

async function logout(): Promise<void> {
  await zt.logout()
  authTypes.value = []
}

let timer: ReturnType<typeof setInterval> | null = null
/** 后台轮询进行中：避免慢查询（状态/网关）叠加，且不占用 busy */
let polling = false

async function poll(): Promise<void> {
  polling = true
  try {
    await zt.refresh(true)
  } finally {
    polling = false
  }
}

onMounted(() => {
  if (!auth.isLoggedIn) {
    router.replace('/login')
    return
  }
  void refresh()
  timer = setInterval(() => {
    if (!zt.busy && !polling) void poll()
  }, 5000)
})

onUnmounted(() => {
  if (timer) clearInterval(timer)
})
</script>

<style scoped>
.zt-layout {
  display: grid;
  grid-template-columns: 56px 1fr;
  height: 100%;
}

.zt-main {
  overflow-y: auto;
  padding: 0 24px 40px;
  background: var(--bg);
}
.zt-head {
  position: sticky;
  top: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  height: var(--titlebar-height);
  margin-bottom: 8px;
  background: var(--bg);
}
.zt-head h2 { font-size: 15px; font-weight: 600; }
.sub { color: var(--text-muted); font-size: 12px; margin-top: 4px; }
.head-actions { display: flex; align-items: center; gap: 10px; }
.pill {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  color: var(--text-muted);
}
.pill.on { color: var(--success); border-color: var(--success); background: var(--success-soft); }
.pill.off { background: var(--surface-2); }

.banner {
  background: var(--warning-soft);
  border: 1px solid var(--border);
  color: var(--warning-text);
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.7;
  margin-bottom: 14px;
}
.banner.err { background: var(--danger-soft); border-color: var(--danger); color: var(--danger); }

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 14px;
}
.card-title {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 12px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px 14px;
  align-items: center;
}
.field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); }
.field-wide { grid-column: 1 / -1; }
.row { display: flex; align-items: center; gap: 10px; }
.small { padding: 4px 12px; font-size: 12px; }
.hint { font-size: 12px; color: var(--text-muted); line-height: 1.7; }
.code {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 10px;
  font-family: Menlo, monospace;
  font-size: 12px;
  color: var(--text-muted);
  margin: 8px 0;
  white-space: pre-wrap;
}
</style>
