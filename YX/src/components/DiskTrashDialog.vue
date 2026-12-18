<template>
  <div v-if="open" class="trash-mask" @click.self="close">
    <section class="trash-dialog" role="dialog" aria-modal="true" :aria-label="dialogTitle">
      <header>
        <div class="header-title">
          <h3>{{ dialogTitle }}</h3>
          <span v-if="activeRootLabel" class="root-label">{{ activeRootLabel }}</span>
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

      <!-- 多个根时用 Tab 切换；单 root 模式不显示 -->
      <div v-if="rootOptions.length > 1" class="trash-roots" role="tablist" aria-label="回收站范围">
        <button
          v-for="root in rootOptions"
          :key="root.rootId"
          class="root-tab"
          :class="{ active: root.rootId === activeRootId }"
          role="tab"
          :aria-selected="root.rootId === activeRootId"
          :disabled="controlsLocked"
          @click="selectRoot(root.rootId)"
        >
          {{ root.name }}
        </button>
      </div>

      <div v-if="rootError" class="trash-error" role="alert">{{ rootError }}</div>

      <template v-else>
        <div class="trash-toolbar">
          <div class="toolbar-left">
            <button
              class="secondary small"
              :disabled="controlsLocked"
              title="刷新回收站"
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
                <option v-for="opt in SORT_OPTIONS" :key="opt.value" :value="opt.value">
                  {{ opt.label }}
                </option>
              </select>
            </label>
            <label class="tool-field">
              <span>每页</span>
              <select
                v-model.number="pageSize"
                :disabled="controlsLocked"
                aria-label="每页条数"
                @change="onQueryChange"
              >
                <option v-for="n in PAGE_SIZES" :key="n" :value="n">{{ n }} 条</option>
              </select>
            </label>
          </div>
          <div class="toolbar-right">
            <template v-if="selectedIds.length">
              <span class="selected-count">已选 {{ selectedIds.length }} 项</span>
              <button
                class="secondary small"
                :disabled="controlsLocked || !canOperateSelected"
                @click="askAction('restore', selectedItems)"
              >
                恢复
              </button>
              <button
                class="secondary small danger-btn"
                :disabled="controlsLocked || !canOperateSelected"
                @click="askAction('delete', selectedItems)"
              >
                永久删除
              </button>
            </template>
          </div>
        </div>

        <div v-if="loading" class="state">加载中…</div>
        <div v-else-if="listError" class="trash-error list-error" role="alert">
          <span>{{ listError }}</span>
          <button class="secondary small" :disabled="busy" @click="load">重试</button>
        </div>
        <template v-else>
          <div v-if="items.length" class="trash-table-wrap">
            <div class="trash-table" :class="{ 'with-deleter': showDeleterColumn }">
              <div class="trash-row head">
                <div class="col-check">
                  <input
                    type="checkbox"
                    :checked="allSelected"
                    :indeterminate="someSelected && !allSelected"
                    :disabled="controlsLocked || !operableItems.length"
                    aria-label="全选可操作条目"
                    @change="toggleAll"
                  />
                </div>
                <div class="col-name">名称</div>
                <div class="col-type">类型</div>
                <div class="col-time">删除时间</div>
                <div class="col-due">到期提示</div>
                <div class="col-creator">创建人</div>
                <div v-if="showDeleterColumn" class="col-deleter">删除人</div>
                <div class="col-ops">操作</div>
              </div>
              <div
                v-for="item in items"
                :key="item.id"
                class="trash-row"
                :class="{ selected: selectedSet.has(item.id) }"
              >
                <div class="col-check">
                  <input
                    type="checkbox"
                    :checked="selectedSet.has(item.id)"
                    :disabled="controlsLocked || !canOperate(item)"
                    :aria-label="`选择 ${item.name}`"
                    @change="toggleItem(item)"
                  />
                </div>
                <div class="col-name" :title="item.name">
                  <span class="name-text">{{ item.name || '未命名' }}</span>
                </div>
                <div class="col-type">
                  <span class="type-badge" :class="item.type === 'D' ? 'is-dir' : 'is-file'">
                    {{ item.type === 'D' ? '目录' : '文件' }}
                  </span>
                </div>
                <div class="col-time" :title="fmtDateTime(item.deletedAt ?? item.createdAt)">
                  {{ fmtDateTime(item.deletedAt ?? item.createdAt) }}
                </div>
                <div class="col-due">
                  <span
                    v-if="dueBadge(item)"
                    class="due-badge"
                    :class="dueBadge(item)?.cls"
                  >
                    {{ dueBadge(item)?.text }}
                  </span>
                  <span v-else class="muted">—</span>
                </div>
                <div
                  class="col-creator"
                  :title="item.creatorBy || item.creatorName || ''"
                >
                  {{ item.creatorBy || item.creatorName || '-' }}
                </div>
                <div
                  v-if="showDeleterColumn"
                  class="col-deleter"
                  :title="item.deletedBy || ''"
                >
                  {{ item.deletedBy || '-' }}
                </div>
                <div class="col-ops">
                  <button
                    class="secondary small"
                    :disabled="controlsLocked || !canOperate(item)"
                    :title="operateHint(item)"
                    @click="askAction('restore', [item])"
                  >
                    恢复
                  </button>
                  <button
                    class="secondary small danger-btn"
                    :disabled="controlsLocked || !canOperate(item)"
                    :title="operateHint(item)"
                    @click="askAction('delete', [item])"
                  >
                    永久删除
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="state">回收站为空</div>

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

      <p v-if="actionError" class="trash-error" role="alert">{{ actionError }}</p>
      <p v-if="notice" class="trash-notice" role="status">{{ notice }}</p>

      <!-- 恢复 / 永久删除都必须应用内二次确认（macOS WebView 不支持原生 confirm） -->
      <div v-if="pendingAction" class="action-confirm" role="alertdialog" :aria-label="confirmText">
        <p class="confirm-text">{{ confirmText }}</p>
        <p v-if="pendingAction.kind === 'delete'" class="confirm-warn">
          永久删除后无法恢复，请确认。
        </p>
        <p v-else class="hint">恢复后条目将回到原目录。</p>
        <div class="confirm-actions">
          <button class="secondary small" :disabled="busy" @click="cancelAction">取消</button>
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
                  ? '确认永久删除'
                  : '确认恢复'
            }}
          </button>
        </div>
      </div>

      <footer>
        <button class="secondary small" :disabled="busy" @click="close">关闭</button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { authService } from '../services/auth'
