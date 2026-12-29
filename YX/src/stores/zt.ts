/**
 * 浏览器版/桌面端共用的零信任开关状态。
 *
 * 导航栏按钮和零信任页面共用这一份状态：在线时按钮高亮，点击注销；
 * 离线/未知时点击登录，失败信息由调用方展示（导航栏会弹出提示）。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { useAuthStore } from './auth'
import {
  ztSdkLogin,
  ztSdkLogout,
  ztSdkStatus,
  type ZtSdkStatus,
} from '../services/zt'

const DETECT_MSG = '未检测到本机零信任客户端：'

function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  const message = (error as any)?.message
  return message || JSON.stringify(error)
}

export const useZtStore = defineStore('zt', () => {
  const status = ref<ZtSdkStatus | null>(null)
  const busy = ref(false)
  const error = ref('')
  const notice = ref('')

  const online = computed(() => status.value?.state === 'online')
  const stateLabel = computed(() => {
    if (!status.value) return '未检测到'
    return online.value ? '已连接' : '未连接'
  })

  function clearError() {
    error.value = ''
  }

  /** 查询 SDK 状态；attempts 用于瞬时抖动重试。返回最后一次错误（成功为 null）。 */
  async function queryStatus(attempts = 1, delayMs = 600): Promise<unknown> {
    let lastErr: unknown = null
    for (let i = 0; i < attempts; i++) {
      try {
        status.value = await ztSdkStatus()
        return null
      } catch (e) {
        lastErr = e
        if (i < attempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
      }
    }
    status.value = null
    return lastErr
  }

  /**
   * 刷新状态。`silent` 供后台轮询使用：失败不弹错误、不占用 busy。
   * 非静默刷新失败时沿用原页面的“未检测到客户端”提示。
   */
  async function refresh(silent = false): Promise<void> {
    if (silent) {
      await queryStatus(1)
      return
    }
    busy.value = true
    error.value = ''
    notice.value = ''
    try {
      const lastErr = await queryStatus(3)
      if (lastErr) notice.value = DETECT_MSG + errorText(lastErr)
    } finally {
      busy.value = false
    }
  }

  async function doLogin(): Promise<void> {
    const auth = useAuthStore()
    const result = await ztSdkLogin(auth.token || '')
    const statusErr = await queryStatus(3, 300)
    if (statusErr || !online.value) {
      throw new Error(
        statusErr
          ? `登录结果已返回，但查询状态失败：${errorText(statusErr)}`
          : '登录结果已返回，但零信任状态仍未变为 online',
      )
    }
    notice.value = result
  }

  async function doLogout(): Promise<void> {
    const result = await ztSdkLogout()
    // 注销后客户端会停掉本机进程，查不到状态按离线处理。
    await queryStatus(1)
    notice.value = result
  }

  async function login(): Promise<void> {
    if (busy.value) return
    busy.value = true
    error.value = ''
    notice.value = ''
    try {
      await doLogin()
    } catch (e) {
      error.value = '零信任登录失败：' + errorText(e)
    } finally {
      busy.value = false
    }
  }

  async function logout(): Promise<void> {
    if (busy.value) return
    busy.value = true
    error.value = ''
    notice.value = ''
    try {
      await doLogout()
    } catch (e) {
      error.value = '注销失败：' + errorText(e)
    } finally {
      busy.value = false
    }
  }

  /** 导航栏开关：在线则注销，离线/未知则直接登录。 */
  async function toggle(): Promise<void> {
    if (busy.value) return
    busy.value = true
    error.value = ''
    notice.value = ''
    try {
      // 先刷新一次，避免本地状态过期（例如客户端刚被外部注销/登录）。
      await queryStatus(1)
      if (online.value) await doLogout()
      else await doLogin()
    } catch (e) {
      const prefix = online.value ? '注销失败：' : '零信任登录失败：'
      error.value = prefix + errorText(e)
      // 登录失败后同步真实状态，按钮颜色以客户端实际状态为准。
      await queryStatus(1).catch(() => {})
    } finally {
      busy.value = false
    }
  }

  return {
    status,
    busy,
    error,
    notice,
    online,
    stateLabel,
    refresh,
    login,
    logout,
    toggle,
    clearError,
  }
})
