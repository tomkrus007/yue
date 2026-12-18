<template>
  <div v-if="open" class="prop-mask" @click.self="close">
    <section class="prop-dialog" role="dialog" aria-modal="true" aria-label="属性">
      <header>
        <h3>属性</h3>
        <div class="header-actions">
          <button
            type="button"
            class="secondary small"
            :disabled="loading || !item"
            title="刷新属性"
            @click="load"
          >
            刷新
          </button>
          <button
            type="button"
            class="secondary small"
            title="关闭"
            aria-label="关闭"
            @click="close"
          >
            <AppIcon name="close" />
          </button>
        </div>
      </header>

      <div v-if="item" class="prop-target">
        <div class="target-name">{{ displayName }}</div>
        <div class="hint">
          {{ item.type === 'D' ? '文件夹属性（只读）' : '文件属性（只读）' }}
        </div>
      </div>

      <div v-if="loading" class="state">加载中…</div>
      <div v-else-if="error" class="prop-error" role="alert">
        <span>{{ error }}</span>
        <button
          type="button"
          class="secondary small"
          :disabled="loading"
          @click="load"
        >
          重试
        </button>
      </div>
      <template v-else-if="item">
        <div class="prop-section">
          <div class="section-title">基本信息</div>
          <div class="prop-list">
            <div class="prop-row">
              <span class="prop-label">名称</span>
              <span class="prop-value">{{ displayName }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">类型</span>
              <span class="prop-value">{{ typeLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">大小</span>
              <span class="prop-value">{{ sizeLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">所在路径</span>
              <span class="prop-value path-value" :title="pathLabel">
                {{ pathLabel }}
              </span>
            </div>
            <div class="prop-row">
              <span class="prop-label">创建人</span>
              <span class="prop-value" :title="creatorLabel">
                {{ creatorLabel }}
              </span>
            </div>
            <div class="prop-row">
              <span class="prop-label">创建时间</span>
              <span class="prop-value">{{ createdAtLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">修改人</span>
              <span class="prop-value" :title="updaterLabel">
                {{ updaterLabel }}
              </span>
            </div>
            <div class="prop-row">
              <span class="prop-label">修改时间</span>
              <span class="prop-value">{{ updatedAtLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">下载次数</span>
              <span class="prop-value">{{ downloadCountLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">预览次数</span>
              <span class="prop-value">{{ previewCountLabel }}</span>
            </div>
          </div>
        </div>

        <div v-if="item.type === 'D'" class="prop-section">
          <div class="section-head">
            <div class="section-title">目录统计</div>
            <button
              v-if="statsError"
              type="button"
              class="secondary small"
              :disabled="statsLoading"
              @click="retryStats"
            >
              重试
            </button>
          </div>
          <div v-if="statsLoading" class="state small-state">统计中…</div>
          <div
            v-else-if="statsError"
            class="prop-error small-error"
            role="alert"
          >
            {{ statsError }}
          </div>
          <div v-else class="prop-list">
            <div class="prop-row">
              <span class="prop-label">文件数</span>
              <span class="prop-value">{{ fileCountLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">子目录数</span>
              <span class="prop-value">{{ dirCountLabel }}</span>
            </div>
            <div class="prop-row">
              <span class="prop-label">总大小</span>
              <span class="prop-value">{{ totalSizeLabel }}</span>
            </div>
          </div>
        </div>
      </template>
      <div v-else class="state">请选择要查看属性的文件或文件夹</div>

      <footer>
        <button type="button" class="secondary small" @click="close">
          关闭
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  dirStatistics,
  fileInfo,
  folderInfo,
  type DiskDirStatistics,
  type DiskFileInfo,
} from '../services/disk-misc'

interface PropertyItem {
  id: string
  name?: string
  type: 'D' | 'F'
}

const props = defineProps<{
  open: boolean
  item: PropertyItem | null
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
}>()

const info = ref<DiskFileInfo | null>(null)
const stats = ref<DiskDirStatistics | null>(null)
const loading = ref(false)
const error = ref('')
const statsLoading = ref(false)
const statsError = ref('')
let loadSeq = 0

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function pickString(obj: DiskFileInfo | null, keys: string[]): string {
  if (!obj) return ''
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function pickPerson(
  obj: DiskFileInfo | null,
  directKeys: string[],
  nestedKeys: string[],
): string {
  if (!obj) return ''
  const direct = pickString(obj, directKeys)
  if (direct) return direct
  for (const key of nestedKeys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (isRecord(value)) {
      const name =
        value.name || value.userName || value.displayName || value.loginId
      if (typeof name === 'string' && name.trim()) return name.trim()
    }
  }
  return ''
}

function pickNumber(
  obj: DiskFileInfo | DiskDirStatistics | null,
  keys: string[],
): number | null {
  if (!obj) return null
  const record = obj as Record<string, unknown>
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value)
      if (Number.isFinite(n)) return n
    }
  }
  return null
}

function formatSizeNumber(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatSize(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-'
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return '-'
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return trimmed
    return formatSizeNumber(Number(trimmed))
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '-'
  }
  return formatSizeNumber(value)
}

function formatDateTime(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-'
  let date: Date | null = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 1e12 ? value * 1000 : value)
  } else if (typeof value === 'string') {
    const raw = value.trim()
    if (!raw) return '-'
    if (/^\d+$/.test(raw)) {
      const n = Number(raw)
      date = new Date(n < 1e12 ? n * 1000 : n)
    } else {
      const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T')
      const parsed = Date.parse(normalized)
      if (Number.isFinite(parsed)) date = new Date(parsed)
      else {
        const fallback = Date.parse(raw)
        if (Number.isFinite(fallback)) date = new Date(fallback)
      }
      if (!date) return raw
    }
  }
  if (!date || Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

const displayName = computed(() => {
  const fromInfo = pickString(info.value, ['name', 'fileName', 'dataName'])
  return fromInfo || props.item?.name || props.item?.id || '-'
})

const extension = computed(() => {
  const fromInfo = pickString(info.value, ['fileExt', 'extension', 'ext'])
    .replace(/^\./, '')
    .toLowerCase()
  if (fromInfo) return fromInfo
  const name = displayName.value
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1
    ? name.slice(dot + 1).toLowerCase()
    : ''
})

const typeLabel = computed(() => {
  if (props.item?.type === 'D') return '文件夹'
  if (info.value?.type === 'D' || info.value?.resourceType === 'D') {
    return '文件夹'
  }
  const ext = extension.value
  const labels: Record<string, string> = {
    xls: 'Excel 工作表',
    xlsx: 'Excel 工作表',
    doc: 'Word 文档',
    docx: 'Word 文档',
    wps: 'Word 文档',
    ppt: 'PowerPoint 演示文稿',
    pptx: 'PowerPoint 演示文稿',
    pdf: 'PDF 文档',
    txt: '文本文件',
    jpg: '图片文件',
    jpeg: '图片文件',
    png: '图片文件',
    gif: '图片文件',
    bmp: '图片文件',
    webp: '图片文件',
    svg: '图片文件',
    mp4: '视频文件',
    mov: '视频文件',
    avi: '视频文件',
    mkv: '视频文件',
    wmv: '视频文件',
    flv: '视频文件',
    mp3: '音频文件',
    wav: '音频文件',
    m4a: '音频文件',
    flac: '音频文件',
    ogg: '音频文件',
    zip: '压缩文件',
    rar: '压缩文件',
    '7z': '压缩文件',
    tar: '压缩文件',
    gz: '压缩文件',
  }
  if (ext && labels[ext]) return labels[ext]!
  return ext ? `${ext.toUpperCase()} 文件` : '文件'
})

const sizeLabel = computed(() => {
  if (props.item?.type === 'D') {
    const total = pickNumber(stats.value, ['totalSize', 'size', 'totalFileSize'])
    if (total !== null) return formatSize(total)
    const fallback = info.value?.size ?? info.value?.fileSize
    return formatSize(fallback)
  }
  const raw = info.value?.size ?? info.value?.fileSize ?? info.value?.length
  return formatSize(raw)
})

const pathLabel = computed(() => {
  const obj = info.value
  if (!obj) return '-'
  const raw =
    obj.paths ??
    obj.path ??
    obj.parentPath ??
    obj.originPath ??
    obj.fullPath
  if (Array.isArray(raw)) {
    const joined = raw
      .map((value) => String(value ?? '').trim())
      .filter(Boolean)
      .join(' / ')
    return joined || '-'
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  const parent = pickString(obj, ['parentName', 'parentPath'])
  return parent || '-'
})

const creatorLabel = computed(
  () =>
    pickPerson(
      info.value,
      ['creatorBy', 'creatorName', 'createBy', 'createUserName'],
      ['creator', 'createUser'],
    ) || '-',
)

const updaterLabel = computed(
  () =>
    pickPerson(
      info.value,
      ['updatorBy', 'updaterBy', 'modifierName', 'updateBy', 'updateUserName'],
      ['modifier', 'updater', 'updateUser'],
    ) || '-',
)

const createdAtLabel = computed(() =>
  formatDateTime(
    info.value?.createdAt ??
      info.value?.createAt ??
      info.value?.createTime ??
      info.value?.createdTime,
  ),
)

const updatedAtLabel = computed(() =>
  formatDateTime(
    info.value?.updatedAt ??
      info.value?.updateAt ??
      info.value?.updateTime ??
      info.value?.modifiedAt,
  ),
)

const downloadCountLabel = computed(() => {
  const n = pickNumber(info.value, [
    'downloadCount',
    'downloadTimes',
    'downloadNum',
    'downloadCounts',
  ])
  return n === null ? '-' : String(n)
})

const previewCountLabel = computed(() => {
  const n = pickNumber(info.value, [
    'previewCount',
    'previewTimes',
    'previewNum',
    'previewCounts',
  ])
  return n === null ? '-' : String(n)
})

const fileCountLabel = computed(() => {
  const n = pickNumber(stats.value, [
    'totalFileNum',
    'fileNum',
    'fileCount',
    'totalFileCount',
  ])
  return n === null ? '-' : String(n)
})

const dirCountLabel = computed(() => {
  const n = pickNumber(stats.value, [
    'totalDirNum',
    'dirNum',
    'dirCount',
    'totalDirCount',
    'folderCount',
    'totalFolderNum',
  ])
  return n === null ? '-' : String(n)
})

const totalSizeLabel = computed(() => {
  const n = pickNumber(stats.value, ['totalSize', 'size', 'totalFileSize'])
  return n === null ? '-' : formatSize(n)
})

function reset() {
  loadSeq++
  info.value = null
  stats.value = null
  loading.value = false
  error.value = ''
  statsLoading.value = false
  statsError.value = ''
}

async function loadStats(item: PropertyItem, seq: number): Promise<void> {
  statsLoading.value = true
  statsError.value = ''
  try {
    const result = await dirStatistics(item.id)
    if (seq !== loadSeq) return
    stats.value = result
  } catch (e: unknown) {
    if (seq !== loadSeq) return
    statsError.value = '加载目录统计失败：' + errorText(e)
  } finally {
    if (seq === loadSeq) statsLoading.value = false
  }
}

function retryStats() {
  const item = props.item
  if (!item || item.type !== 'D' || statsLoading.value) return
  void loadStats(item, loadSeq)
}

async function load(): Promise<void> {
  const item = props.item
  if (!item || !String(item.id || '').trim()) {
    reset()
    return
  }
  const seq = ++loadSeq
  const isDir = item.type === 'D'
  info.value = null
  stats.value = null
  loading.value = true
  error.value = ''
  statsLoading.value = false
  statsError.value = ''
  if (isDir) void loadStats(item, seq)
  try {
    const result = isDir ? await folderInfo(item.id) : await fileInfo(item.id)
    if (seq !== loadSeq) return
    info.value = result
  } catch (e: unknown) {
    if (seq !== loadSeq) return
    error.value = '加载属性失败：' + errorText(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function close() {
  emit('update:open', false)
}

watch(
  () => [props.open, props.item?.id, props.item?.type] as const,
  ([open]) => {
    if (!open) {
      reset()
      return
    }
    reset()
    void load()
  },
  { immediate: true },
)
</script>

<style scoped>
.prop-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.prop-dialog {
  width: min(520px, 100%); max-height: min(86vh, 760px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 16px;
  font-size: 13px;
}
.prop-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.prop-dialog h3 { font-size: 16px; font-weight: 600; }
.header-actions { display: flex; align-items: center; gap: 8px; }

.prop-target {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.target-name { word-break: break-all; line-height: 1.5; font-weight: 500; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.state { padding: 8px 0; color: var(--text-muted); line-height: 1.6; }
.small-state { font-size: 12px; padding: 2px 0; }

.prop-section {
  display: flex; flex-direction: column; gap: 8px;
}
.section-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.section-title { font-size: 13px; font-weight: 600; }
.prop-list {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow: hidden;
}
.prop-row {
  display: grid; grid-template-columns: 96px minmax(0, 1fr);
  gap: 12px; align-items: start;
  padding: 8px 12px;
}
.prop-row + .prop-row { border-top: 1px solid var(--divider); }
.prop-label {
  color: var(--text-muted); font-size: 12px; line-height: 1.6;
}
.prop-value {
  color: var(--text); font-size: 13px; line-height: 1.6;
  word-break: break-word;
}
.path-value {
  word-break: break-all;
}

.prop-error {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px;
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger);
  font-size: 12px; line-height: 1.6; word-break: break-word;
}
.small-error { display: block; }

.prop-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.prop-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
