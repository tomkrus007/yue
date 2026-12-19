<template>
  <div v-if="open" class="isolation-mask" @click.self="close">
    <section
      class="isolation-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="dialogTitle"
    >
      <header>
        <div class="header-title">
          <h3>{{ dialogTitle }}</h3>
          <span class="subtitle">保密文件隔离记录</span>
        </div>
        <button
          class="secondary small"
          :disabled="busy"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <div v-if="configError" class="isolation-unconfigured" role="status">
        <p class="unconfigured-title">隔离区服务未配置</p>
        <p class="hint">{{ configError }}</p>
      </div>

      <template v-else>
        <div class="isolation-tabs" role="tablist" aria-label="隔离区类型">
          <button
            v-for="tab in TABS"
            :key="tab.scanType"
            class="isolation-tab"
            :class="{ active: tab.scanType === scanType }"
            role="tab"
            :aria-selected="tab.scanType === scanType"
            :disabled="controlsLocked"
            @click="switchTab(tab.scanType)"
          >
            {{ tab.label }}
          </button>
        </div>

        <div class="isolation-toolbar">
          <div class="toolbar-left">
            <button
              class="secondary small"
              :disabled="controlsLocked"
              title="刷新隔离区列表"
              @click="refresh"
            >
              刷新
            </button>
            <span class="list-hint">{{ tabHint }}</span>
          </div>
          <div class="toolbar-right">
            <label class="tool-field">
              <span>每页</span>
              <select
                v-model.number="pageSize"
                :disabled="controlsLocked"
                aria-label="每页条数"
                @change="onPageSizeChange"
              >
                <option v-for="n in PAGE_SIZES" :key="n" :value="n">
                  {{ n }} 条
                </option>
              </select>
            </label>
          </div>
        </div>

        <div v-if="loading" class="state">加载中…</div>
        <div v-else-if="listError" class="isolation-error list-error" role="alert">
          <span>{{ listError }}</span>
          <button class="secondary small" :disabled="busy" @click="load">
            重试
          </button>
        </div>
        <template v-else>
          <div v-if="items.length" class="isolation-table-wrap">
            <div class="isolation-table">
              <div class="isolation-row head">
                <div class="col-name">文件名</div>
                <div class="col-size">大小</div>
                <div class="col-type">类型</div>
                <div class="col-path">目标路径</div>
                <div class="col-reason">原因</div>
                <div class="col-time">隔离时间</div>
                <div class="col-status">状态</div>
                <div class="col-ops">操作</div>
              </div>
              <div
                v-for="(item, index) in items"
                :key="item.isolateId || index"
                class="isolation-row"
              >
                <div class="col-name" :title="item.fileName">
                  <span class="name-text">{{ item.fileName || '未命名' }}</span>
                </div>
                <div class="col-size">{{ formatSize(item) }}</div>
                <div class="col-type">
                  <span class="type-badge">{{ typeLabel(item) }}</span>
                </div>
                <div class="col-path" :title="item.filePath">
                  {{ item.filePath || '—' }}
                </div>
                <div class="col-reason" :title="item.reason || ''">
                  {{ item.reason || '—' }}
                </div>
                <div class="col-time" :title="formatTime(item.scanTime)">
                  {{ formatTime(item.scanTime) }}
                </div>
                <div class="col-status">
                  <span
                    class="status-badge"
                    :class="{ deleted: item.deleted }"
                  >
                    {{ statusLabel(item) }}
                  </span>
                </div>
                <div class="col-ops">
                  <button
                    v-if="item.deleted"
                    class="secondary small"
                    :disabled="controlsLocked || !item.isolateId"
                    @click="askAction('recall', item)"
                  >
                    撤回删除
                  </button>
                  <button
                    v-else
                    class="secondary small danger-btn"
                    :disabled="controlsLocked || !item.isolateId"
                    @click="askAction('delete', item)"
                  >
                    删除
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="state empty-state">
            <p>{{ emptyText }}</p>
            <p class="hint">此处显示已被隔离的文件记录。</p>
          </div>

          <div v-if="total > 0" class="pager">
            <span class="pager-info">
              共 {{ total }} 条 · 第 {{ page }} / {{ pageCount }} 页
            </span>
            <div class="pager-actions">
              <button
                class="secondary small"
                :disabled="controlsLocked || page <= 1"
                @click="gotoPage(page - 1)"
              >
                上一页
              </button>
              <button
                class="secondary small"
                :disabled="controlsLocked || page >= pageCount"
                @click="gotoPage(page + 1)"
              >
                下一页
              </button>
            </div>
          </div>
        </template>
      </template>

      <p v-if="actionError" class="isolation-error" role="alert">
        {{ actionError }}
      </p>
      <div v-if="notice" class="isolation-notice" role="status">
        <span>{{ notice }}</span>
        <button
          v-if="lastDeleted"
          class="secondary small"
          :disabled="controlsLocked"
          @click="askAction('recall', lastDeleted.item)"
        >
          撤回删除
        </button>
      </div>

      <!-- 删除 / 撤回删除都必须应用内二次确认（macOS WebView 不支持原生 confirm） -->
      <div
        v-if="pendingAction"
        class="action-confirm"
        role="alertdialog"
        :aria-label="confirmText"
      >
        <p class="confirm-text">{{ confirmText }}</p>
        <p v-if="pendingAction.kind === 'delete'" class="confirm-warn">
          删除后可在本次提示中撤回；请确认要继续。
        </p>
        <p v-else class="hint">撤回删除后，该隔离记录会恢复到隔离区列表。</p>
        <div class="confirm-actions">
          <button class="secondary small" :disabled="busy" @click="cancelAction">
            取消
          </button>
          <button
            class="small"
            :class="{ 'danger-solid': pendingAction.kind === 'delete' }"
            :disabled="busy"
            @click="confirmAction"
          >
            {{
              busy
                ? '处理中…'
                : pendingAction.kind === 'delete'
                  ? '确认删除'
                  : '确认撤回删除'
            }}
          </button>
        </div>
      </div>

      <footer>
        <button class="secondary small" :disabled="busy" @click="close">
          关闭
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import {
  deleteIsolateItem,
  isIsolateConfigured,
  listIsolateItems,
  recallDeleteIsolateItem,
  type DiskIsolateItem,
} from '../services/disk-advanced'

