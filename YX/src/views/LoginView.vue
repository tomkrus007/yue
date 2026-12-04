<template>
  <div class="login-page" data-tauri-drag-region="deep">
    <div class="login-card">
      <div class="brand">云越</div>

      <form @submit.prevent="onLogin">
        <div class="field">
          <label>账号</label>
          <input v-model="username" placeholder="例如 12345（自动补 @yuexiu）" autocomplete="username" />
        </div>
        <div class="field">
          <label>密码</label>
          <input v-model="password" type="password" placeholder="登录密码" autocomplete="current-password" />
        </div>

        <div class="options">
          <label><input v-model="remember" type="checkbox" @change="onRememberChange" /> 记住密码</label>
          <label title="打开页面时用保存的账号密码自动登录">
            <input v-model="autoLogin" type="checkbox" @change="onAutoChange" /> 自动登录
          </label>
        </div>

        <div v-if="auth.error" class="error">{{ auth.error }}</div>

        <button type="submit" :disabled="auth.loading">
          {{ auth.loading ? '登录中…' : '登 录' }}
        </button>
      </form>

      <div class="tools-toggle">
        <button
          type="button"
          class="tools-button"
          title="调试与高级设置"
          aria-label="调试与高级设置"
          aria-controls="login-tools"
          :aria-expanded="showTools"
          @click="showTools = !showTools"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <path d="M4 7h16M4 17h16" />
            <circle cx="9" cy="7" r="3" fill="var(--surface)" />
            <circle cx="15" cy="17" r="3" fill="var(--surface)" />
          </svg>
        </button>
      </div>
      <div v-show="showTools" id="login-tools">
        <details class="debug" open>
          <summary>调试日志（点击折叠）</summary>
          <ul class="debug-log">
            <li v-for="(l, i) in auth.debugLog" :key="i">{{ l }}</li>
            <li v-if="!auth.debugLog.length" class="muted">尚未登录</li>
          </ul>
        </details>
  
        <details class="debug">
          <summary>高级：自定义服务地址</summary>
          <div class="adv">
            <input v-model="ssoUrl" placeholder="ssoUrl（留空用配置中心/内置值）" />
            <input v-model="microServiceUrl" placeholder="配置中心 microServiceUrl" />
          </div>
        </details>
  
        <details class="debug">
          <summary>服务端点（点击展开）</summary>
          <pre>{{ endpoints }}</pre>
        </details>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { DEFAULT_CONFIG } from '../services/config'
import { bindLoginPassword } from '../services/mail'
import { startMailBadge } from '../stores/mailUnread'
import {
  clearCreds,
  decodeSavedPassword,
  encodeSavedPassword,
  loadCreds,
  saveCreds,
} from '../services/credentials'

const auth = useAuthStore()
const router = useRouter()
const username = ref('')
const password = ref('')
const remember = ref(false)
const autoLogin = ref(false)
const showTools = ref(false)
const ssoUrl = ref(localStorage.getItem('ssoUrl') || '')
const microServiceUrl = ref(localStorage.getItem('microServiceUrl') || '')
let autoTried = false

const endpoints = computed(() => ({
  ssoUrl: DEFAULT_CONFIG.ssoUrl,
  embUrl: DEFAULT_CONFIG.embUrl,
  diskOpenApiUrl: DEFAULT_CONFIG.diskOpenApiUrl,
  clientId: DEFAULT_CONFIG.clientId,
}))

onMounted(() => {
  const c = loadCreds()
  if (!c) return
  username.value = c.username
  if (c.remember && c.password) password.value = decodeSavedPassword(c.password)
  remember.value = c.remember
  autoLogin.value = c.auto
  if (c.auto && c.username && password.value && !autoTried) {
    autoTried = true
    onLogin()
  }
})

function onRememberChange() {
  if (!remember.value) autoLogin.value = false
}

function onAutoChange() {
  if (autoLogin.value) remember.value = true
}

