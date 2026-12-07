<template>
  <div class="image-gallery" role="dialog" aria-label="图片查看器">
    <header class="gallery-toolbar" data-tauri-drag-region="deep">
      <div class="tool-group">
        <button :disabled="index <= 0 || loading" title="上一张（←）" aria-label="上一张" @click="move(-1)"><AppIcon name="chevronLeft" /></button>
        <button :disabled="index >= images.length - 1 || loading" title="下一张（→）" aria-label="下一张" @click="move(1)"><AppIcon name="chevronRight" /></button>
      </div>
      <span class="tool-divider"></span>
      <div class="tool-group">
        <button :disabled="scale <= 0.25" title="缩小" aria-label="缩小" @click="scale = Math.max(0.25, scale - 0.25)"><AppIcon name="zoomOut" /></button>
        <button :disabled="scale >= 4" title="放大" aria-label="放大" @click="scale = Math.min(4, scale + 0.25)"><AppIcon name="zoomIn" /></button>
        <button title="复位" aria-label="复位" @click="resetView"><AppIcon name="fit" /></button>
        <button title="旋转 90°" aria-label="旋转" @click="rotation += 90"><AppIcon name="refresh" /></button>
      </div>
      <span class="gallery-title">{{ currentName }} · {{ index + 1 }} / {{ images.length }}</span>
    </header>

    <div class="gallery-image" @click.self="emit('close')">
      <!-- 左右导航只跟随图片本身：鼠标移到图片上才浮出来，移到空白处即隐藏 -->
      <p v-if="loading" class="gallery-state">图片加载中…</p>
      <p v-else-if="error" class="gallery-state" role="alert">{{ error }} <button @click="load">重试</button></p>
      <div v-else class="image-frame">
        <img :src="url" :alt="currentName" :style="{ transform: `scale(${scale}) rotate(${rotation}deg)` }" />
        <button
          v-if="images.length > 1"
          class="image-nav previous"
          :disabled="index <= 0"
          title="上一张（←）"
          aria-label="上一张"
          @click.stop="move(-1)"
        ><AppIcon name="chevronLeft" /></button>
        <button
          v-if="images.length > 1"
          class="image-nav next"
          :disabled="index >= images.length - 1"
          title="下一张（→）"
          aria-label="下一张"
          @click.stop="move(1)"
        ><AppIcon name="chevronRight" /></button>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { getImageUrl } from '../services/im/media'
import type { PreviewImage } from '../services/previewWindow'
const props = defineProps<{ images: PreviewImage[]; initialIndex: number; initialName: string }>()
const emit = defineEmits<{ close: [] }>()
const index = ref(Math.max(0, props.initialIndex))
const url = ref('')
const loading = ref(false)
const error = ref('')
const scale = ref(1)
const rotation = ref(0)
const currentName = computed(() => props.images[index.value]?.fileName || props.initialName || '图片')
let generation = 0
async function load() {
  const image = props.images[index.value]
  if (!image) return
  const request = ++generation
  loading.value = true
  error.value = ''
  scale.value = 1
  rotation.value = 0
  try { const result = image.dataUrl || await getImageUrl(image); if (request === generation) url.value = result }
  catch { if (request === generation) { url.value = ''; error.value = '图片加载失败' } }
  finally { if (request === generation) loading.value = false }
}
function move(step: number) {
  const next = index.value + step
  if (loading.value || next < 0 || next >= props.images.length) return
  index.value = next
  void load()
}
function resetView() {
  scale.value = 1
  rotation.value = 0
}
function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape') emit('close')
  if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1) }
  if (event.key === 'ArrowRight') { event.preventDefault(); move(1) }
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  // 预览窗口只拿到图片元数据，图片由窗口自己回源（主窗口的 blob URL 跨窗口无效）。
  void load()
})
onUnmounted(() => { generation++; window.removeEventListener('keydown', onKey) })
</script>
<style scoped>
.image-gallery { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--text); }
.gallery-toolbar {
  flex: none; height: var(--titlebar-height); display: flex; align-items: center; gap: 6px;
  /* 左侧留给 macOS 红绿灯，与其它页面的自绘标题栏一致 */
  padding: 0 16px 0 84px; background: var(--panel); border-bottom: 1px solid var(--border);
}
.tool-group { display: flex; align-items: center; gap: 2px; }
.gallery-toolbar button {
  width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border-radius: 7px; background: transparent; color: var(--text-muted);
}
.gallery-toolbar button:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.gallery-toolbar button:disabled { opacity: 0.35; }
.tool-divider { width: 1px; height: 20px; margin: 0 6px; background: var(--border); }
.gallery-title { margin-left: auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--text-muted); }
.gallery-image { position: relative; flex: 1; min-height: 0; display: grid; place-items: center; overflow: auto; padding: 16px 20px 20px; }
.image-frame { position: relative; line-height: 0; }
.image-frame img { display: block; max-width: calc(100vw - 40px); max-height: calc(100vh - var(--titlebar-height) - 36px); object-fit: contain; }
/* 左右切换：只跟着图片本身，鼠标在图片上才浮出来，不占图片空间 */
.image-nav {
  position: absolute; top: 50%; transform: translateY(-50%); z-index: 1;
  width: 40px; height: 40px; padding: 0; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--surface); color: var(--text-muted);
  border: 1px solid var(--border); box-shadow: var(--shadow-1);
  opacity: 0; pointer-events: none; transition: opacity 0.15s, color 0.15s;
}
.image-nav:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.image-nav.previous { left: 8px; }
.image-nav.next { right: 8px; }
.image-frame:hover .image-nav { opacity: 1; pointer-events: auto; }
.image-frame:hover .image-nav:disabled { opacity: 0.35; pointer-events: none; }
.image-nav:focus-visible { opacity: 1; pointer-events: auto; }
.gallery-state { margin: 0; font-size: 13px; color: var(--text-muted); }
.gallery-state button { margin-left: 6px; padding: 4px 10px; border-radius: 6px; background: var(--primary); color: #fff; }
</style>