import {
  listTrash,
  permanentDeleteTrash,
  restoreTrash,
  trashRootId,
  type PanTrashItem,
  type TrashRootOption,
} from '../services/disk-trash'
import type { DiskDrive } from '../stores/disk'

const props = defineProps<{
  open: boolean
  /** 当前盘信息；单 root 模式用于推导 rootId，多 root 模式用于默认选中 */
  drive?: DiskDrive | null
  /** 可选根列表；不传或为空时按 drive/rootId 走单 root 模式 */
  roots?: TrashRootOption[]
  /** 直接指定 rootId，优先级高于 drive 推导 */
  rootId?: string
  /** 弹窗标题，默认「回收站」 */
  title?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'restored', payload: { rootId: string; resourceIds: string[] }): void
  (e: 'deleted', payload: { rootId: string; resourceIds: string[] }): void
}>()

/** 排序字段来自原版回收站列表：删除时间用 createdAt，名称用 dataName */
const SORT_OPTIONS = [
  { value: 'createdAt desc', label: '删除时间（新→旧）' },
  { value: 'createdAt asc', label: '删除时间（旧→新）' },
  { value: 'dataName asc', label: '名称（升序）' },
  { value: 'dataName desc', label: '名称（降序）' },
] as const
const PAGE_SIZES = [20, 50] as const

interface ResolvedRoot {
  rootId: string
  name: string
  kind?: string
}

interface PendingAction {
  kind: 'restore' | 'delete'
  items: PanTrashItem[]
}

const rootOptions = ref<ResolvedRoot[]>([])
const activeRootId = ref('')
const rootError = ref('')

