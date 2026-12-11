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
      <span class="tool-divider"></span>
      <div class="tool-group">
        <button :disabled="downloading || loading || !!error" :title="downloadHint" aria-label="下载图片" @click="download"><AppIcon name="download" /></button>
      </div>
      <span class="gallery-title">{{ currentName }} · {{ index + 1 }} / {{ images.length }}</span>
    </header>

    <div class="gallery-image" @click.self="emit('close')" @contextmenu.prevent="openMenu">
      <p v-if="loading" class="gallery-state">图片加载中…</p>
      <p v-else-if="error" class="gallery-state" role="alert">{{ error }} <button @click="load">重试</button></p>
      <img v-else class="gallery-img" :src="url" :alt="currentName" :style="{ transform: `scale(${scale}) rotate(${rotation}deg)` }" />
      <!-- 左右切换固定在界面两侧：不跟随图片尺寸/位置移动 -->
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
    <p v-if="downloadMessage" class="gallery-toast" role="status">{{ downloadMessage }}</p>
    <!-- 预览窗口没有系统菜单栏，右键菜单自己实现，不依赖 WebView 原生菜单 -->
    <div v-if="menu.open" class="gallery-menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }" @mousedown.stop @contextmenu.prevent>
      <button :disabled="downloading || loading || !!error" @click="closeMenu(); download()"><AppIcon name="download" />{{ downloading ? '保存中…' : '保存图片' }}</button>
      <button :disabled="loading || !!error" @click="copyImage"><AppIcon name="image" />复制图片</button>
      <button @click="copyName"><AppIcon name="link" />复制文件名</button>
    </div>
    <div v-if="menu.open" class="menu-mask" @mousedown="closeMenu" @contextmenu.prevent="closeMenu"></div>
  </div>
</template>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { getImageUrl } from '../services/im/media'
import { useDownloadsStore } from '../stores/downloads'
import type { PreviewImage } from '../services/previewWindow'
const props = defineProps<{ images: PreviewImage[]; initialIndex: number; initialName: string }>()
const emit = defineEmits<{ close: [] }>()
const downloads = useDownloadsStore()
const index = ref(Math.max(0, props.initialIndex))
const url = ref('')
const loading = ref(false)
const error = ref('')
const scale = ref(1)
const rotation = ref(0)
const downloading = ref(false)
const downloadMessage = ref('')
const currentName = computed(() => props.images[index.value]?.fileName || props.initialName || '图片')
const currentImage = computed(() => props.images[index.value])
const downloadHint = computed(() => currentImage.value?.dataUrl ? '保存图片' : '保存到下载目录')
/** 右键菜单：预览窗口没有系统菜单栏，WebView 自带的右键菜单也不要依赖，全部自己画。 */
const menu = reactive({ open: false, x: 0, y: 0 })
let toastTimer: ReturnType<typeof setTimeout> | undefined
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
function flash(text: string) {
  downloadMessage.value = text
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { downloadMessage.value = '' }, 2600)
}
/**
 * 保存当前图片。
 * 下载目录由后端定（与聊天附件一致），所以走 `attachment_download_*` 落到下载目录；
 * 只有 data URL（头像等主窗口 blob 转来的）走系统另存为对话框。
 */
