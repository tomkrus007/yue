<template>
  <div v-if="open" class="version-mask" @click.self="close">
    <section class="version-dialog" role="dialog" aria-modal="true" aria-label="历史版本">
      <header>
        <h3>历史版本</h3>
        <button
          class="secondary small"
          :disabled="mutating"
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
                v-if="canPreviewVersion(v)"
                class="secondary small"
                :disabled="busy"
                @click="preview(v)"
              >
                {{
                  busyVersion === v.versionId && busyKind === 'preview'
                    ? '打开中…'
                    : '预览'
                }}
              </button>
              <button
                v-if="canDownload"
                class="secondary small"
                :disabled="busy"
                @click="download(v)"
              >
                {{
                  busyVersion === v.versionId && busyKind === 'download'
                    ? '准备中…'
                    : '下载'
                }}
              </button>
              <button
                v-if="canRemarkVersion(v)"
                class="secondary small"
                :disabled="busy"
                @click="openRemark(v)"
              >
                备注
              </button>
              <button
                v-if="canRestore && index > 0"
                class="secondary small"
                :disabled="busy"
                @click="askRestore(v)"
              >
                还原
              </button>
              <button
                v-if="canDeleteVersion(v, index)"
                class="secondary small danger-btn"
                :disabled="busy"
                @click="askDelete(v)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
        <div v-else class="state">暂无历史版本</div>

        <div v-if="versions.length < total" class="load-more">
          <button
            class="secondary small"
            :disabled="loadingMore || busy"
            @click="loadMore"
          >
            {{ loadingMore ? '加载中…' : '加载更多' }}
          </button>
          <span>已加载 {{ versions.length }} / {{ total }}</span>
        </div>
      </template>

      <div v-if="item" class="version-retention">
        <span v-if="versionNumber !== null">
          保留最近 <strong>{{ versionNumber }}</strong> 个历史版本
        </span>
        <span v-else>
          {{ loadingNumber ? '正在读取保留版本数…' : '保留版本数未知' }}
        </span>
        <button
          v-if="canEditVersionNumber"
          class="secondary small"
          :disabled="busy || loadingNumber || versionNumber === null"
          @click="startEditNumber"
        >
          修改
        </button>
        <span v-else class="hint">当前无权修改保留版本数</span>
      </div>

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

      <!-- 删除单个历史版本：应用内二次确认，不使用原生 confirm -->
      <div v-if="pendingDelete" class="restore-confirm">
        <p>
          确定删除「{{ item?.name }}」的历史版本 V{{ pendingDelete.version }}？
          删除后无法恢复。
        </p>
        <div class="restore-actions">
          <button class="secondary small" :disabled="deleting" @click="closeDelete">取消</button>
          <button
            class="secondary small danger-btn"
            :disabled="deleting"
            @click="confirmDelete"
          >
            {{ deleting ? '删除中…' : '确认删除' }}
          </button>
        </div>
      </div>

      <!-- 版本备注编辑 -->
      <div v-if="editingRemark" class="restore-confirm">
        <p>编辑「{{ item?.name }}」V{{ editingRemark.version }} 的版本备注</p>
        <input
          v-model="remarkInput"
          class="version-input"
          type="text"
          :maxlength="VERSION_REMARK_MAX_LENGTH"
          :disabled="savingRemark"
          placeholder="请输入备注（最多 20 字）"
          @keydown.enter.prevent="saveRemark"
        />
        <div class="restore-actions">
          <button class="secondary small" :disabled="savingRemark" @click="closeRemark">取消</button>
          <button class="small" :disabled="savingRemark" @click="saveRemark">
            {{ savingRemark ? '保存中…' : '保存' }}
          </button>
        </div>
      </div>

      <!-- 保留版本数修改 -->
      <div v-if="editingNumber && pendingNumber === null" class="restore-confirm">
        <p>修改保留历史版本数（{{ VERSION_NUMBER_MIN }}-{{ VERSION_NUMBER_MAX }}）</p>
        <input
          v-model="numberInput"
          class="version-input number-input"
          type="number"
          :min="VERSION_NUMBER_MIN"
          :max="VERSION_NUMBER_MAX"
          step="1"
          :disabled="savingNumber"
          placeholder="请输入保留数量"
          @keydown.enter.prevent="submitNumber"
        />
        <p class="hint">
          若设置数量小于已有历史版本数，超出部分将按时间顺序从先至后依次删除。
        </p>
        <div class="restore-actions">
          <button class="secondary small" :disabled="savingNumber" @click="closeNumber">取消</button>
          <button class="small" :disabled="savingNumber" @click="submitNumber">
            {{ savingNumber ? '保存中…' : '保存' }}
          </button>
        </div>
      </div>

      <div v-if="pendingNumber !== null" class="restore-confirm">
        <p>
          当前设置数量（{{ pendingNumber }}）小于已有历史版本数量（{{ total || versions.length }}），
          超出部分将被删除，确定继续？
        </p>
        <div class="restore-actions">
          <button class="secondary small" :disabled="savingNumber" @click="cancelPendingNumber">
            取消
          </button>
          <button class="small" :disabled="savingNumber" @click="confirmSaveNumber">
            {{ savingNumber ? '保存中…' : '确认修改' }}
          </button>
        </div>
      </div>

      <footer>
        <button class="secondary small" :disabled="mutating" @click="close">关闭</button>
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
import {
  VERSION_NUMBER_MAX,
  VERSION_NUMBER_MIN,
  VERSION_REMARK_MAX_LENGTH,
  deleteFileVersion,
  getFileVersionSettings,
  getVersionNumber,
  setVersionNumber,
  setVersionRemark,
  versionPreviewUrl,
  type PanFileVersionSettings,
} from '../services/disk-versions'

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
/** 正在取下载/预览地址的版本 id */
const busyVersion = ref('')
const busyKind = ref<'' | 'download' | 'preview'>('')
const pendingRestore = ref<PanFileVersion | null>(null)
const restoring = ref(false)
const pendingDelete = ref<PanFileVersion | null>(null)
const deleting = ref(false)
const editingRemark = ref<PanFileVersion | null>(null)
const remarkInput = ref('')
const savingRemark = ref(false)
const versionNumber = ref<number | null>(null)
const loadingNumber = ref(false)
const versionSettings = ref<PanFileVersionSettings | null>(null)
const editingNumber = ref(false)
const numberInput = ref('')
const pendingNumber = ref<number | null>(null)
const savingNumber = ref(false)
let loadSeq = 0
let metaSeq = 0

