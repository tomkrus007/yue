import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { DownloadEvent, Update } from '@tauri-apps/plugin-updater'
import {
  checkForUpdate,
  downloadAndInstall,
  discard,
  restartApp,
} from '../services/updater'

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'installing'
  | 'restart-required'
  | 'error'

export interface UpdateInfo {
  version: string
  currentVersion: string
  body: string | null
  date: string | null
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const useUpdatesStore = defineStore('updates', () => {
  const state = ref<UpdateState>('idle')
  const info = ref<UpdateInfo | null>(null)
  const error = ref('')
  const downloaded = ref(0)
  const total = ref<number | null>(null)

  // 检查失败时保留上次发现的更新，下载失败时复用同一资源。
  let pending: Update | null = null
  const busy = computed(() => ['checking', 'downloading', 'installing'].includes(state.value))
  const canInstall = computed(() => !!info.value && ['available', 'error'].includes(state.value))

  async function check(): Promise<boolean> {
    if (busy.value || state.value === 'restart-required') return false
    state.value = 'checking'
    error.value = ''
    let found: Update | null
    try {
      found = await checkForUpdate()
    } catch (reason) {
      error.value = errorText(reason)
      state.value = 'error'
      return false
    }

    const previous = pending
    pending = found
    if (previous) await discard(previous).catch(() => {})
    info.value = found ? {
      version: found.version,
      currentVersion: found.currentVersion,
      body: found.body ?? null,
      date: found.date ?? null,
    } : null
    state.value = found ? 'available' : 'up-to-date'
    return !!found
  }

  async function restart(): Promise<void> {
    if (state.value !== 'restart-required') return
    state.value = 'installing'
    error.value = ''
    try {
      await restartApp()
    } catch (reason) {
      error.value = errorText(reason)
      state.value = 'restart-required'
    }
  }

  async function install(): Promise<void> {
    if (!pending || !canInstall.value) return
    const update = pending
    downloaded.value = 0
    total.value = null
    error.value = ''
    state.value = 'downloading'
    try {
      await downloadAndInstall(update, (event: DownloadEvent) => {
        if (event.event === 'Started') {
          total.value = event.data.contentLength ?? null
        } else if (event.event === 'Progress') {
          downloaded.value += event.data.chunkLength
        } else if (event.event === 'Finished') {
          state.value = 'installing'
        }
      })
    } catch (reason) {
      error.value = errorText(reason)
      state.value = 'error'
      return
    }
    pending = null
    await discard(update).catch(() => {})
    // Windows 安装器自行重启，macOS/Linux 由应用重启。
    state.value = 'restart-required'
    await restart()
  }

  return {
    state,
    info,
    error,
    downloaded,
    total,
    busy,
    canInstall,
    check,
    install,
    restart,
  }
})
