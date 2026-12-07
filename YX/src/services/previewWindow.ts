/**
 * 独立图片预览窗口。
 *
 * 主窗口只负责收集当前会话里的图片并请求开窗；图片元数据由 Rust 侧按窗口标签暂存，
 * 预览窗口自己按 `downloadUrl` 重新取图（主窗口里的 blob URL 不能跨窗口复用）。
 * 头像这类只有主窗口 blob 地址的图片，由调用方先转成 data URL 放进 `dataUrl`。
 */
import { invoke } from '@tauri-apps/api/core'
import type { ImageMeta } from './im/content'

/** 预览窗口里的一张图：`dataUrl` 有值时直接显示，不再走存储服务。 */
export interface PreviewImage extends ImageMeta {
  dataUrl?: string
}

export interface ImagePreviewSeed {
  images: PreviewImage[]
  index: number
}

/** 预览窗口内容被替换时发给窗口的事件；窗口收到后重新 `loadImagePreviewSeed`。 */
export const IMAGE_PREVIEW_REFRESH_EVENT = 'image-preview:refresh'

/** 打开（或复用）预览窗口；`title` 同时用作窗口标题。 */
export function openImagePreviewWindow(title: string, seed: ImagePreviewSeed): Promise<void> {
  return invoke('image_preview_open', { title, seed })
}

/** 预览窗口加载时取自己要显示的内容；取不到说明窗口是手工打开的。 */
export function loadImagePreviewSeed(): Promise<ImagePreviewSeed | null> {
  return invoke<ImagePreviewSeed | null>('image_preview_seed')
}

/** 预览窗口点关闭时调用；销毁由 Rust 侧完成。 */
export function closeImagePreviewWindow(): Promise<void> {
  return invoke('image_preview_close')
}

/** 把窗口内已取到的 blob URL 转成 data URL，供另一个窗口显示。 */
export function toDataUrl(src: string): Promise<string> {
  return fetch(src)
    .then(response => response.blob())
    .then(
      blob =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => reject(reader.error || new Error('读取图片失败'))
          reader.readAsDataURL(blob)
        }),
    )
}