interface IsolateChangePayload {
  action: 'delete' | 'recallDelete'
  item: DiskIsolateItem
}

interface PendingAction {
  kind: 'delete' | 'recall'
  item: DiskIsolateItem
}

const props = defineProps<{
  open: boolean
  /** 弹窗标题，默认「隔离区」 */
  title?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'changed', payload: IsolateChangePayload): void
}>()

const TABS = [
  { scanType: 1, label: '敏感词' },
  { scanType: 0, label: '病毒文件' },
] as const
const PAGE_SIZES = [10, 20, 50] as const
const CONFIG_MESSAGE =
  '当前未配置隔离区服务地址（panSecurityUri），无法加载隔离区。请重新登录以同步服务配置。'

const scanType = ref<number>(1)
const page = ref(1)
const pageSize = ref<number>(10)
const items = ref<DiskIsolateItem[]>([])
const total = ref(0)
const loading = ref(false)
const listError = ref('')
const actionError = ref('')
const notice = ref('')
const configError = ref('')
const pendingAction = ref<PendingAction | null>(null)
const lastDeleted = ref<{ item: DiskIsolateItem } | null>(null)
const busy = ref(false)
let loadSeq = 0

const dialogTitle = computed(() => props.title || '隔离区')
const controlsLocked = computed(
  () => busy.value || loading.value || !!pendingAction.value,
)
const pageCount = computed(() =>
  Math.max(1, Math.ceil(total.value / Math.max(1, pageSize.value))),
)
const tabHint = computed(() =>
  scanType.value === 1 ? '敏感词隔离记录' : '病毒文件隔离记录',
)
const emptyText = computed(() =>
  scanType.value === 1 ? '暂无敏感词隔离记录' : '暂无病毒文件隔离记录',
)
const confirmText = computed(() => {
  const pending = pendingAction.value
  if (!pending) return ''
  const name = pending.item.fileName || '未命名'
  return pending.kind === 'delete'
    ? `确定删除「${name}」？`
    : `确定撤回删除「${name}」？`
})

function resetAll() {
  scanType.value = 1
  page.value = 1
  pageSize.value = 10
  items.value = []
  total.value = 0
  loading.value = false
  listError.value = ''
  actionError.value = ''
  notice.value = ''
  configError.value = isIsolateConfigured() ? '' : CONFIG_MESSAGE
  pendingAction.value = null
  lastDeleted.value = null
  busy.value = false
}