const busy = computed(
  () =>
    !!busyVersion.value ||
    deleting.value ||
    restoring.value ||
    savingRemark.value ||
    savingNumber.value,
)
/** 会修改服务端数据或关闭后可能丢状态的进行中操作 */
const mutating = computed(
  () =>
    deleting.value || restoring.value || savingRemark.value || savingNumber.value,
)

const canDownload = computed(
  () => props.item?.permissions?.downloadable !== false,
)
const canRestore = computed(() => props.item?.permissions?.editable !== false)
const canEditVersionNumber = computed(() => {
  if (!props.item) return false
  if (props.item.permissions?.manageable === false) return false
  if (versionSettings.value?.allowUserSetVersionLimit === false) return false
  return true
})

function canEditVersion(v: PanFileVersion): boolean {
  return (
    props.item?.permissions?.editable !== false &&
    v.permissions?.editable !== false
  )
}

function canPreviewVersion(v: PanFileVersion): boolean {
  return (
    props.item?.permissions?.previewable !== false &&
    v.permissions?.previewable !== false
  )
}

function canRemarkVersion(v: PanFileVersion): boolean {
  return canEditVersion(v)
}

/** 当前版本（列表第一行）不允许删除 */
function canDeleteVersion(v: PanFileVersion, index: number): boolean {
  return index > 0 && canEditVersion(v)
}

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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
  busyKind.value = ''
  pendingRestore.value = null
  restoring.value = false
  pendingDelete.value = null
  deleting.value = false
  editingRemark.value = null
  remarkInput.value = ''
  savingRemark.value = false
  versionNumber.value = null
  loadingNumber.value = false
  versionSettings.value = null
  editingNumber.value = false
  numberInput.value = ''
  pendingNumber.value = null
  savingNumber.value = false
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
  } catch (e: unknown) {
    if (seq !== loadSeq) return
    listError.value = '加载历史版本失败：' + errorText(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

/** 读取保留版本数与版本设置；任一失败不阻断历史版本列表 */
async function loadMeta(): Promise<void> {
  const item = props.item
  if (!item) return
  const seq = ++metaSeq
  loadingNumber.value = true
  const [numberResult, settingsResult] = await Promise.allSettled([
    getVersionNumber(item.id),
    getFileVersionSettings(),
  ])
  if (seq !== metaSeq) return
  loadingNumber.value = false
  if (numberResult.status === 'fulfilled') {
    versionNumber.value = numberResult.value
  } else if (!actionError.value) {
    actionError.value = '加载保留版本数失败：' + errorText(numberResult.reason)
  }
  if (settingsResult.status === 'fulfilled') {
    versionSettings.value = settingsResult.value
  } else {
    // 设置接口失败时按允许处理，保存时仍由服务端校验权限
    console.warn('[历史版本] 读取版本设置失败', settingsResult.reason)
    versionSettings.value = { allowUserSetVersionLimit: true }
  }
}

async function loadMore(): Promise<void> {
  const item = props.item
  if (!item || loadingMore.value || busy.value) return
  const seq = loadSeq
  loadingMore.value = true
  actionError.value = ''
  try {
    const result = await listFileVersions(item.id, versions.value.length, PAGE_SIZE)
    if (seq !== loadSeq) return
    versions.value = [...versions.value, ...result.items]
    total.value = result.total
  } catch (e: unknown) {
    if (seq !== loadSeq) return
    actionError.value = '加载更多失败：' + errorText(e)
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
  if (!item || busy.value) return
  busyVersion.value = v.versionId
  busyKind.value = 'download'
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
  } catch (e: unknown) {
    actionError.value = '下载失败：' + errorText(e)
  } finally {
    busyVersion.value = ''
    busyKind.value = ''
  }
}

/** 预览历史版本：调用版本预览接口拿地址后交给系统浏览器打开 */
async function preview(v: PanFileVersion): Promise<void> {
  const item = props.item
  if (!item || busy.value) return
  busyVersion.value = v.versionId
  busyKind.value = 'preview'
  actionError.value = ''
  notice.value = ''
  try {
    const url = await versionPreviewUrl(item.id, v.versionId)
    await openUrl(url)
  } catch (e: unknown) {
    actionError.value = '预览失败：' + errorText(e)
  } finally {
    busyVersion.value = ''
    busyKind.value = ''
  }
}

function clearPanels() {
  if (mutating.value) return
  pendingRestore.value = null
  pendingDelete.value = null
  editingRemark.value = null
  editingNumber.value = false
  pendingNumber.value = null
}

function askRestore(v: PanFileVersion) {
  if (busy.value) return
  clearPanels()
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
  notice.value = ''
  try {
    await restoreFileVersion(item.id, v.versionId)
    pendingRestore.value = null
    notice.value = `已还原到 V${v.version}`
    emit('restored')
    await load()
  } catch (e: unknown) {
    actionError.value = '还原失败：' + errorText(e)
  } finally {
    restoring.value = false
  }
}

function askDelete(v: PanFileVersion) {
  if (busy.value) return
  clearPanels()
  actionError.value = ''
  notice.value = ''
  pendingDelete.value = v
}

function closeDelete() {
  if (deleting.value) return
  pendingDelete.value = null
}

async function confirmDelete(): Promise<void> {
  const item = props.item
  const v = pendingDelete.value
  if (!item || !v || deleting.value) return
  deleting.value = true
  actionError.value = ''
  notice.value = ''
  try {
    await deleteFileVersion(item.id, v.versionId)
    pendingDelete.value = null
    notice.value = `已删除 V${v.version} 历史版本`
    await load()
  } catch (e: unknown) {
    actionError.value = '删除历史版本失败：' + errorText(e)
  } finally {
    deleting.value = false
  }
}

function openRemark(v: PanFileVersion) {
  if (busy.value) return
  clearPanels()
  actionError.value = ''
  notice.value = ''
  editingRemark.value = v
  remarkInput.value = v.remark || ''
}

function closeRemark() {
  if (savingRemark.value) return
  editingRemark.value = null
  remarkInput.value = ''
}

async function saveRemark(): Promise<void> {
  const item = props.item
  const v = editingRemark.value
  if (!item || !v || savingRemark.value) return
  savingRemark.value = true
  actionError.value = ''
  notice.value = ''
  try {
    const remark = remarkInput.value.slice(0, VERSION_REMARK_MAX_LENGTH)
    await setVersionRemark(v.versionId, remark)
    editingRemark.value = null
    remarkInput.value = ''
    notice.value = `已保存 V${v.version} 的版本备注`
    await load()
  } catch (e: unknown) {
    actionError.value = '保存备注失败：' + errorText(e)
  } finally {
    savingRemark.value = false
  }
}

function startEditNumber() {
  if (busy.value) return
  if (!canEditVersionNumber.value) {
    actionError.value = '没有修改保留版本数的权限'
    return
  }
  if (versionNumber.value === null) {
    actionError.value = '保留版本数尚未加载，请稍后重试'
    return
  }
  clearPanels()
  actionError.value = ''
  notice.value = ''
  editingNumber.value = true
  numberInput.value = String(versionNumber.value)
}

function closeNumber() {
  if (savingNumber.value) return
  editingNumber.value = false
  pendingNumber.value = null
  numberInput.value = ''
}

function cancelPendingNumber() {
  if (savingNumber.value) return
  pendingNumber.value = null
}

function parseVersionNum(raw: string): number | null {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  if (!Number.isInteger(n) || n < VERSION_NUMBER_MIN || n > VERSION_NUMBER_MAX) {
    return null
  }
  return n
}

function submitNumber() {
  if (savingNumber.value) return
  actionError.value = ''
  notice.value = ''
  const n = parseVersionNum(numberInput.value)
  if (n === null) {
    actionError.value = `保留版本数需为 ${VERSION_NUMBER_MIN}-${VERSION_NUMBER_MAX} 的整数`
    return
  }
  const currentCount = total.value || versions.value.length
  // 原版：新数量小于已有历史版本数时，先确认再提交（超出部分会被清理）
  if (n < currentCount) {
    pendingNumber.value = n
    return
  }
  void saveNumber(n)
}

function confirmSaveNumber() {
  const n = pendingNumber.value
  if (n === null || savingNumber.value) return
  void saveNumber(n)
}

async function saveNumber(n: number): Promise<void> {
  const item = props.item
  if (!item || savingNumber.value) return
  savingNumber.value = true
  actionError.value = ''
  notice.value = ''
  try {
    await setVersionNumber(item.id, n)
    editingNumber.value = false
    pendingNumber.value = null
    numberInput.value = ''
    versionNumber.value = n
    notice.value = `保留版本数已更新为 ${n}`
    await load()
    try {
      const fresh = await getVersionNumber(item.id)
      if (props.open && props.item?.id === item.id) versionNumber.value = fresh
    } catch {
      /* 刷新保留版本数失败时保留刚保存的值 */
    }
  } catch (e: unknown) {
    pendingNumber.value = null
    actionError.value = '修改保留版本数失败：' + errorText(e)
  } finally {
    savingNumber.value = false
  }
}

function close() {
  if (mutating.value) return
  emit('update:open', false)
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      // 关闭即作废在途请求，避免下次打开被旧结果覆盖
      loadSeq++
      metaSeq++
      reset()
      return
    }
    reset()
    void load()
    void loadMeta()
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
  width: min(980px, 100%); max-height: min(86vh, 760px); overflow-y: auto;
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
  overflow-x: auto; overflow-y: hidden;
}
.version-row {
  display: grid;
  grid-template-columns: 84px 64px minmax(72px, 1fr) 132px 76px minmax(72px, 1fr) minmax(212px, auto);
  align-items: center; gap: 10px;
  padding: 8px 12px;
  min-width: 840px;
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
.col-ops { display: flex; justify-content: flex-end; gap: 4px; flex-wrap: wrap; overflow: visible; }
.version-dialog .small { padding: 4px 8px; font-size: 12px; }
.version-dialog .danger-btn { color: var(--danger); }

.load-more {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  color: var(--text-muted); font-size: 12px;
}
.version-retention {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  color: var(--text-muted); font-size: 12px;
}
.version-retention strong { color: var(--text); font-weight: 600; }
.version-input { font-size: 13px; }
.version-input.number-input { width: 140px; }
.version-input:disabled { opacity: 0.6; }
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