async function download() {
  const image = currentImage.value
  if (!image || downloading.value) return
  downloading.value = true
  try {
    if (image.dataUrl) {
      const path = await invoke<string | null>('save_data_url', {
        dataUrl: image.dataUrl,
        name: image.fileName || '图片.png',
      })
      flash(path ? '已保存' : '已取消保存')
      return
    }
    const saved = await downloads.start(image)
    flash('已保存到 ' + saved.path)
  } catch (e: any) {
    flash('保存失败：' + String(e?.message || e || '未知错误'))
  } finally {
    downloading.value = false
  }
}
async function copyImage() {
  closeMenu()
  const image = currentImage.value
  if (!image || !url.value) return
  try {
    const blob = await fetch(url.value).then(r => r.blob())
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      flash('当前系统不支持复制图片')
      return
    }
    const type = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png'
    await navigator.clipboard.write([new ClipboardItem({ [type]: blob })])
    flash('已复制图片')
  } catch {
    flash('复制失败')
  }
}
async function copyName() {
  closeMenu()
  try {
    await navigator.clipboard.writeText(currentName.value)
    flash('已复制文件名')
  } catch {
    flash('复制失败')
  }
}
function openMenu(event: MouseEvent) {
  event.preventDefault()
  // 贴着鼠标右下展开，超出窗口时往回收，避免菜单被裁掉。
  const width = 168
  const height = 132
  menu.x = Math.min(event.clientX, Math.max(0, window.innerWidth - width - 8))
  menu.y = Math.min(event.clientY, Math.max(0, window.innerHeight - height - 8))
  menu.open = true
}
function closeMenu() {
  menu.open = false
}
function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    if (menu.open) { closeMenu(); return }
    emit('close')
  }
  if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1) }
  if (event.key === 'ArrowRight') { event.preventDefault(); move(1) }
}
function onWindowDown() { if (menu.open) closeMenu() }
function onWindowBlur() { closeMenu() }
/** 右键菜单里恢复系统菜单栏项（复制/粘贴/全选）的快捷键，否则 ⌘C 等在这里会失灵。 */
async function onKeyShortcut(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey)) return
  const key = event.key.toLowerCase()
  const target = event.target as HTMLElement | null
  const editing = !!target?.closest('input, textarea, [contenteditable="true"]')
  if (key === 'c' && !editing) { event.preventDefault(); await copyImage() }
  if (key === 's') { event.preventDefault(); await download() }
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  window.addEventListener('keydown', onKeyShortcut)
  window.addEventListener('mousedown', onWindowDown)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('resize', closeMenu)
  // 预览窗口只拿到图片元数据，图片由窗口自己回源（主窗口的 blob URL 跨窗口无效）。
  void load()
})
onUnmounted(() => {
  generation++
  if (toastTimer) clearTimeout(toastTimer)
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('keydown', onKeyShortcut)
  window.removeEventListener('mousedown', onWindowDown)
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('resize', closeMenu)
})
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
.gallery-image { position: relative; flex: 1; min-height: 0; display: grid; place-items: center; overflow: auto; padding: 16px 76px 20px; }
.gallery-img { display: block; max-width: calc(100vw - 152px); max-height: calc(100vh - var(--titlebar-height) - 36px); object-fit: contain; }
/* 左右切换固定在界面两侧：悬停在图片区域任意位置即浮出，不随图片尺寸/位置移动 */
.image-nav {
  position: absolute; top: 50%; transform: translateY(-50%); z-index: 1;
  width: 40px; height: 40px; padding: 0; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--surface); color: var(--text-muted);
  border: 1px solid var(--border); box-shadow: var(--shadow-1);
  opacity: 0; pointer-events: none; transition: opacity 0.15s, color 0.15s;
}
.image-nav:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.image-nav.previous { left: 20px; }
.image-nav.next { right: 20px; }
.gallery-image:hover .image-nav { opacity: 1; pointer-events: auto; }
.gallery-image:hover .image-nav:disabled { opacity: 0.35; pointer-events: none; }
.image-nav:focus-visible { opacity: 1; pointer-events: auto; }
.gallery-state { margin: 0; font-size: 13px; color: var(--text-muted); }
.gallery-state button { margin-left: 6px; padding: 4px 10px; border-radius: 6px; background: var(--primary); color: #fff; }
.gallery-toast {
  position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 3;
  margin: 0; max-width: min(560px, calc(100vw - 48px)); padding: 8px 14px; border-radius: 8px;
  background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-1);
  font-size: 12px; color: var(--text); overflow-wrap: anywhere;
}
.menu-mask { position: fixed; inset: 0; z-index: 4; }
.gallery-menu {
  position: fixed; z-index: 5; min-width: 168px; padding: 4px; border-radius: 8px;
  background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-1);
  display: flex; flex-direction: column;
}
.gallery-menu button {
  display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; border-radius: 6px;
  background: transparent; color: var(--text); font-size: 13px; text-align: left; white-space: nowrap;
}
.gallery-menu button:hover:not(:disabled) { background: var(--hover); }
.gallery-menu button:disabled { opacity: 0.35; }
</style>
