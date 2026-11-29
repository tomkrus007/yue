/**
 * 在线更新状态机。
 *
 * 只做「检查 → 发现 → 下载安装 → 重启」这一条单向流程：
 * - 检查结果要么 `available`（可安装）要么 `up-to-date`（已是最新）；
 * - 下载/安装只在用户点「下载并安装」后发生，自动检查永不自动安装。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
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

  /** 已发现的更新资源；下载安装后或重新检查前释放。 */
  let pending: Update | null = null

  function busy(): boolean {
    return ['checking', 'downloading', 'installing'].includes(state.value)
  }

  async function release() {
    if (pending) {
      const update = pending
      pending = null
      try {
        await discard(update)
      } catch {
        // 资源释放失败不影响状态
      }
    }
  }

  async function check(): Promise<void> {
    if (busy()) return
    await release()
    state.value = 'checking'
    error.value = ''
    info.value = null
    try {
      const found = await checkForUpdate()
      pending = found
      if (found) {
        info.value = {
          version: found.version,
          currentVersion: found.currentVersion,
          body: found.body ?? null,
          date: found.date ?? null,
        }
        state.value = 'available'
      } else {
        state.value = 'up-to-date'
      }
    } catch (reason) {
      error.value = errorText(reason)
      state.value = 'error'
    }
  }

  async function install(): Promise<void> {
    if (!pending || state.value !== 'available') return
    downloaded.value = 0
    total.value = null
    error.value = ''
    state.value = 'downloading'
    try {
      await downloadAndInstall(pending, (event: DownloadEvent) => {
        if (event.event === 'Started') {
          total.value = event.data.contentLength ?? null
        } else if (event.event === 'Progress') {
          downloaded.value += event.data.chunkLength
        } else if (event.event === 'Finished') {
          state.value = 'installing'
        }
      })
      pending = null
      state.value = 'installing'
      // macOS/Linux 要重启才运行新版本；Windows 安装器会自己重启，这里不会执行到。
      await restartApp()
    } catch (reason) {
      error.value = errorText(reason)
      state.value = 'error'
    }
  }

  return {
    state,
    info,
    error,
    downloaded,
    total,
    check,
    install,
  }
})
