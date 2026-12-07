<template>
  <div v-if="open" class="version-mask" @click.self="close">
    <section class="version-dialog" role="dialog" aria-modal="true" aria-label="历史版本">
      <header>
        <h3>历史版本</h3>
        <button
          class="secondary small"
          :disabled="restoring"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <div v-if="item" class="version-target">
        <div class="target-name">{{ item.name }}</div>
        <div class="hint">
          「当前」是正在使用的版本；还原会用所选版本覆盖当前内容，服务端按保留策略自动清理旧版本。
        </div>
      </div>

      <div v-if="loading" class="state">加载中…</div>
      <div v-else-if="listError" class="version-error" role="alert">{{ listError }}</div>
      <template v-else>
        <div v-if="versions.length" class="version-list">
          <div class="version-row head">
            <div class="col-version">版本号</div>
            <div class="col-op">操作类型</div>
            <div class="col-operator">操作人</div>
            <div class="col-time">操作时间</div>
            <div class="col-size">文件大小</div>
            <div class="col-remark">备注</div>
            <div class="col-ops">操作</div>
          </div>
          <div v-for="(v, index) in versions" :key="v.versionId" class="version-row">
            <div class="col-version">
              <span class="version-badge">V{{ v.version }}</span>
              <span v-if="index === 0" class="cur-tag">当前</span>
            </div>
            <div class="col-op">{{ v.operateName || '-' }}</div>
            <div class="col-operator" :title="v.operator">{{ v.operator || '-' }}</div>
            <div class="col-time">{{ fmtTime(v.updatedAt) }}</div>
            <div class="col-size">{{ v.size ? fmtSize(v.size) : '-' }}</div>
            <div class="col-remark" :title="v.remark">{{ v.remark || '-' }}</div>
            <div class="col-ops">
              <button
                v-if="canDownload"
                class="secondary small"
                :disabled="!!busyVersion"
                @click="download(v)"
              >
                {{ busyVersion === v.versionId ? '准备中…' : '下载' }}
              </button>
              <button
                v-if="canRestore && index > 0"
                class="secondary small"
                :disabled="!!busyVersion"
                @click="askRestore(v)"
              >
                还原
              </button>
            </div>
          </div>
        </div>
        <div v-else class="state">暂无历史版本</div>

        <div v-if="versions.length < total" class="load-more">
          <button class="secondary small" :disabled="loadingMore" @click="loadMore">
            {{ loadingMore ? '加载中…' : '加载更多' }}
          </button>
          <span>已加载 {{ versions.length }} / {{ total }}</span>
        </div>
      </template>

      <p v-if="actionError" class="version-error" role="alert">{{ actionError }}</p>
      <p v-if="notice" class="version-notice" role="status">{{ notice }}</p>

      <!-- 还原确认：覆盖当前内容，必须二次确认 -->
      <div v-if="pendingRestore" class="restore-confirm">
        <p>
          确定把「{{ item?.name }}」还原到 V{{ pendingRestore.version }}？
          当前版本内容会被该历史版本覆盖。
        </p>
        <div class="restore-actions">
          <button class="secondary small" :disabled="restoring" @click="closeRestore">取消</button>
          <button class="small" :disabled="restoring" @click="confirmRestore">
            {{ restoring ? '还原中…' : '确认还原' }}
          </button>
        </div>
      </div>

      <footer>
        <button class="secondary small" :disabled="restoring" @click="close">关闭</button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { openUrl } from '@tauri-apps/plugin-opener'
import { diskClient, type DiskFile } from '../services/disk-client'
import {
  listFileVersions,
  restoreFileVersion,
  versionDownloadUrl,
  type PanFileVersion,
} from '../services/disk-pan'

const props = defineProps<{
  open: boolean
  item: DiskFile | null
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 还原成功，列表需要刷新 */
  (e: 'restored'): void
}>()

const PAGE_SIZE = 20

const versions = ref<PanFileVersion[]>([])
const total = ref(0)
const loading = ref(false)
const loadingMore = ref(false)
const listError = ref('')
const actionError = ref('')
const notice = ref('')
/** 正在取下载地址的版本 id */
const busyVersion = ref('')
const pendingRestore = ref<PanFileVersion | null>(null)
const restoring = ref(false)
let loadSeq = 0

const canDownload = computed(
  () => props.item?.permissions?.downloadable !== false,
)
const canRestore = computed(() => props.item?.permissions?.editable !== false)

function fmtTime(t?: number | null): string {
  if (!t) return '-'
  return new Date(t).toLocaleString('zh-CN', { hour12: false })
}

