<template>
  <div v-if="open" class="collect-mask" @click.self="close">
    <section
      class="collect-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="dialogTitle"
    >
      <header>
        <div class="header-title">
          <h3>{{ dialogTitle }}</h3>
          <span class="subtitle">按分组管理收藏的文件、目录与分享</span>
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

      <div class="collect-body">
        <!-- 左侧：收藏分组 -->
        <aside class="group-panel" aria-label="收藏分组">
          <div class="group-panel-head">
            <span class="group-panel-title">收藏分组</span>
            <button
              class="secondary small"
              :disabled="controlsLocked"
              title="新建分组"
              @click="startCreateGroup"
            >
              新建分组
            </button>
          </div>

          <div v-if="groupFormMode" class="group-form">
            <p class="group-form-title">
              {{ groupFormMode === 'create' ? '新建分组' : '重命名分组' }}
            </p>
            <input
              v-model="groupNameInput"
              type="text"
              maxlength="8"
              :disabled="groupSaving"
              placeholder="请输入分组名称（最多 8 字）"
              aria-label="分组名称"
              @keydown.enter.prevent="submitGroupForm"
            />
            <p v-if="groupFormError" class="group-form-error" role="alert">
              {{ groupFormError }}
            </p>
            <div class="group-form-actions">
              <button
                class="secondary small"
                :disabled="groupSaving"
                @click="cancelGroupForm"
              >
                取消
              </button>
              <button
                class="small"
                :disabled="groupSaving"
                @click="submitGroupForm"
              >
                {{
                  groupSaving
                    ? '提交中…'
                    : groupFormMode === 'create'
                      ? '创建'
                      : '保存'
                }}
              </button>
            </div>
          </div>

          <div v-if="groupsLoading" class="state group-state">加载中…</div>
          <div
            v-else-if="groupsError"
            class="collect-error group-error"
            role="alert"
          >
            <span>{{ groupsError }}</span>
            <button
              class="secondary small"
              :disabled="busy"
              @click="retryGroups"
            >
              重试
            </button>
          </div>
          <div v-else class="group-list">
            <div
              v-for="group in groups"
              :key="group.id"
              class="group-item"
              :class="{ active: group.id === activeGroupId }"
            >
              <button
                class="group-main"
                :class="{ active: group.id === activeGroupId }"
                :disabled="controlsLocked"
                :title="group.name"
                @click="selectGroup(group.id)"
              >
                <span class="group-name">{{ group.name }}</span>
                <span
                  v-if="typeof group.count === 'number'"
                  class="group-count"
                >
                  {{ group.count }}
                </span>
              </button>
              <div v-if="group.id !== 'DEFAULT'" class="group-ops">
                <button
                  class="icon-text-btn"
                  :disabled="controlsLocked"
                  title="重命名分组"
                  @click="startRenameGroup(group)"
                >
                  改名
                </button>
                <button
                  class="icon-text-btn danger-text"
                  :disabled="controlsLocked"
                  title="删除分组"
                  @click="askDeleteGroup(group)"
                >
                  删除
                </button>
              </div>
            </div>
          </div>
        </aside>

        <!-- 右侧：收藏资源列表 -->
        <div class="resource-panel">
          <div class="collect-toolbar">
            <div class="toolbar-left">
              <span class="active-group-name" :title="activeGroupName">
                {{ activeGroupName }}
              </span>
              <button
                class="secondary small"
                :disabled="controlsLocked || !!groupsError"
                title="刷新收藏列表"
                @click="refresh"
              >
                刷新
              </button>
            </div>
            <div class="toolbar-right">
              <template v-if="selectedIds.length">
                <span class="selected-count">
                  已选 {{ selectedIds.length }} 项
                </span>
                <button
                  class="secondary small danger-btn"
                  :disabled="controlsLocked"
                  @click="askBatchCancel"
                >
                  取消收藏
                </button>
              </template>
            </div>
          </div>

          <div v-if="groupsError && !groups.length" class="state">
            收藏分组加载失败，请先点击左侧「重试」
          </div>
          <div
            v-else-if="listLoading || (groupsLoading && !items.length)"
            class="state"
          >
            加载中…
          </div>
          <div v-else-if="listError" class="collect-error list-error" role="alert">
            <span>{{ listError }}</span>
            <button
              class="secondary small"
              :disabled="busy"
              @click="retryList"
            >
              重试
            </button>
          </div>
          <template v-else>
            <div v-if="items.length" class="collect-table-wrap">
              <div class="collect-table">
                <div class="collect-row head">
                  <div class="col-check">
                    <input
                      type="checkbox"
                      :checked="allSelected"
                      :indeterminate="someSelected && !allSelected"
                      :disabled="controlsLocked || !selectableItems.length"
                      aria-label="全选收藏条目"
                      @change="toggleAll"
                    />
                  </div>
                  <div class="col-name">名称</div>
                  <div class="col-type">类型</div>
                  <div class="col-path">位置</div>
                  <div class="col-time">收藏时间</div>
                  <div class="col-ops">操作</div>
                </div>
                <div
                  v-for="item in items"
                  :key="item.collectListId"
                  class="collect-row"
                  :class="{ selected: selectedSet.has(item.collectListId) }"
                >
                  <div class="col-check">
                    <input
                      type="checkbox"
                      :checked="selectedSet.has(item.collectListId)"
                      :disabled="controlsLocked || !item.collectListId"
                      :aria-label="`选择 ${item.name || '未命名'}`"
                      @change="toggleItem(item)"
                    />
                  </div>
                  <div class="col-name" :title="item.name">
                    <span class="name-text">{{ item.name || '未命名' }}</span>
                    <span v-if="item.deleted" class="deleted-tag">已删除</span>
                  </div>
                  <div class="col-type">
                    <span
                      class="type-badge"
                      :class="typeBadgeClass(item.type)"
                    >
                      {{ typeLabel(item.type) }}
                    </span>
                  </div>
                  <div class="col-path" :title="item.path || '位置未知'">
                    {{ item.path || '-' }}
                  </div>
                  <div class="col-time" :title="fmtDateTime(item.collectAt)">
                    {{ fmtDateTime(item.collectAt) }}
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
                      @click="askSingleCancel(item)"
                    >
                      取消收藏
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div v-else class="state">当前分组暂无收藏</div>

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
                  {{ listLoadingMore ? '加载中…' : '加载更多' }}
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>

      <p v-if="actionError" class="collect-error" role="alert">
        {{ actionError }}
      </p>
      <p v-if="notice" class="collect-notice" role="status">{{ notice }}</p>

      <!-- 删除分组 / 取消收藏：应用内二次确认 -->
      <div
        v-if="pendingAction"
        class="action-confirm"
        role="alertdialog"
        :aria-label="confirmText"
      >
        <p class="confirm-text">{{ confirmText }}</p>
        <p
          v-if="pendingAction.kind === 'delete-group'"
          class="confirm-warn"
        >
          删除分组会同时取消该分组内相关项目的收藏，且无法恢复。
        </p>
        <p v-else class="hint">
          取消收藏后项目将从当前分组移除，不会删除云盘中的文件或目录。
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
            :class="{ 'danger-solid': pendingAction.kind === 'delete-group' }"
            :disabled="busy"
            @click="confirmAction"
          >
            {{ confirmButtonText }}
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
  batchCancelCollect,
  createCollectionGroup,
  deleteCollectionGroup,
  listCollectionGroups,
  listCollections,
  renameCollectionGroup,
  type CollectGroup,
  type CollectResourceItem,
} from '../services/disk-space'

