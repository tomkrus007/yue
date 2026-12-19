<template>
  <div v-if="open" class="recent-mask" @click.self="close">
    <section
      class="recent-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="dialogTitle"
    >
      <header>
        <div class="header-title">
          <h3>{{ dialogTitle }}</h3>
          <span class="subtitle">最近使用过的文件与目录</span>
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

      <div class="recent-toolbar">
        <div class="toolbar-left">
          <button
            class="secondary small"
            :disabled="controlsLocked"
            title="刷新最近使用"
            @click="refresh"
          >
            刷新
          </button>
          <label class="tool-field">
            <span>排序</span>
            <select
              v-model="sortField"
              :disabled="controlsLocked"
              aria-label="排序方式"
              @change="onQueryChange"
            >
              <option
                v-for="opt in SORT_OPTIONS"
                :key="opt.value"
                :value="opt.value"
              >
                {{ opt.label }}
              </option>
            </select>
          </label>
        </div>
        <div class="toolbar-right">
          <button
            class="secondary small danger-btn"
            :disabled="controlsLocked || !items.length"
            @click="askClear"
          >
            清空全部
          </button>
        </div>
      </div>

      <div v-if="loading" class="state">加载中…</div>
      <div v-else-if="listError" class="recent-error list-error" role="alert">
        <span>{{ listError }}</span>
        <button
          class="secondary small"
          :disabled="busy"
          @click="loadFirst"
        >
          重试
        </button>
      </div>
      <template v-else>
        <div v-if="items.length" class="recent-table-wrap">
          <div class="recent-table">
            <div class="recent-row head">
              <div class="col-name">名称</div>
              <div class="col-type">类型</div>
              <div class="col-path">位置</div>
              <div class="col-time">最近使用时间</div>
              <div class="col-ops">操作</div>
            </div>
            <div
              v-for="item in items"
              :key="item.recentUseId"
              class="recent-row"
            >
              <div class="col-name" :title="item.name">
                <span class="name-text">{{ item.name || '未命名' }}</span>
                <span v-if="item.deleted" class="deleted-tag">已删除</span>
              </div>
              <div class="col-type">
                <span
                  class="type-badge"
                  :class="item.type === 'D' ? 'is-dir' : 'is-file'"
                >
                  {{ item.type === 'D' ? '目录' : '文件' }}
                </span>
              </div>
              <div class="col-path" :title="item.path || '位置未知'">
                {{ item.path || '-' }}
              </div>
              <div class="col-time" :title="fmtDateTime(item.operateAt)">
                {{ fmtDateTime(item.operateAt) }}
              </div>
              <div class="col-ops">
                <button
                  class="secondary small"
                  :disabled="controlsLocked || item.deleted"
                  :title="item.deleted ? '资源已删除，无法打开' : '打开'"
                  @click="emitOpen(item)"
                >
                  打开
                </button>
                <button
                  class="secondary small"
                  :disabled="controlsLocked || item.deleted"
                  :title="
                    item.deleted ? '资源已删除，无法定位' : '定位所在目录'
                  "
                  @click="emitLocate(item)"
                >
                  定位
                </button>
                <button
                  class="secondary small danger-btn"
                  :disabled="controlsLocked"
                  @click="askDelete(item)"
                >
                  删除记录
                </button>
              </div>
            </div>
          </div>
        </div>
        <div v-else class="state">暂无最近使用记录</div>

        <div v-if="items.length" class="pager">
          <span class="pager-info">
            已加载 {{ items.length }} / {{ total || items.length }} 条
          </span>
          <div class="pager-actions">
            <button
              class="secondary small"
              :disabled="controlsLocked || !hasMore"
              @click="loadMore"
            >
              {{ loadingMore ? '加载中…' : '加载更多' }}
            </button>
          </div>
        </div>
      </template>

      <p v-if="actionError" class="recent-error" role="alert">
        {{ actionError }}
      </p>
      <p v-if="notice" class="recent-notice" role="status">{{ notice }}</p>

      <!-- 删除记录 / 清空全部：应用内二次确认 -->
      <div
        v-if="pendingAction"
        class="action-confirm"
        role="alertdialog"
        :aria-label="confirmText"
      >
        <p class="confirm-text">{{ confirmText }}</p>
        <p v-if="pendingAction.kind === 'clear'" class="confirm-warn">
          清空后所有最近使用记录将被移除，且无法恢复。
        </p>
        <p v-else class="hint">
          仅删除这条使用记录，不会删除云盘中的文件或目录。
        </p>
        <div class="confirm-actions">
          <button
            class="secondary small"
            :disabled="busy"
            @click="cancelAction"
          >
            取消
          </button>
          <button
            class="small"
            :class="{ 'danger-solid': pendingAction.kind === 'clear' }"
            :disabled="busy"
            @click="confirmAction"
          >
            {{
              busy
                ? '处理中…'
                : pendingAction.kind === 'clear'
                  ? '确认清空'
                  : '确认删除'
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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  clearRecentUse,
  deleteRecentUse,
  listRecentUse,
  type RecentUseItem,
} from '../services/disk-space'

const props = defineProps<{
  open: boolean
  /** 弹窗标题，默认「最近使用」 */
  title?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 打开某条最近使用的文件/目录 */
  (e: 'open', item: RecentUseItem): void
  /** 定位到某条最近使用资源所在目录 */
  (e: 'locate', item: RecentUseItem): void
  (e: 'deleted', payload: { recentUseIds: string[] }): void
  (e: 'cleared'): void
}>()

/** 原版 recent 列表排序取值 */
const SORT_OPTIONS = [
  { value: 'operateAt_desc', label: '最近使用时间（新→旧）' },
  { value: 'operateAt_asc', label: '最近使用时间（旧→新）' },
  { value: 'fileName_desc', label: '名称（降序）' },
  { value: 'fileName_asc', label: '名称（升序）' },
] as const
const PAGE_SIZE = 20

type PendingAction =
  | { kind: 'delete'; item: RecentUseItem }
  | { kind: 'clear' }

const items = ref<RecentUseItem[]>([])
const total = ref(0)
const page = ref(1)
const sortField = ref<string>('operateAt_desc')
const loading = ref(false)
const loadingMore = ref(false)
const listError = ref('')
const actionError = ref('')
const notice = ref('')
const busy = ref(false)
const pendingAction = ref<PendingAction | null>(null)
let loadSeq = 0
let sessionSeq = 0

const dialogTitle = computed(() => props.title || '最近使用')
const controlsLocked = computed(
  () =>
    busy.value ||
    loading.value ||
    loadingMore.value ||
    !!pendingAction.value,
)
const hasMore = computed(
  () => items.value.length > 0 && items.value.length < total.value,
)
const confirmText = computed(() => {
  const pending = pendingAction.value
  if (!pending) return ''
  if (pending.kind === 'clear') return '确定清空最近使用记录？'
  return `确定删除「${pending.item.name || '未命名'}」的使用记录？`
})

async function loadPage(targetPage: number, append: boolean): Promise<void> {
  const seq = ++loadSeq
  if (append) {
    loadingMore.value = true
  } else {
    loading.value = true
    listError.value = ''
  }
  try {
    const result = await listRecentUse({
      sortField: sortField.value,
      limit: PAGE_SIZE,
      page: targetPage,
    })
    if (seq !== loadSeq) return
    if (append) {
      const seen = new Set(items.value.map((it) => it.recentUseId))
      const fresh = result.items.filter((it) => !seen.has(it.recentUseId))
      items.value = [...items.value, ...fresh]
    } else {
      items.value = result.items
    }
    total.value = result.total
    page.value = targetPage
  } catch (e: any) {
    if (seq !== loadSeq) return
    const message = e?.message || String(e)
    if (append) {
      actionError.value = '加载更多失败：' + message
    } else {
      items.value = []
      total.value = 0
      listError.value = '加载最近使用失败：' + message
    }
  } finally {
    if (seq === loadSeq) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

function loadFirst() {
  actionError.value = ''
  notice.value = ''
  pendingAction.value = null
  page.value = 1
  void loadPage(1, false)
}

function refresh() {
  if (controlsLocked.value) return
  loadFirst()
}

function onQueryChange() {
  if (controlsLocked.value) return
  items.value = []
  total.value = 0
  loadFirst()
}

function loadMore() {
  if (controlsLocked.value || !hasMore.value) return
  actionError.value = ''
  notice.value = ''
  void loadPage(page.value + 1, true)
}

function emitOpen(item: RecentUseItem) {
  if (controlsLocked.value || item.deleted) return
  emit('open', item)
}

function emitLocate(item: RecentUseItem) {
  if (controlsLocked.value || item.deleted) return
  emit('locate', item)
}

function askDelete(item: RecentUseItem) {
  if (busy.value || loading.value || loadingMore.value || pendingAction.value) {
    return
  }
  actionError.value = ''
  notice.value = ''
  pendingAction.value = { kind: 'delete', item }
}

function askClear() {
  if (busy.value || loading.value || loadingMore.value || pendingAction.value) {
    return
  }
  if (!items.value.length && total.value === 0) return
  actionError.value = ''
  notice.value = ''
  pendingAction.value = { kind: 'clear' }
}

function cancelAction() {
  if (busy.value) return
  pendingAction.value = null
  actionError.value = ''
}

async function reloadAfterDelete() {
  if (!items.value.length && page.value > 1) {
    page.value -= 1
  }
  await loadPage(page.value, false)
}

async function confirmAction(): Promise<void> {
  const pending = pendingAction.value
  if (!pending || busy.value) return
  const session = sessionSeq
  busy.value = true
  actionError.value = ''
  notice.value = ''
  try {
    if (pending.kind === 'delete') {
      const id = pending.item.recentUseId
      if (!id) throw new Error('缺少最近使用记录 id')
      await deleteRecentUse([id])
      if (session !== sessionSeq) return
      pendingAction.value = null
      items.value = items.value.filter((it) => it.recentUseId !== id)
      // 再用服务端数据对齐当前页（删除末页最后一条时自动回退到上一页）
      await reloadAfterDelete()
      if (session !== sessionSeq) return
      notice.value = `已删除「${pending.item.name || '未命名'}」的使用记录`
      emit('deleted', { recentUseIds: [id] })
    } else {
      await clearRecentUse()
      if (session !== sessionSeq) return
      pendingAction.value = null
      items.value = []
      total.value = 0
      page.value = 1
      notice.value = '已清空最近使用记录'
      emit('cleared')
    }
  } catch (e: any) {
    if (session !== sessionSeq) return
    if (pendingAction.value) {
      actionError.value =
        (pending.kind === 'delete' ? '删除记录失败：' : '清空记录失败：') +
        (e?.message || String(e))
    }
  } finally {
    if (session === sessionSeq) busy.value = false
  }
}

function fmtDateTime(value?: number | string | null): string {
  if (value === null || value === undefined || value === '') return '-'
  let date: Date | null = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 1e12 ? value * 1000 : value)
  } else {
    const raw = String(value).trim()
    if (!raw) return '-'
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

function resetState() {
  loadSeq += 1
  sessionSeq += 1
  items.value = []
  total.value = 0
  page.value = 1
  sortField.value = 'operateAt_desc'
  loading.value = false
  loadingMore.value = false
  listError.value = ''
  actionError.value = ''
  notice.value = ''
  busy.value = false
  pendingAction.value = null
}

function close() {
  if (busy.value) return
  emit('update:open', false)
}

watch(
  () => props.open,
  (open) => {
    resetState()
    if (open) void loadPage(1, false)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  loadSeq += 1
  sessionSeq += 1
})
</script>

<style scoped>
.recent-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.recent-dialog {
  width: min(960px, 100%); max-height: min(88vh, 800px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.recent-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.recent-dialog h3 { font-size: 16px; font-weight: 600; }
.subtitle {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.recent-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 10px;
}
.toolbar-left, .toolbar-right {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
}
.tool-field {
  display: inline-flex; align-items: center; gap: 6px;
  color: var(--text-muted); font-size: 12px; white-space: nowrap;
}
.recent-dialog select {
  padding: 4px 8px; font-size: 12px; font-family: inherit;
  color: var(--text); background: var(--surface);
  border: 1px solid var(--border); border-radius: 6px;
  outline: none; transition: border-color 0.15s;
}
.recent-dialog select:focus { border-color: var(--primary); }

.state { padding: 12px 0; color: var(--text-muted); }
.recent-table-wrap {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow-x: auto;
}
.recent-table { min-width: 780px; }
.recent-row {
  display: grid;
  grid-template-columns: minmax(150px, 1.5fr) 60px minmax(140px, 1.4fr) 150px 200px;
  align-items: center; gap: 10px;
  padding: 8px 12px;
}
.recent-row + .recent-row { border-top: 1px solid var(--divider); }
.recent-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.recent-row > div {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.col-name { display: flex; align-items: center; gap: 6px; }
.name-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.deleted-tag {
  flex: none; padding: 0 5px; border-radius: 4px; font-size: 11px;
  background: var(--danger-soft); color: var(--danger);
}
.col-ops {
  display: flex; justify-content: flex-end; gap: 6px; overflow: visible;
}
.type-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.type-badge.is-dir {
  background: var(--primary-soft); color: var(--primary-soft-text);
}

.pager {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; color: var(--text-muted); font-size: 12px;
}
.pager-actions { display: flex; gap: 8px; }

.recent-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger);
  font-size: 12px; line-height: 1.6;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.list-error { align-items: center; }
.recent-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text); font-size: 12px;
}

.action-confirm {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-subtle);
  line-height: 1.6;
}
.confirm-text { font-weight: 500; word-break: break-all; }
.confirm-warn { color: var(--danger); font-size: 12px; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

.recent-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.recent-dialog .small { padding: 4px 10px; font-size: 12px; }
.danger-btn { color: var(--danger); }
.danger-solid { background: var(--danger); color: #fff; }
.danger-solid:hover { background: var(--danger); opacity: 0.9; }
</style>
