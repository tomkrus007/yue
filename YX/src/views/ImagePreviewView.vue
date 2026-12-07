<template>
  <div class="preview-page">
    <ImageGallery
      v-if="ready"
      :key="generation"
      :images="images"
      :initial-index="index"
      :initial-name="initialName"
      @close="close"
    />
    <p v-else class="preview-state">{{ error || '正在准备图片预览…' }}</p>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { listen } from '@tauri-apps/api/event'
import ImageGallery from '../components/ImageGallery.vue'
import {
  IMAGE_PREVIEW_REFRESH_EVENT,
  closeImagePreviewWindow,
  loadImagePreviewSeed,
  type PreviewImage,
} from '../services/previewWindow'

const images = ref<PreviewImage[]>([])
const index = ref(0)
const initialName = ref('图片')
const ready = ref(false)
const error = ref('')
/** 复用同一个窗口时靠它重建 ImageGallery，重置缩放/旋转/当前索引。 */
const generation = ref(0)
let unlisten: (() => void) | undefined

async function refresh() {
  try {
    const seed = await loadImagePreviewSeed()
    if (!seed || !seed.images.length) {
      ready.value = false
      error.value = '图片已失效，请回到聊天页重新点开'
      return
    }
    const target = Math.min(Math.max(0, seed.index), seed.images.length - 1)
    images.value = seed.images
    index.value = target
    initialName.value = seed.images[target]?.fileName || '图片'
    error.value = ''
    ready.value = true
    generation.value += 1
  } catch (e: any) {
    ready.value = false
    error.value = e?.message || '预览窗口加载失败'
  }
}

function close() {
  void closeImagePreviewWindow().catch(() => {})
}

onMounted(async () => {
  // 先挂监听再取内容：复用窗口时 Rust 会发刷新事件，事件丢了也能取到最新内容。
  unlisten = await listen(IMAGE_PREVIEW_REFRESH_EVENT, () => void refresh())
  await refresh()
})

onUnmounted(() => unlisten?.())
</script>

<style scoped>
.preview-page { position: fixed; inset: 0; background: var(--bg); color: var(--text); }
.preview-state { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; font-size: 13px; color: var(--text-muted); }
</style>