const props = defineProps<{
  open: boolean
  /** 弹窗标题，默认「我的收藏」 */
  title?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 打开收藏的文件/目录/分享 */
  (e: 'open', item: CollectResourceItem): void
  /** 定位收藏资源所在目录 */
  (e: 'locate', item: CollectResourceItem): void
  (e: 'removed', payload: { collectListIds: string[]; collectId: string }): void
  (e: 'groups-changed'): void
}>()

const PAGE_SIZE = 20
const GROUP_NAME_MAX = 8
const DEFAULT_GROUP: CollectGroup = {
  id: 'DEFAULT',
  name: '默认分组',
  isCollect: false,
}

type PendingAction =
  | { kind: 'cancel'; items: CollectResourceItem[]; groupId: string }
  | { kind: 'delete-group'; group: CollectGroup }

const groups = ref<CollectGroup[]>([])
const groupsLoading = ref(false)
const groupsError = ref('')
const activeGroupId = ref('DEFAULT')

const items = ref<CollectResourceItem[]>([])
const total = ref(0)
const page = ref(1)
const listLoading = ref(false)
const listLoadingMore = ref(false)
const listError = ref('')

const selectedIds = ref<string[]>([])
const actionError = ref('')
const notice = ref('')
const busy = ref(false)
const pendingAction = ref<PendingAction | null>(null)

