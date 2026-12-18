<template>
  <div v-if="open" class="video-mask" @click.self="close">
    <section
      class="video-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="视频预览"
    >
      <header>
        <div class="video-title">
          <h3>视频预览</h3>
          <span v-if="name" class="video-name" :title="name">{{ name }}</span>
        </div>
        <button class="secondary small" title="关闭" @click="close">关闭</button>
      </header>

      <p class="hint">
        视频会先通过鉴权请求下载到本机内存再播放，超大文件可能占用较多内存；如播放失败，可关闭后使用「下载」并交给本地播放器打开。
      </p>

      <div v-if="loading" class="video-state">
        <div class="loading-line">
          <span>正在加载视频…</span>
          <span v-if="total > 0">
            {{ fmtBytes(received) }} / {{ fmtBytes(total) }}（{{ percent }}%）
          </span>
          <span v-else>{{ fmtBytes(received) }}</span>
        </div>
        <div class="progress-track">
          <div
            class="progress-fill"
            :style="{ width: total > 0 ? percent + '%' : '35%' }"
          ></div>
        </div>
        <button class="secondary small" @click="cancelLoad">取消加载</button>
      </div>

      <div v-else-if="error" class="video-state error-box" role="alert">
        <p>{{ error }}</p>
        <button class="secondary small" :disabled="!url" @click="start">重试</button>
      </div>

      <div v-else-if="objectUrl" class="player-box">
        <video
          :src="objectUrl"
          controls
          autoplay
          playsinline
          preload="auto"
        ></video>
      </div>

      <div v-else class="video-state">
        <span>暂无可播放的视频地址</span>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { fetch } from '@tauri-apps/plugin-http'

const props = withDefaults(
  defineProps<{
    open: boolean
    name?: string
    url?: string
    headers?: Record<string, string>
  }>(),
  { name: '', url: '', headers: () => ({}) },
)

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
}>()

const loading = ref(false)
const error = ref('')
const received = ref(0)
const total = ref(0)
const objectUrl = ref('')

let controller: AbortController | null = null
let runSeq = 0

const percent = computed(() => {
  if (total.value <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((received.value / total.value) * 100)))
})

function fmtBytes(bytes: number): string {
  const n = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function stopLoad() {
  if (controller) {
    controller.abort()
    controller = null
  }
}

function revokeObjectUrl() {
  if (objectUrl.value) {
    URL.revokeObjectURL(objectUrl.value)
    objectUrl.value = ''
  }
}

function resetState() {
  loading.value = false
  error.value = ''
  received.value = 0
  total.value = 0
}

function cancelLoad() {
  runSeq += 1
  stopLoad()
  revokeObjectUrl()
  resetState()
}

function close() {
  cancelLoad()
  emit('update:open', false)
}

async function start() {
  const seq = ++runSeq
  stopLoad()
  revokeObjectUrl()
  resetState()
  const url = String(props.url || '').trim()
  if (!url) {
    error.value = '缺少视频预览地址'
    return
  }
  loading.value = true
  const ctrl = new AbortController()
  controller = ctrl
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: { ...(props.headers || {}) },
      signal: ctrl.signal,
    })
    if (seq !== runSeq) {
      await resp.body?.cancel().catch(() => {})
      return
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {})
      if (resp.status === 401) {
        throw new Error('登录状态可能已过期，请关闭后重新点击视频预览')
      }
      if (resp.status === 403) {
        throw new Error('没有权限播放该视频')
      }
      if (resp.status === 404) {
        throw new Error('视频不存在或转换结果已失效')
      }
      throw new Error(`加载视频失败（HTTP ${resp.status}）`)
    }
    const length = resp.headers.get('content-length')
    if (length && Number.isFinite(Number(length)) && Number(length) > 0) {
      total.value = Number(length)
    }
    const contentType = resp.headers.get('content-type') || 'video/mp4'
    const reader = resp.body?.getReader()
    const parts: Uint8Array[] = []
    if (reader) {
      try {
        while (true) {
          if (ctrl.signal.aborted || seq !== runSeq) {
            throw new Error('已取消加载')
          }
          const chunk = await reader.read()
          if (chunk.done) break
          if (chunk.value?.byteLength) {
            parts.push(chunk.value)
            received.value += chunk.value.byteLength
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer())
      parts.push(buf)
      received.value = buf.byteLength
    }
    if (seq !== runSeq || ctrl.signal.aborted) return
    const blob = new Blob(parts as BlobPart[], { type: contentType })
    objectUrl.value = URL.createObjectURL(blob)
    loading.value = false
  } catch (e: any) {
    if (seq !== runSeq) return
    loading.value = false
    const message = e instanceof Error ? e.message : String(e || '')
    if (ctrl.signal.aborted || /aborted|aborterror|已取消/i.test(message)) {
      return
    }
    error.value = message || '加载视频失败'
  } finally {
    if (controller === ctrl) controller = null
  }
}

watch(
  () => [props.open, props.url] as const,
  ([open]) => {
    if (open) {
      void start()
    } else {
      runSeq += 1
      stopLoad()
      revokeObjectUrl()
      resetState()
    }
  },
)

onBeforeUnmount(() => {
  runSeq += 1
  stopLoad()
  revokeObjectUrl()
})
</script>

<style scoped>
.video-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.video-dialog {
  width: min(880px, 94vw);
  max-height: 92vh;
  overflow: auto;
  padding: 18px 20px;
  background: var(--surface);
  border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.video-dialog header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.video-title {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.video-title h3 {
  font-size: 15px;
  white-space: nowrap;
}
.video-name {
  font-size: 12px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hint {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}
.video-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 18px 8px;
  font-size: 13px;
  color: var(--text-muted);
}
.loading-line {
  width: 100%;
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.progress-track {
  width: 100%;
  height: 6px;
  border-radius: 3px;
  background: var(--bg-subtle);
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  background: var(--primary);
  transition: width 0.2s ease;
}
.error-box {
  color: var(--danger);
}
.error-box p {
  text-align: center;
  line-height: 1.6;
}
.player-box {
  background: #000;
  border-radius: 8px;
  overflow: hidden;
}
.player-box video {
  display: block;
  width: 100%;
  max-height: 70vh;
  background: #000;
}
</style>
