/**
 * 传输设置统一读写（localStorage）。
 *
 * - 上传限速：`yx.transfer.uploadRateKbps`（KB/s，0/空=不限）
 * - 下载限速：`yx.transfer.downloadRateKbps`（KB/s，0/空=不限）
 * - 上传并发：复用现有 `yx.upload.concurrency`（1–4，默认 2）
 *
 * 变更时向 window 派发事件，传输中心、上传 store 与下载节流可在运行中刷新。
 * 非法/负数/非数字输入统一回落为 0（不限）。
 */
export const TRANSFER_SETTINGS_EVENT = 'yx-transfer-settings-change'

export const UPLOAD_RATE_KEY = 'yx.transfer.uploadRateKbps'
export const DOWNLOAD_RATE_KEY = 'yx.transfer.downloadRateKbps'
export const UPLOAD_CONCURRENCY_KEY = 'yx.upload.concurrency'

export const UPLOAD_CONCURRENCY_MIN = 1
export const UPLOAD_CONCURRENCY_MAX = 4
export const UPLOAD_CONCURRENCY_DEFAULT = 2

export type TransferSettingKind = 'upload' | 'download' | 'concurrency'

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* 配额/隐私模式等失败时忽略，仅本次运行生效 */
  }
}

function normalizeKbps(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isFinite(num) || num <= 0) return 0
  // 保留最多两位小数，避免 0.0000001 这类噪声值。
  return Math.round(num * 100) / 100
}

function readKbps(key: string): number {
  const raw = readStorage(key)
  if (raw === null || raw.trim() === '') return 0
  return normalizeKbps(raw)
}

function notify(kind: TransferSettingKind): void {
  try {
    window.dispatchEvent(new CustomEvent(TRANSFER_SETTINGS_EVENT, { detail: { kind } }))
  } catch {
    /* 非浏览器环境忽略 */
  }
}

export function getUploadRateKbps(): number {
  return readKbps(UPLOAD_RATE_KEY)
}

/** 上传限速（字节/秒）；0 表示不限。 */
export function getUploadRateBytesPerSec(): number {
  return Math.floor(getUploadRateKbps() * 1024)
}

export function setUploadRateKbps(value: number | string): number {
  const next = normalizeKbps(value)
  writeStorage(UPLOAD_RATE_KEY, String(next))
  notify('upload')
  return next
}

export function getDownloadRateKbps(): number {
  return readKbps(DOWNLOAD_RATE_KEY)
}

/** 下载限速（字节/秒）；0 表示不限。 */
export function getDownloadRateBytesPerSec(): number {
  return Math.floor(getDownloadRateKbps() * 1024)
}

export function setDownloadRateKbps(value: number | string): number {
  const next = normalizeKbps(value)
  writeStorage(DOWNLOAD_RATE_KEY, String(next))
  notify('download')
  return next
}

export function clampUploadConcurrency(value: number): number {
  if (!Number.isFinite(value)) return UPLOAD_CONCURRENCY_DEFAULT
  return Math.min(
    UPLOAD_CONCURRENCY_MAX,
    Math.max(UPLOAD_CONCURRENCY_MIN, Math.round(value)),
  )
}

export function getUploadConcurrency(): number {
  const raw = readStorage(UPLOAD_CONCURRENCY_KEY)
  if (raw === null || raw.trim() === '') return UPLOAD_CONCURRENCY_DEFAULT
  const num = Number(raw)
  if (!Number.isFinite(num) || num < UPLOAD_CONCURRENCY_MIN || num > UPLOAD_CONCURRENCY_MAX) {
    return UPLOAD_CONCURRENCY_DEFAULT
  }
  return clampUploadConcurrency(num)
}

export function setUploadConcurrency(value: number): number {
  const next = clampUploadConcurrency(value)
  writeStorage(UPLOAD_CONCURRENCY_KEY, String(next))
  notify('concurrency')
  return next
}

/** 订阅传输设置变更；返回取消订阅函数。 */
export function onTransferSettingsChange(
  handler: (kind: TransferSettingKind) => void,
): () => void {
  const listener = (event: Event) => {
    const kind = (event as CustomEvent<{ kind?: TransferSettingKind }>).detail?.kind
    handler(kind === 'upload' || kind === 'download' || kind === 'concurrency' ? kind : 'upload')
  }
  try {
    window.addEventListener(TRANSFER_SETTINGS_EVENT, listener)
  } catch {
    /* ignore */
  }
  return () => {
    try {
      window.removeEventListener(TRANSFER_SETTINGS_EVENT, listener)
    } catch {
      /* ignore */
    }
  }
}