const groupFormMode = ref<'' | 'create' | 'rename'>('')
const groupFormId = ref('')
const groupNameInput = ref('')
const groupFormError = ref('')
const groupSaving = ref(false)

let groupsSeq = 0
let listSeq = 0
let sessionSeq = 0

const dialogTitle = computed(() => props.title || '我的收藏')
const controlsLocked = computed(
  () =>
    busy.value ||
    groupsLoading.value ||
    listLoading.value ||
    listLoadingMore.value ||
    groupSaving.value ||
    !!pendingAction.value ||
    !!groupFormMode.value,
)
const activeGroupName = computed(() => {
  const found = groups.value.find((g) => g.id === activeGroupId.value)
  return found?.name || (activeGroupId.value === 'DEFAULT' ? '默认分组' : '收藏')
})
const selectedSet = computed(() => new Set(selectedIds.value))
const selectableItems = computed(() =>
  items.value.filter((it) => !!it.collectListId),
)
const selectedItems = computed(() =>
  items.value.filter((it) => selectedSet.value.has(it.collectListId)),
)
const allSelected = computed(
  () =>
    selectableItems.value.length > 0 &&
    selectableItems.value.every((it) => selectedSet.value.has(it.collectListId)),
)
const someSelected = computed(() =>
  selectableItems.value.some((it) => selectedSet.value.has(it.collectListId)),
)
const hasMore = computed(
  () => items.value.length > 0 && items.value.length < total.value,
)
const confirmText = computed(() => {
  const pending = pendingAction.value
  if (!pending) return ''
  if (pending.kind === 'delete-group') {
    return `确定删除分组「${pending.group.name}」？`
  }
  if (pending.items.length === 1) {
    return `确定取消收藏「${pending.items[0]?.name || '未命名'}」？`
  }
  return `确定取消收藏选中的 ${pending.items.length} 个项目？`
})
const confirmButtonText = computed(() => {
  const pending = pendingAction.value
  if (!pending) return ''
  if (busy.value) return '处理中…'
  return pending.kind === 'delete-group' ? '确认删除' : '确认取消收藏'
})

function withDefaultGroup(list: CollectGroup[]): CollectGroup[] {
  const hasDefault = list.some((g) => g.id === 'DEFAULT')
  const merged = hasDefault ? [...list] : [{ ...DEFAULT_GROUP }, ...list]
  const defaults = merged.filter((g) => g.id === 'DEFAULT')
  const rest = merged.filter((g) => g.id !== 'DEFAULT')
  return [...defaults, ...rest]
}

async function loadGroups(keepActive: boolean): Promise<void> {
  const seq = ++groupsSeq
  groupsLoading.value = true
  groupsError.value = ''
  try {
    const list = await listCollectionGroups()
    if (seq !== groupsSeq) return
    const normalized = withDefaultGroup(list)
    groups.value = normalized
    if (
      !keepActive ||
      !normalized.some((g) => g.id === activeGroupId.value)
    ) {
      activeGroupId.value = normalized[0]?.id || 'DEFAULT'
    }
  } catch (e: any) {
    if (seq !== groupsSeq) return
    groupsError.value = '加载收藏分组失败：' + (e?.message || String(e))
  } finally {
    if (seq === groupsSeq) groupsLoading.value = false
  }
}

async function loadListPage(targetPage: number, append: boolean): Promise<void> {
  const groupId = activeGroupId.value || 'DEFAULT'
  const seq = ++listSeq
  if (append) {
    listLoadingMore.value = true
  } else {
    listLoading.value = true
    listError.value = ''
  }
  try {
    const result = await listCollections({
      collectId: groupId,
      page: targetPage,
      limit: PAGE_SIZE,
      sortField: 'collectAt_desc',
    })
    if (seq !== listSeq) return
    if (append) {
      const seen = new Set(items.value.map((it) => it.collectListId))
      const fresh = result.items.filter((it) => !seen.has(it.collectListId))
      items.value = [...items.value, ...fresh]
    } else {
      items.value = result.items
    }
    total.value = result.total
    page.value = targetPage
    const currentIds = new Set(items.value.map((it) => it.collectListId))
    selectedIds.value = selectedIds.value.filter((id) => currentIds.has(id))
  } catch (e: any) {
    if (seq !== listSeq) return
    const message = e?.message || String(e)
    if (append) {
      actionError.value = '加载更多失败：' + message
    } else {
      items.value = []
      total.value = 0
      selectedIds.value = []
      listError.value = '加载收藏列表失败：' + message
    }
  } finally {
    if (seq === listSeq) {
      listLoading.value = false
      listLoadingMore.value = false
    }
  }
}