async function load(): Promise<void> {
  if (!isIsolateConfigured()) {
    configError.value = CONFIG_MESSAGE
    items.value = []
    total.value = 0
    return
  }
  const seq = ++loadSeq
  loading.value = true
  listError.value = ''
  try {
    const result = await listIsolateItems({
      scanType: scanType.value,
      limit: pageSize.value,
      offset: (page.value - 1) * pageSize.value,
    })
    if (seq !== loadSeq) return
    items.value = result.items
    total.value = result.total
    const maxPage = Math.max(
      1,
      Math.ceil(total.value / Math.max(1, pageSize.value)),
    )
    if (page.value > maxPage) {
      // 删除/撤回后最后一页可能变空，回退到新的末页
      page.value = maxPage
      await load()
      return
    }
  } catch (e: unknown) {
    if (seq !== loadSeq) return
    items.value = []
    total.value = 0
    const message = e instanceof Error ? e.message : String(e)
    if (/panSecurityUri/.test(message)) {
      configError.value = message
    } else {
      listError.value = '加载隔离区失败：' + message
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function refresh() {
  if (controlsLocked.value) return
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  lastDeleted.value = null
  void load()
}

function switchTab(nextScanType: number) {
  if (controlsLocked.value || nextScanType === scanType.value) return
  scanType.value = nextScanType
  page.value = 1
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  lastDeleted.value = null
  void load()
}

function onPageSizeChange() {
  if (controlsLocked.value) return
  page.value = 1
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  void load()
}

function gotoPage(nextPage: number) {
  if (controlsLocked.value) return
  const next = Math.min(Math.max(1, nextPage), pageCount.value)
  if (next === page.value) return
  page.value = next
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  void load()
}

function askAction(kind: 'delete' | 'recall', item: DiskIsolateItem) {
  if (busy.value || loading.value || pendingAction.value) return
  if (!item || !item.isolateId) return
  actionError.value = ''
  pendingAction.value = { kind, item }
}

function cancelAction() {
  if (busy.value) return
  pendingAction.value = null
  actionError.value = ''
}

async function confirmAction(): Promise<void> {
  const pending = pendingAction.value
  if (!pending || busy.value) return
  const item = pending.item
  const isolateId = String(item.isolateId || '').trim()
  if (!isolateId) {
    pendingAction.value = null
    actionError.value = '缺少隔离项 ID（isolateId）'
    return
  }
  busy.value = true
  actionError.value = ''
  try {
    if (pending.kind === 'delete') {
      await deleteIsolateItem(isolateId)
    } else {
      await recallDeleteIsolateItem(isolateId)
    }
    pendingAction.value = null
    const name = item.fileName || '未命名'
    if (pending.kind === 'delete') {
      lastDeleted.value = { item }
      notice.value = `已删除「${name}」`
      emit('changed', { action: 'delete', item })
    } else {
      lastDeleted.value = null
      notice.value = `已撤回删除「${name}」`
      emit('changed', { action: 'recallDelete', item })
    }
    await load()
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    actionError.value =
      (pending.kind === 'delete' ? '删除失败：' : '撤回删除失败：') + message
  } finally {
    busy.value = false
  }
}

function close() {
  if (busy.value) return
  emit('update:open', false)
}

function formatSize(item: DiskIsolateItem): string {
  if (item.sizeText) return item.sizeText
  const size = item.size
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    return '—'
  }
  if (size < 1024) return `${Math.round(size)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = size / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${fixed} ${units[unitIndex]}`
}

function typeLabel(item: DiskIsolateItem): string {
  const raw = String(item.type ?? '').trim()
  const upper = raw.toUpperCase()
  if (upper === 'F' || upper === 'FILE') return '文件'
  if (
    upper === 'D' ||
    upper === 'DIR' ||
    upper === 'DIRECTORY' ||
    upper === 'FOLDER'
  ) {
    return '目录'
  }
  if (raw) return raw
  const name = String(item.fileName || '')
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toUpperCase()
  }
  return '文件'
}

function statusLabel(item: DiskIsolateItem): string {
  if (item.statusText) return item.statusText
  if (item.deleted) return '已删除'
  if (item.status !== undefined && item.status !== null) {
    const raw = String(item.status).trim()
    if (raw) return raw
  }
  return '已隔离'
}

function formatTime(value?: number | string | null): string {
  if (value === null || value === undefined || value === '') return '—'
  let date: Date | null = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 1e12 ? value * 1000 : value)
  } else {
    const raw = String(value).trim()
    if (!raw) return '—'
    if (/^\d+$/.test(raw)) {
      const n = Number(raw)
      date = new Date(n < 1e12 ? n * 1000 : n)
    } else {
      const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T')
      const parsed = Date.parse(normalized)
      if (Number.isFinite(parsed)) {
        date = new Date(parsed)
      } else {
        const fallback = Date.parse(raw)
        if (Number.isFinite(fallback)) date = new Date(fallback)
      }
    }
    if (!date) return raw
  }
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