function fmtSize(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function reset() {
  versions.value = []
  total.value = 0
  loading.value = false
  loadingMore.value = false
  listError.value = ''
  actionError.value = ''
  notice.value = ''
  busyVersion.value = ''
  pendingRestore.value = null
  restoring.value = false
}

async function load(): Promise<void> {
  const item = props.item
  if (!item) return
  const seq = ++loadSeq
  loading.value = true
  listError.value = ''
  try {
    const result = await listFileVersions(item.id, 0, PAGE_SIZE)
    if (seq !== loadSeq) return
    versions.value = result.items
    total.value = result.total
  } catch (e: any) {
    if (seq !== loadSeq) return
    listError.value = '加载历史版本失败：' + (e?.message || String(e))
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

async function loadMore(): Promise<void> {
  const item = props.item
  if (!item || loadingMore.value) return
  const seq = loadSeq
  loadingMore.value = true
  actionError.value = ''
  try {
    const result = await listFileVersions(item.id, versions.value.length, PAGE_SIZE)
    if (seq !== loadSeq) return
    versions.value = [...versions.value, ...result.items]
    total.value = result.total
  } catch (e: any) {
    if (seq !== loadSeq) return
    actionError.value = '加载更多失败：' + (e?.message || String(e))
  } finally {
    loadingMore.value = false
  }
}

/**
 * 下载历史版本。
 * 优先用 pan 的历史版本签名地址（官方 5.2.97 同款）；签名接口不可用时退回
 * 旧 openapi 的 `stream/download?...&version=`（官方预览页就是这样取历史图片的）。
 */
async function download(v: PanFileVersion): Promise<void> {
  const item = props.item
  if (!item || busyVersion.value) return
  busyVersion.value = v.versionId
  actionError.value = ''
  notice.value = ''
  try {
    let url = ''
    try {
      url = await versionDownloadUrl(item.id, v.versionId)
    } catch {
      url = diskClient.getDownloadUrl(item.id, v.version)
    }
    await openUrl(url)
  } catch (e: any) {
    actionError.value = '下载失败：' + (e?.message || String(e))
  } finally {
    busyVersion.value = ''
  }
}

function askRestore(v: PanFileVersion) {
  if (restoring.value) return
  actionError.value = ''
  notice.value = ''
  pendingRestore.value = v
}

function closeRestore() {
  if (restoring.value) return
  pendingRestore.value = null
}

async function confirmRestore(): Promise<void> {
  const item = props.item
  const v = pendingRestore.value
  if (!item || !v || restoring.value) return
  restoring.value = true
  actionError.value = ''
  try {
    await restoreFileVersion(item.id, v.versionId)
    pendingRestore.value = null
    notice.value = `已还原到 V${v.version}`
    emit('restored')
    await load()
  } catch (e: any) {
    actionError.value = '还原失败：' + (e?.message || String(e))
  } finally {
    restoring.value = false
  }
}

function close() {
  if (restoring.value) return
  emit('update:open', false)
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      // 关闭即作废在途请求，避免下次打开被旧结果覆盖
      loadSeq++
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
.version-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.version-dialog {
  width: min(820px, 100%); max-height: min(86vh, 760px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 16px;
  font-size: 13px;
}
.version-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.version-dialog h3 { font-size: 16px; font-weight: 600; }

.version-target {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.target-name { word-break: break-all; line-height: 1.5; font-weight: 500; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.state { padding: 8px 0; color: var(--text-muted); }

.version-list {
  display: flex; flex-direction: column;
  border: 1px solid var(--divider); border-radius: 8px;
  overflow: hidden;
}
.version-row {
  display: grid;
  grid-template-columns: 96px 72px minmax(72px, 1fr) 140px 88px minmax(80px, 1.2fr) 132px;
  align-items: center; gap: 10px;
  padding: 8px 12px;
}
.version-row + .version-row { border-top: 1px solid var(--divider); }
.version-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.version-row > div { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.col-version { display: flex; align-items: center; gap: 6px; }
.version-badge { font-weight: 600; }
.cur-tag {
  flex: none; padding: 0 6px; border-radius: 4px; font-size: 11px;
  background: var(--primary-soft); color: var(--primary-soft-text);
}
.col-ops { display: flex; justify-content: flex-end; gap: 6px; overflow: visible; }
.version-dialog .small { padding: 4px 10px; font-size: 12px; }

.load-more {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  color: var(--text-muted); font-size: 12px;
}
.version-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
}
.version-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text); font-size: 12px;
}

.restore-confirm {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-subtle);
  line-height: 1.6;
}
.restore-actions { display: flex; justify-content: flex-end; gap: 8px; }

.version-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
</style>