async function init(): Promise<void> {
  await loadGroups(false)
  if (!props.open) return
  if (groupsError.value) return
  await loadListPage(1, false)
}

function retryGroups() {
  if (busy.value || groupsLoading.value) return
  actionError.value = ''
  notice.value = ''
  void init()
}

function retryList() {
  if (controlsLocked.value) return
  actionError.value = ''
  notice.value = ''
  void loadListPage(1, false)
}

async function refresh(): Promise<void> {
  if (controlsLocked.value) return
  actionError.value = ''
  notice.value = ''
  pendingAction.value = null
  selectedIds.value = []
  groupFormMode.value = ''
  groupFormError.value = ''
  await loadGroups(true)
  if (!props.open) return
  if (groupsError.value) {
    items.value = []
    total.value = 0
    return
  }
  await loadListPage(1, false)
}

function selectGroup(groupId: string) {
  if (controlsLocked.value || groupId === activeGroupId.value) return
  activeGroupId.value = groupId
  selectedIds.value = []
  pendingAction.value = null
  actionError.value = ''
  notice.value = ''
  page.value = 1
  items.value = []
  total.value = 0
  void loadListPage(1, false)
}

function loadMore() {
  if (controlsLocked.value || !hasMore.value) return
  actionError.value = ''
  notice.value = ''
  void loadListPage(page.value + 1, true)
}

function toggleItem(item: CollectResourceItem) {
  if (controlsLocked.value || !item.collectListId) return
  const next = new Set(selectedIds.value)
  if (next.has(item.collectListId)) next.delete(item.collectListId)
  else next.add(item.collectListId)
  selectedIds.value = [...next]
}

function toggleAll(event: Event) {
  if (controlsLocked.value) return
  const checked = (event.target as HTMLInputElement).checked
  selectedIds.value = checked
    ? selectableItems.value.map((it) => it.collectListId)
    : []
}

function emitOpen(item: CollectResourceItem) {
  if (controlsLocked.value || item.deleted) return
  emit('open', item)
}

function emitLocate(item: CollectResourceItem) {
  if (controlsLocked.value || item.deleted) return
  emit('locate', item)
}

function startCreateGroup() {
  if (controlsLocked.value) return
  groupFormMode.value = 'create'
  groupFormId.value = ''
  groupNameInput.value = ''
  groupFormError.value = ''
  actionError.value = ''
  notice.value = ''
}

function startRenameGroup(group: CollectGroup) {
  if (controlsLocked.value || group.id === 'DEFAULT') return
  groupFormMode.value = 'rename'
  groupFormId.value = group.id
  groupNameInput.value = group.name
  groupFormError.value = ''
  actionError.value = ''
  notice.value = ''
}

function cancelGroupForm() {
  if (groupSaving.value) return
  groupFormMode.value = ''
  groupFormId.value = ''
  groupNameInput.value = ''
  groupFormError.value = ''
}

async function submitGroupForm(): Promise<void> {
  if (groupSaving.value) return
  const mode = groupFormMode.value
  if (!mode) return
  const name = groupNameInput.value.trim()
  if (!name) {
    groupFormError.value = '请输入分组名称'
    return
  }
  if (name.length > GROUP_NAME_MAX) {
    groupFormError.value = `分组名称最多 ${GROUP_NAME_MAX} 个字`
    return
  }
  if (
    groups.value.some(
      (g) => g.id !== groupFormId.value && g.name === name,
    )
  ) {
    groupFormError.value = '已存在同名分组'
    return
  }
  const session = sessionSeq
  groupSaving.value = true
  groupFormError.value = ''
  actionError.value = ''
  notice.value = ''
  try {
    if (mode === 'create') {
      const created = await createCollectionGroup(name)
      if (session !== sessionSeq) return
      groupFormMode.value = ''
      groupNameInput.value = ''
      notice.value = '分组创建成功'
      await loadGroups(true)
      if (session !== sessionSeq) return
      const targetId =
        created?.id || groups.value.find((g) => g.name === name)?.id
      if (targetId && groups.value.some((g) => g.id === targetId)) {
        activeGroupId.value = targetId
        selectedIds.value = []
        items.value = []
        total.value = 0
        await loadListPage(1, false)
      }
      if (session !== sessionSeq) return
      emit('groups-changed')
    } else {
      await renameCollectionGroup(groupFormId.value, name)
      if (session !== sessionSeq) return
      groupFormMode.value = ''
      groupFormId.value = ''
      groupNameInput.value = ''
      notice.value = '分组重命名成功'
      await loadGroups(true)
      if (session !== sessionSeq) return
      emit('groups-changed')
    }
  } catch (e: any) {
    if (session !== sessionSeq) return
    groupFormError.value =
      (mode === 'create' ? '新建分组失败：' : '重命名分组失败：') +
      (e?.message || String(e))
  } finally {
    if (session === sessionSeq) groupSaving.value = false
  }
}