watch(
  () => props.open,
  (open) => {
    loadSeq++
    if (!open) {
      resetAll()
      return
    }
    resetAll()
    if (isIsolateConfigured()) void load()
  },
  { immediate: true },
)
</script>

<style scoped>
.isolation-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.isolation-dialog {
  width: min(1020px, 100%); max-height: min(88vh, 820px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.isolation-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.isolation-dialog h3 { font-size: 16px; font-weight: 600; }
.subtitle {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* 未配置提示 */
.isolation-unconfigured {
  padding: 14px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-subtle);
  line-height: 1.6;
}
.unconfigured-title { font-weight: 600; margin-bottom: 4px; }

/* 类型 Tab */
.isolation-tabs { display: flex; flex-wrap: wrap; gap: 8px; }
.isolation-tabs .isolation-tab {
  padding: 6px 12px; font-size: 12px;
  background: var(--surface-2); color: var(--text);
  border: 1px solid var(--border); border-radius: 8px;
}
.isolation-tabs .isolation-tab:hover { background: var(--hover); }
.isolation-tabs .isolation-tab.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-weight: 500;
}

/* 工具栏 */
.isolation-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 10px;
}
.toolbar-left, .toolbar-right {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
}
.list-hint { color: var(--text-muted); font-size: 12px; }
.tool-field {
  display: inline-flex; align-items: center; gap: 6px;
  color: var(--text-muted); font-size: 12px; white-space: nowrap;
}
.isolation-dialog select {
  padding: 4px 8px; font-size: 12px; font-family: inherit;
  color: var(--text); background: var(--surface);
  border: 1px solid var(--border); border-radius: 6px;
  outline: none; transition: border-color 0.15s;
}
.isolation-dialog select:focus { border-color: var(--primary); }

/* 列表 */
.state { padding: 12px 0; color: var(--text-muted); }
.empty-state { text-align: center; padding: 28px 0; }
.empty-state p + p { margin-top: 6px; }
.isolation-table-wrap {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow-x: auto;
}
.isolation-table { min-width: 940px; }
.isolation-row {
  display: grid;
  grid-template-columns:
    minmax(140px, 1.4fr) 78px 64px minmax(120px, 1.2fr)
    minmax(100px, 1fr) 142px 78px 108px;
  align-items: center; gap: 10px;
  padding: 8px 12px;
}
.isolation-row + .isolation-row { border-top: 1px solid var(--divider); }
.isolation-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.isolation-row > div {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.col-ops {
  display: flex; justify-content: flex-end; gap: 6px; overflow: visible;
}
.name-text { word-break: break-all; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }

.type-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.status-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6; white-space: nowrap;
  background: var(--chip-bg); color: var(--chip-text);
}
.status-badge.deleted {
  background: var(--danger-soft); color: var(--danger);
}

/* 分页 */
.pager {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; color: var(--text-muted); font-size: 12px;
}
.pager-actions { display: flex; gap: 8px; }

/* 错误 / 提示 */
.isolation-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger);
  font-size: 12px; line-height: 1.6;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.list-error { align-items: center; }
.isolation-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text); font-size: 12px;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}

/* 二次确认 */
.action-confirm {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-subtle);
  line-height: 1.6;
}
.confirm-text { font-weight: 500; word-break: break-all; }
.confirm-warn { color: var(--danger); font-size: 12px; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

.isolation-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.isolation-dialog .small { padding: 4px 10px; font-size: 12px; }
.danger-btn { color: var(--danger); }
.danger-solid { background: var(--danger); color: #fff; }
.danger-solid:hover { background: var(--danger); opacity: 0.9; }
</style>
