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

/**
 * 把 updater 的原始报错翻成用户能看懂、能行动的文案。
 *
 * 插件的错误全是固定英文：`Error::ReleaseNotFound` 的 Display 就是
 * 「Could not fetch a valid release JSON from the remote」，而它既可能是
 * 「Release 还没挂上 latest.json」（发版窗口期，CI 已改成草稿发布），也可能是
 * 断网/代理/TLS。把原文直接甩到界面上用户没法判断要不要重试。
 * 原文只进控制台，界面给可行动提示。
 */
function toUserError(error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error)
  console.warn('[updater]', error)
  // 端点返回非 2xx，或响应体不是可解析的清单
  if (/valid release JSON from the remote/i.test(raw)) {
    return new Error('暂时无法获取更新信息，请稍后重试')
  }
  // 下载包与内嵌公钥对不上：CI 换过签名私钥，或包被篡改
  if (/signature/i.test(raw)) {
    return new Error('更新包校验失败，请到 Release 页面手动下载安装')
  }
  // reqwest 侧的网络错误：断网、代理、TLS 握手
  if (/error sending request|timed out|dns|connection|certificate|proxy/i.test(raw)) {
    return new Error('网络异常，无法连接更新服务器，请检查网络后重试')
  }
  // 装在 /Applications 时替换 bundle 要管理员授权，用户点了取消
  if (/authentication failed or was cancelled/i.test(raw)) {
    return new Error('已取消授权，更新未安装')
  }
  return new Error(`更新失败：${raw}`)
}

/** 检查配置端点是否有可用更新；无更新返回 `null`。 */
export async function checkForUpdate(): Promise<Update | null> {
  try {
    return await check()
  } catch (error) {
    throw toUserError(error)
  }
}

/** 下载并安装；进度经 `onEvent` 上抛（Started / Progress / Finished）。 */
export async function downloadAndInstall(
  update: Update,
  onEvent: (event: DownloadEvent) => void,
): Promise<void> {
  try {
    await update.downloadAndInstall(onEvent)
  } catch (error) {
    throw toUserError(error)
  }
}

/** 放弃一次已发现的更新，释放后端资源。 */
export async function discard(update: Update): Promise<void> {
  await update.close()
}

/** 安装完成后重启应用（macOS/Linux 的 updater 不会自动重启）。 */
export async function restartApp(): Promise<void> {
  await invoke('restart_app')
}