function askDeleteGroup(group: CollectGroup) {
  if (
    controlsLocked.value ||
    group.id === 'DEFAULT'
  ) {
    return
  }
  actionError.value = ''
  notice.value = ''
  pendingAction.value = { kind: 'delete-group', group }
}

function askSingleCancel(item: CollectResourceItem) {
  if (controlsLocked.value) return
  if (!item.collectListId) {
    actionError.value = '该收藏项缺少记录 id，无法取消收藏'
    return
  }
  actionError.value = ''
  notice.value = ''
  pendingAction.value = {
    kind: 'cancel',
    items: [item],
    groupId: activeGroupId.value || 'DEFAULT',
  }
}

function askBatchCancel() {
  if (controlsLocked.value) return
  const list = selectedItems.value.filter((it) => !!it.collectListId)
  if (!list.length) return
  actionError.value = ''
  notice.value = ''
  pendingAction.value = {
    kind: 'cancel',
    items: list,
    groupId: activeGroupId.value || 'DEFAULT',
  }
}

function cancelAction() {
  if (busy.value) return
  pendingAction.value = null
  actionError.value = ''
}

async function confirmAction(): Promise<void> {
  const pending = pendingAction.value
  if (!pending || busy.value) return
  const session = sessionSeq
  busy.value = true
  actionError.value = ''
  notice.value = ''
  try {
    if (pending.kind === 'delete-group') {
      const group = pending.group
      await deleteCollectionGroup(group.id)
      if (session !== sessionSeq) return
      pendingAction.value = null
      selectedIds.value = []
      notice.value = `已删除分组「${group.name}」`
      await loadGroups(true)
      if (session !== sessionSeq) return
      emit('groups-changed')
      await loadListPage(1, false)
    } else {
      const ids = pending.items
        .map((it) => it.collectListId)
        .filter(Boolean)
      if (!ids.length) throw new Error('缺少要取消收藏的记录 id')
      await batchCancelCollect(ids, pending.groupId)
      if (session !== sessionSeq) return
      pendingAction.value = null
      selectedIds.value = selectedIds.value.filter((id) => !ids.includes(id))
      // 先本地移除，避免闪烁；再按当前页回源对齐（末页清空时回退一页）
      items.value = items.value.filter(
        (it) => !ids.includes(it.collectListId),
      )
      total.value = Math.max(0, total.value - ids.length)
      notice.value = `已取消收藏 ${ids.length} 项`
      emit('removed', { collectListIds: ids, collectId: pending.groupId })
      await loadGroups(true)
      if (session !== sessionSeq) return
      if (!items.value.length && page.value > 1) page.value -= 1
      await loadListPage(page.value, false)
    }
  } catch (e: any) {
    if (session !== sessionSeq) return
    if (pendingAction.value) {
      actionError.value =
        (pending.kind === 'delete-group'
          ? '删除分组失败：'
          : '取消收藏失败：') + (e?.message || String(e))
    }
  } finally {
    if (session === sessionSeq) busy.value = false
  }
}

function typeLabel(type: string): string {
  const t = String(type || '').toUpperCase()
  if (t === 'D') return '目录'
  if (t === 'F') return '文件'
  if (t === 'S' || t === 'P') return '分享'
  return type || '文件'
}

function typeBadgeClass(type: string): string {
  const t = String(type || '').toUpperCase()
  if (t === 'D') return 'is-dir'
  if (t === 'S' || t === 'P') return 'is-share'
  return 'is-file'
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
  groupsSeq += 1
  listSeq += 1
  sessionSeq += 1
  groups.value = []
  groupsLoading.value = false
  groupsError.value = ''
  activeGroupId.value = 'DEFAULT'
  items.value = []
  total.value = 0
  page.value = 1
  listLoading.value = false
  listLoadingMore.value = false
  listError.value = ''
  selectedIds.value = []
  actionError.value = ''
  notice.value = ''
  busy.value = false
  pendingAction.value = null
  groupFormMode.value = ''
  groupFormId.value = ''
  groupNameInput.value = ''
  groupFormError.value = ''
  groupSaving.value = false
}