async function doLogin() {
  if (ssoUrl.value.trim()) localStorage.setItem('ssoUrl', ssoUrl.value.trim())
  else localStorage.removeItem('ssoUrl')
  if (microServiceUrl.value.trim()) {
    localStorage.setItem('microServiceUrl', microServiceUrl.value.trim())
  } else {
    localStorage.removeItem('microServiceUrl')
  }
  const ok = await auth.login(username.value, password.value)
  if (!ok) return false
  // 邮箱与云上越秀共用同一套账号密码：登录成功即同步给邮箱（写本地 SQLite）。
  try {
    await bindLoginPassword(username.value, password.value)
    // 账号可能刚切换：重置托盘/角标的邮件计数来源，避免沿用上一个账号的缓存。
    startMailBadge()
  } catch (e: any) {
    auth.log('同步邮箱密码失败（不阻断登录）：' + (e?.message || e))
  }
  const useRemember = remember.value || autoLogin.value
  if (useRemember) {
    saveCreds({
      username: username.value,
      password: encodeSavedPassword(password.value),
      remember: true,
      auto: autoLogin.value,
    })
  } else {
    clearCreds()
  }
  password.value = ''
  // 回到上次停留的页面；没有记录时仍进聊天。
  const lastRoute = localStorage.getItem('yx.lastRoute')
  const target = lastRoute && lastRoute.startsWith('/') && !lastRoute.startsWith('/login')
    ? lastRoute
    : '/chat'
  await router.replace(target)
  return true
}

async function onLogin() {
  if (!username.value || !password.value) return
  try {
    await doLogin()
  } catch (e: any) {
    auth.log('跳转异常：' + (e?.message || e))
    auth.error = e?.message || '登录后跳转失败'
  }
}
</script>

<style scoped>
.login-page {
  min-height: 100%;
  padding: 32px 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  background:
    radial-gradient(420px 320px at 22% 16%, var(--login-glow), transparent 70%),
    radial-gradient(520px 400px at 84% 90%, var(--login-glow), transparent 72%),
    var(--login-bg);
}
.login-card {
  width: 360px;
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 32px 28px 24px;
  box-shadow: var(--login-card-shadow);
}
.brand {
  margin: 0 0 26px;
  text-align: center;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: 0.18em;
  text-indent: 0.18em;
  color: var(--text);
}
.field { margin-bottom: 16px; }
.field label {
  display: block;
  margin-bottom: 6px;
  font-size: 13px;
  color: var(--text-muted);
}
.options {
  display: flex;
  gap: 18px;
  margin: -4px 0 16px;
  font-size: 12px;
  color: var(--text-muted);
}
.options label { display: flex; align-items: center; gap: 5px; cursor: pointer; white-space: nowrap; }
.options input[type='checkbox'] { width: auto; flex-shrink: 0; }
.tools-toggle { display: flex; justify-content: flex-end; margin-top: 12px; }
.tools-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  background: transparent;
  color: var(--text-muted);
}
.tools-button:hover, .tools-button[aria-expanded='true'] { background: var(--hover); color: var(--text); }
.error {
  background: var(--danger-soft);
  color: var(--danger);
  padding: 8px 12px;
  border-radius: 6px;
  margin-bottom: 16px;
  font-size: 13px;
}
button[type='submit'] {
  width: 100%;
  padding: 10px 16px;
  font-size: 14px;
  margin-top: 4px;
}
.debug {
  margin-top: 16px;
  font-size: 12px;
  color: var(--text-muted);
}
.debug summary { cursor: pointer; user-select: none; margin-bottom: 6px; }
.debug-log {
  list-style: none;
  max-height: 180px;
  overflow-y: auto;
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
  padding: 8px;
  border-radius: 6px;
  font-family: Menlo, monospace;
  font-size: 11px;
}
.debug-log .muted { color: var(--text-muted); }
.adv { display: flex; flex-direction: column; gap: 6px; }
.adv input { padding: 6px 9px; font-size: 11px; color: var(--text); }
.debug pre {
  background: var(--surface-2);
  border: 1px solid var(--border);
  padding: 8px;
  border-radius: 6px;
  margin-top: 8px;
  font-size: 11px;
  overflow-x: auto;
}
</style>