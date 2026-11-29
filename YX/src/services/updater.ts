/**
 * 在线更新封装。
 *
 * 检查/下载走 Tauri 官方 updater 插件自己的网络栈（GitHub Release 公网），
 * 不经 `plugin-http`、不需要 http 白名单。更新源是 Release 上的静态 `latest.json`，
 * 签名用客户端内嵌公钥校验（见 `doc/在线更新机制与实现设计.md`）。
 */
import { invoke } from '@tauri-apps/api/core'
import { check, type DownloadEvent, type Update } from '@tauri-apps/plugin-updater'

export type { DownloadEvent, Update }

/** 检查配置端点是否有可用更新；无更新返回 `null`。 */
export async function checkForUpdate(): Promise<Update | null> {
  return check()
}

/** 下载并安装；进度经 `onEvent` 上抛（Started / Progress / Finished）。 */
export async function downloadAndInstall(
  update: Update,
  onEvent: (event: DownloadEvent) => void,
): Promise<void> {
  await update.downloadAndInstall(onEvent)
}

/** 放弃一次已发现的更新，释放后端资源。 */
export async function discard(update: Update): Promise<void> {
  await update.close()
}

/** 安装完成后重启应用（macOS/Linux 的 updater 不会自动重启）。 */
export async function restartApp(): Promise<void> {
  await invoke('restart_app')
}