function close() {
  if (busy.value || groupSaving.value) return
  emit('update:open', false)
}

watch(
  () => props.open,
  (open) => {
    resetState()
    if (open) void init()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  groupsSeq += 1
  listSeq += 1
  sessionSeq += 1
})
</script>

<style scoped>
.collect-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.collect-dialog {
  width: min(1000px, 100%); max-height: min(88vh, 820px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.collect-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.collect-dialog h3 { font-size: 16px; font-weight: 600; }
.subtitle {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.collect-body {
  display: flex; align-items: stretch; gap: 16px;
  min-height: 320px;
}
.group-panel {
  flex: none; width: 210px;
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px;
  border: 1px solid var(--divider); border-radius: 8px;
  background: var(--bg-subtle);
}
.group-panel-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.group-panel-title { font-weight: 600; font-size: 13px; }
.group-form {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px; border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface);
}
.group-form-title { font-size: 12px; color: var(--text-muted); }
.group-form input { padding: 6px 8px; font-size: 12px; }
.group-form-error { color: var(--danger); font-size: 12px; line-height: 1.5; }
.group-form-actions { display: flex; justify-content: flex-end; gap: 6px; }
.group-state { padding: 4px 0; }
.group-error { flex-direction: column; align-items: flex-start; }
.group-list { display: flex; flex-direction: column; gap: 4px; }
.group-item {
  display: flex; flex-direction: column; gap: 4px;
  padding: 4px; border-radius: 8px;
}
.group-item.active { background: var(--surface); box-shadow: var(--shadow-1); }
.group-main {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; padding: 7px 9px;
  background: transparent; color: var(--text);
  text-align: left; font-size: 13px; border-radius: 6px;
}
.group-main:hover { background: var(--hover); }
.group-main.active {
  color: var(--primary-soft-text); font-weight: 600;
  background: var(--primary-soft);
}
.group-main.active:hover { background: var(--primary-soft); }
.group-main:disabled { opacity: 0.6; }
.group-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.group-count {
  flex: none; font-size: 11px; color: var(--text-muted);
  font-weight: 400;
}
.group-ops {
  display: flex; justify-content: flex-end; gap: 6px; padding: 0 6px 2px;
}
.icon-text-btn {
  padding: 2px 4px; font-size: 11px;
  background: transparent; color: var(--text-muted);
  border-radius: 4px;
}
.icon-text-btn:hover { background: var(--hover); color: var(--text); }
.icon-text-btn:disabled { opacity: 0.5; }
.danger-text { color: var(--danger); }
.danger-text:hover { color: var(--danger); background: var(--danger-soft); }

.resource-panel {
  flex: 1 1 0; min-width: 0;
  display: flex; flex-direction: column; gap: 12px;
}
.collect-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 10px;
}
.toolbar-left, .toolbar-right {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
}
.active-group-name {
  font-weight: 600; font-size: 13px;
  max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.selected-count { color: var(--text-muted); font-size: 12px; }

.state { padding: 12px 0; color: var(--text-muted); }
.collect-table-wrap {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow-x: auto;
}
.collect-table { min-width: 760px; }
.collect-row {
  display: grid;
  grid-template-columns: 28px minmax(140px, 1.4fr) 58px minmax(120px, 1.2fr) 146px 200px;
  align-items: center; gap: 10px;
  padding: 8px 12px;
}
.collect-row + .collect-row { border-top: 1px solid var(--divider); }
.collect-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.collect-row.selected { background: var(--bg-subtle); }
.collect-row > div {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.col-check { display: flex; align-items: center; justify-content: center; }
.collect-dialog input[type='checkbox'] {
  flex: none; width: 15px; height: 15px; padding: 0; margin: 0;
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
.type-badge.is-share {
  background: var(--info-soft); color: var(--info-text);
}

.pager {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; color: var(--text-muted); font-size: 12px;
}
.pager-actions { display: flex; gap: 8px; }

.collect-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger);
  font-size: 12px; line-height: 1.6;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.list-error { align-items: center; }
.collect-notice {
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

.collect-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.collect-dialog .small { padding: 4px 10px; font-size: 12px; }
.danger-btn { color: var(--danger); }
.danger-solid { background: var(--danger); color: #fff; }
.danger-solid:hover { background: var(--danger); opacity: 0.9; }

@media (max-width: 720px) {
  .collect-body { flex-direction: column; }
  .group-panel { width: 100%; }
}
</style>