const items = ref<PanTrashItem[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref<number>(20)
const sortField = ref<string>('createdAt desc')
const loading = ref(false)
const listError = ref('')
const actionError = ref('')
const notice = ref('')
const selectedIds = ref<string[]>([])
const pendingAction = ref<PendingAction | null>(null)
const busy = ref(false)
let loadSeq = 0

const dialogTitle = computed(() => props.title || '回收站')
const activeRootLabel = computed(() => {
  const found = rootOptions.value.find((r) => r.rootId === activeRootId.value)
  if (found) return found.name
  if (rootOptions.value.length) return ''
  return props.drive?.name || ''
})
const controlsLocked = computed(
  () => busy.value || loading.value || !!pendingAction.value,
)
const selectedSet = computed(() => new Set(selectedIds.value))
const selectedItems = computed(() =>
  items.value.filter((it) => selectedSet.value.has(it.id)),
)
const operableItems = computed(() => items.value.filter((it) => canOperate(it)))
const allSelected = computed(
  () =>
    operableItems.value.length > 0 &&
    operableItems.value.every((it) => selectedSet.value.has(it.id)),
)
const someSelected = computed(() =>
  operableItems.value.some((it) => selectedSet.value.has(it.id)),
)
const canOperateSelected = computed(
  () =>
    selectedItems.value.length > 0 &&
    selectedItems.value.every((it) => canOperate(it)),
)
const showDeleterColumn = computed(() =>
  items.value.some((it) => !!it.deletedBy),
)
const pageCount = computed(() =>
  Math.max(1, Math.ceil(total.value / Math.max(1, pageSize.value))),
)
const confirmText = computed(() => {
  const pending = pendingAction.value
  if (!pending) return ''
  const first = pending.items[0]
  const name = first?.name || '未命名'
  const target =
    pending.items.length > 1
      ? `「${name}」等 ${pending.items.length} 项`
      : `「${name}」`
  return pending.kind === 'restore'
    ? `确定恢复${target}？`
    : `确定永久删除${target}？`
})

function resolveRoots(): ResolvedRoot[] {
  const raw = Array.isArray(props.roots) ? props.roots : []
  const out: ResolvedRoot[] = []
  const seen = new Set<string>()
  for (const root of raw) {
    let rootId = ''
    try {
      rootId = trashRootId(root)
    } catch {
      // 无法折算的根（如顶层团队/部门入口）跳过；调用方应传具体根或 rootId
      continue
    }
    if (!rootId || seen.has(rootId)) continue
    seen.add(rootId)
    out.push({
      rootId,
      name: String(root.name || root.kind || rootId),
      kind: root.kind,
    })
  }
  return out
}

function initRoots() {
  const rawRoots = Array.isArray(props.roots) ? props.roots : []
  const options = resolveRoots()
  rootOptions.value = options
  rootError.value = ''
  if (options.length) {
    const preferred = String(props.rootId || '').trim()
    let rootId = ''
    if (preferred && options.some((o) => o.rootId === preferred)) {
      rootId = preferred
    }
    if (!rootId && props.drive) {
      try {
        const fromDrive = trashRootId(props.drive)
        if (options.some((o) => o.rootId === fromDrive)) rootId = fromDrive
      } catch {
        /* 当前盘无法折算时默认选第一个根 */
      }
    }
    activeRootId.value = rootId || options[0]!.rootId
    return
  }
  if (rawRoots.length) {
    activeRootId.value = ''
    rootError.value = '根列表缺少有效的回收站 rootId'
    return
  }
  try {
    const explicit = String(props.rootId || '').trim()
    const root = explicit || (props.drive ? trashRootId(props.drive) : '')
    if (!root) {
      throw new Error('缺少回收站根标识（请传入当前盘 drive 或 rootId）')
    }
    activeRootId.value = root
  } catch (e: any) {
    activeRootId.value = ''
    rootError.value = e?.message || String(e)
  }
}

function resetAll() {
  items.value = []
  total.value = 0
  page.value = 1
  pageSize.value = 20
  sortField.value = 'createdAt desc'
  loading.value = false
  listError.value = ''
  actionError.value = ''
  notice.value = ''
  selectedIds.value = []
  pendingAction.value = null
  busy.value = false
  rootError.value = ''
  rootOptions.value = []
  activeRootId.value = ''
}

async function load(): Promise<void> {
  const root = activeRootId.value
  if (!root) return
  const seq = ++loadSeq
  loading.value = true
  listError.value = ''
  try {
    const offset = (page.value - 1) * pageSize.value
    const result = await listTrash(root, {
      offset,
      limit: pageSize.value,
      sortField: sortField.value,
    })
    if (seq !== loadSeq) return
    items.value = result.items
    total.value = result.total
    const maxPage = Math.max(
      1,
      Math.ceil(total.value / Math.max(1, pageSize.value)),
    )
    if (page.value > maxPage) {
      // 删除/恢复后最后一页可能变空，回退到新的末页
      page.value = maxPage
      await load()
      return
    }
    const currentIds = new Set(result.items.map((it) => it.id))
    selectedIds.value = selectedIds.value.filter((id) => currentIds.has(id))
  } catch (e: any) {
    if (seq !== loadSeq) return
    items.value = []
    total.value = 0
    listError.value = '加载回收站失败：' + (e?.message || String(e))
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function selectRoot(rootId: string) {
  if (controlsLocked.value || rootId === activeRootId.value) return
  activeRootId.value = rootId
  page.value = 1
  selectedIds.value = []
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  void load()
}

function onQueryChange() {
  if (controlsLocked.value) return
  page.value = 1
  selectedIds.value = []
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  void load()
}

function refresh() {
  if (controlsLocked.value) return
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
  selectedIds.value = []
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  void load()
}

function canOperate(item: PanTrashItem): boolean {
  const manageable = item.permissions?.manageable
  if (manageable === true) return true
  const uid = String(authService.getCurrentUserId() || '').trim()
  const creatorId = String(item.creatorId || '').trim()
  if (uid && creatorId) {
    if (creatorId === uid || creatorId === 'U' + uid) return true
  }
  // 权限字段与创建人都缺失时无法判断，允许操作并让服务端返回明确错误
  if (manageable === undefined && !creatorId) return true
  return false
}

function operateHint(item: PanTrashItem): string {
  return canOperate(item) ? '' : '没有操作权限（仅创建人或管理员可操作）'
}

function toggleItem(item: PanTrashItem) {
  if (controlsLocked.value || !canOperate(item)) return
  const next = new Set(selectedIds.value)
  if (next.has(item.id)) next.delete(item.id)
  else next.add(item.id)
  selectedIds.value = [...next]
}

function toggleAll(event: Event) {
  if (controlsLocked.value) return
  const checked = (event.target as HTMLInputElement).checked
  if (checked) {
    selectedIds.value = operableItems.value.map((it) => it.id)
  } else {
    selectedIds.value = []
  }
}

function askAction(kind: 'restore' | 'delete', targets: PanTrashItem[]) {
  if (busy.value || loading.value || pendingAction.value) return
  const list = targets.filter((it) => !!it && !!it.id)
  if (!list.length) return
  if (!list.every((it) => canOperate(it))) {
    actionError.value = '选中的条目中没有操作权限'
    return
  }
  actionError.value = ''
  notice.value = ''
  pendingAction.value = { kind, items: list }
}

function cancelAction() {
  if (busy.value) return
  pendingAction.value = null
  actionError.value = ''
}

async function confirmAction(): Promise<void> {
  const pending = pendingAction.value
  const root = activeRootId.value
  if (!pending || busy.value || !root) return
  const ids = pending.items.map((it) => it.id).filter(Boolean)
  if (!ids.length) {
    pendingAction.value = null
    return
  }
  busy.value = true
  actionError.value = ''
  notice.value = ''
  try {
    if (pending.kind === 'restore') {
      await restoreTrash(root, ids)
    } else {
      await permanentDeleteTrash(root, ids)
    }
    pendingAction.value = null
    selectedIds.value = selectedIds.value.filter((id) => !ids.includes(id))
    notice.value =
      pending.kind === 'restore'
        ? `已恢复 ${ids.length} 项`
        : `已永久删除 ${ids.length} 项`
    if (pending.kind === 'restore') {
      emit('restored', { rootId: root, resourceIds: ids })
    } else {
      emit('deleted', { rootId: root, resourceIds: ids })
    }
    await load()
  } catch (e: any) {
    actionError.value =
      (pending.kind === 'restore' ? '恢复失败：' : '永久删除失败：') +
      (e?.message || String(e))
  } finally {
    busy.value = false
  }
}

function dueBadge(item: PanTrashItem): { text: string; cls: string } | null {
  const value = item.dueTimeInfo
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0) return { text: '无限期', cls: 'due-forever' }
  if (value === 0) return { text: '已过期', cls: 'due-expired' }
  if (value === 1) return { text: '今天到期', cls: 'due-urgent' }
  if (value === 2) return { text: '明天到期', cls: 'due-soon' }
  return {
    text: `${value} 天后到期`,
    cls: value <= 7 ? 'due-soon' : 'due-normal',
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

function close() {
  if (busy.value) return
  emit('update:open', false)
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      loadSeq++
      resetAll()
      return
    }
    loadSeq++
    resetAll()
    initRoots()
    if (activeRootId.value) void load()
  },
  { immediate: true },
)
</script>

<style scoped>
.trash-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.trash-dialog {
  width: min(980px, 100%); max-height: min(88vh, 800px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.trash-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.trash-dialog h3 { font-size: 16px; font-weight: 600; }
.root-label {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* 多根切换 */
.trash-roots { display: flex; flex-wrap: wrap; gap: 8px; }
.trash-roots .root-tab {
  padding: 6px 12px; font-size: 12px;
  background: var(--surface-2); color: var(--text);
  border: 1px solid var(--border); border-radius: 8px;
}
.trash-roots .root-tab:hover { background: var(--hover); }
.trash-roots .root-tab.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-weight: 500;
}

/* 工具栏 */
.trash-toolbar {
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
.trash-dialog select {
  padding: 4px 8px; font-size: 12px; font-family: inherit;
  color: var(--text); background: var(--surface);
  border: 1px solid var(--border); border-radius: 6px;
  outline: none; transition: border-color 0.15s;
}
.trash-dialog select:focus { border-color: var(--primary); }
.selected-count { color: var(--text-muted); font-size: 12px; }

/* 列表 */
.state { padding: 12px 0; color: var(--text-muted); }
.trash-table-wrap {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow-x: auto;
}
.trash-table { min-width: 760px; }
.trash-table.with-deleter { min-width: 840px; }
.trash-row {
  display: grid;
  grid-template-columns: 28px minmax(140px, 1.6fr) 52px 146px 108px minmax(64px, 0.7fr) 156px;
  align-items: center; gap: 10px;
  padding: 8px 12px;
}
.trash-table.with-deleter .trash-row {
  grid-template-columns: 28px minmax(140px, 1.6fr) 52px 146px 108px minmax(64px, 0.7fr) minmax(64px, 0.7fr) 156px;
}
.trash-row + .trash-row { border-top: 1px solid var(--divider); }
.trash-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.trash-row.selected { background: var(--bg-subtle); }
.trash-row > div {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.col-check { display: flex; align-items: center; justify-content: center; }
.col-ops {
  display: flex; justify-content: flex-end; gap: 6px; overflow: visible;
}
.name-text { word-break: break-all; }
.muted { color: var(--text-muted); }

.trash-dialog input[type='checkbox'] {
  flex: none; width: 15px; height: 15px; padding: 0; margin: 0;
}

.type-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.type-badge.is-dir {
  background: var(--primary-soft); color: var(--primary-soft-text);
}

/* 到期提示：越紧迫越醒目 */
.due-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6; white-space: nowrap;
  background: var(--chip-bg); color: var(--chip-text);
}
.due-badge.due-forever,
.due-badge.due-normal { background: var(--chip-bg); color: var(--chip-text); }
.due-badge.due-soon { background: var(--warning-soft); color: var(--warning-text); }
.due-badge.due-urgent,
.due-badge.due-expired {
  background: var(--danger-soft); color: var(--danger); font-weight: 600;
}

/* 分页 */
.pager {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; color: var(--text-muted); font-size: 12px;
}
.pager-actions { display: flex; gap: 8px; }

/* 错误 / 提示 */
.trash-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger);
  font-size: 12px; line-height: 1.6;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.list-error { align-items: center; }
.trash-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text); font-size: 12px;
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
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

.trash-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.trash-dialog .small { padding: 4px 10px; font-size: 12px; }
.danger-btn { color: var(--danger); }
.danger-solid { background: var(--danger); color: #fff; }
.danger-solid:hover { background: var(--danger); opacity: 0.9; }
</style>
