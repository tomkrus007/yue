<template>
  <div v-if="open" class="transfer-mask" @click.self="close">
    <section class="transfer-dialog" role="dialog" aria-modal="true" aria-label="转存到">
      <header>
        <h3>转存到</h3>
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

      <div class="source-box">
        <div class="source-title">来源分享</div>
        <div class="source-name">{{ shareTitle || '未命名分享' }}</div>
        <div class="source-meta">
          <span class="type-badge" :class="shareType === 'D' ? 'is-dir' : 'is-file'">
            {{ shareType === 'D' ? '目录分享' : '文件分享' }}
          </span>
          <span v-if="shareCreator" class="muted">分享人：{{ shareCreator }}</span>
        </div>
      </div>

      <!-- 目录分享：整体 / 部分资源 -->
      <div v-if="shareType === 'D'" class="field">
        <div class="field-label">转存内容</div>
        <div class="mode-row">
          <label :class="{ active: mode === 'whole' }">
            <input
              v-model="mode"
              type="radio"
              value="whole"
              :disabled="busy"
            />
            <span>整体转存</span>
          </label>
          <label :class="{ active: mode === 'partial' }">
            <input
              v-model="mode"
              type="radio"
              value="partial"
              :disabled="busy"
            />
            <span>选择部分资源</span>
          </label>
        </div>

        <div v-if="mode === 'partial'" class="resource-box">
          <div v-if="sourceLoading" class="state">正在加载分享内资源…</div>
          <div v-else-if="sourceError" class="error-inline" role="alert">
            <span>{{ sourceError }}</span>
            <button
              class="secondary small"
              :disabled="busy"
              @click="reloadSource"
            >
              重试
            </button>
          </div>
          <template v-else-if="sourceItems.length">
            <div class="resource-head">
              <label class="check-all">
                <input
                  type="checkbox"
                  :checked="allSelected"
                  :indeterminate="someSelected && !allSelected"
                  :disabled="busy"
                  @change="toggleAll"
                />
                <span>全选</span>
              </label>
              <span class="muted">已选 {{ selectedKeys.length }} / {{ sourceItems.length }} 项</span>
            </div>
            <div class="resource-list">
              <label
                v-for="item in sourceItems"
                :key="itemKey(item)"
                class="resource-row"
              >
                <input
                  type="checkbox"
                  :checked="selectedKeySet.has(itemKey(item))"
                  :disabled="busy"
                  @change="toggleItem(item)"
                />
                <span class="resource-icon">{{ item.type === 'D' ? '📁' : '📄' }}</span>
                <span class="resource-name" :title="item.name">{{ item.name }}</span>
                <span class="resource-type">{{ item.type === 'D' ? '目录' : '文件' }}</span>
              </label>
            </div>
          </template>
          <div v-else class="state">
            未获取到分享内子项，可改用「整体转存」。
          </div>
        </div>
        <p v-else class="hint">
          将转存整条分享的全部内容；如需只保存部分条目，请选择「选择部分资源」。
        </p>
      </div>
      <div v-else class="field">
        <p class="hint">文件分享将整条转存到所选目标目录。</p>
      </div>

      <!-- 目标目录树 -->
      <div class="target-box">
        <div class="target-head">
          <span class="field-label">目标目录</span>
          <span v-if="selectedPath" class="target-selected">
            已选择：{{ selectedPath }}
          </span>
          <span v-else class="target-selected muted">请选择目标目录</span>
        </div>

        <div class="tree-box" role="tree" aria-label="目标目录树">
          <div v-if="!visibleRows.length" class="state">暂无可用目录</div>
          <template v-for="row in visibleRows" :key="row.node.id">
            <div
              class="tree-row"
              :class="{
                selected: row.node.id === selectedId,
                forbidden: row.node.forbidden,
              }"
              :style="{ paddingLeft: 8 + row.depth * 18 + 'px' }"
            >
              <button
                v-if="
                  !row.node.forbidden &&
                  (!row.node.loaded ||
                    row.node.loading ||
                    row.node.children.length)
                "
                type="button"
                class="tree-toggle"
                :disabled="row.node.loading || busy"
                :title="row.node.expanded ? '收起' : '展开'"
                :aria-label="row.node.expanded ? '收起' : '展开'"
                @click.stop="toggleNode(row.node)"
              >
                <span v-if="row.node.loading" class="loading-dot">…</span>
                <span v-else class="caret" :class="{ open: row.node.expanded }">
                  <AppIcon name="chevronRight" />
                </span>
              </button>
              <span v-else class="tree-toggle-spacer" />

              <button
                type="button"
                class="tree-select"
                :disabled="row.node.forbidden || busy || phase === 'done'"
                :title="row.node.forbidden ? '该目录不可用' : row.node.path"
                @click="selectNode(row.node)"
              >
                <AppIcon name="folder" />
                <span class="tree-name">{{ row.node.name }}</span>
                <span v-if="row.node.forbidden" class="tree-tag">不可选</span>
              </button>
            </div>

            <div
              v-if="row.node.error"
              class="tree-error"
              :style="{ paddingLeft: 34 + row.depth * 18 + 'px' }"
            >
              {{ row.node.error }}
            </div>
            <div
              v-else-if="
                row.node.expanded &&
                row.node.loaded &&
                !row.node.children.length
              "
              class="tree-empty"
              :style="{ paddingLeft: 34 + row.depth * 18 + 'px' }"
            >
              无子目录
            </div>
          </template>
        </div>
        <p class="hint">
          仅展示可进入的目录；子目录按需加载，加载失败可再次点击箭头重试。
        </p>
      </div>

      <div v-if="phase === 'transferring'" class="progress-box">
        <div class="progress-head">
          <span>正在转存…</span>
          <span v-if="progress > 0">{{ Math.round(progress) }}%</span>
        </div>
        <div
          class="progress-track"
          role="progressbar"
          :aria-valuenow="Math.round(progress)"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <div class="progress-fill" :style="{ width: progress + '%' }" />
        </div>
      </div>

      <p v-if="error" class="error-bar" role="alert">{{ error }}</p>
      <p v-if="notice" class="notice-bar" role="status">{{ notice }}</p>

      <footer>
        <template v-if="phase === 'done'">
          <button class="small" @click="close">完成</button>
        </template>
        <template v-else>
          <button class="secondary small" :disabled="busy" @click="close">
            取消
          </button>
          <button class="small" :disabled="!canSubmit" @click="runTransfer">
            {{ busy ? '转存中…' : '确认转存' }}
          </button>
        </template>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { authService } from '../services/auth'
import {
  copyProgress,
  listDir,
  type PanShareItem,
  type PanShareResource,
} from '../services/disk-pan'
import {
  listMyShareChildren,
  normalizeResourceType,
  transferShareWithResources,
  type DiskShareResourceItem,
} from '../services/disk-share-extra'

interface TargetRoot {
  id: string
  name: string
}

interface TreeNode {
  id: string
  name: string
  /** 从根到当前节点的显示路径 */
  path: string
  forbidden: boolean
  loaded: boolean
  loading: boolean
  expanded: boolean
  error: string
  children: TreeNode[]
}

interface ShareRef {
  id: string
  title?: string
  name?: string
  resourceId?: string
  resourceType?: 'D' | 'F'
  creatorName?: string
  shareType?: 'P' | 'K' | 'S'
  way?: 1 | 2
}

const props = defineProps<{
  open: boolean
  /** 分享条目（PanShareItem 或精简的 {id,title,resourceType,resourceId}） */
  share: PanShareItem | ShareRef | null
  /** 默认目标根目录，缺省为个人盘根（当前用户 id） */
  targetRootId?: string
  /** 可选目标根列表；不传时使用 targetRootId 或当前用户个人盘根 */
  roots?: Array<{ id: string; name: string }>
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (
    e: 'done',
    payload: {
      shareId: string
      targetId: string
      targetName: string
      targetPath: string
      count: number
      whole: boolean
    },
  ): void
}>()

const tree = ref<TreeNode[]>([])
const selectedId = ref('')
const selectedName = ref('')
const selectedPath = ref('')

const sourceItems = ref<DiskShareResourceItem[]>([])
const selectedKeys = ref<string[]>([])
const sourceLoading = ref(false)
const sourceError = ref('')
const mode = ref<'whole' | 'partial'>('whole')

const phase = ref<'idle' | 'transferring' | 'done'>('idle')
const progress = ref(0)
const error = ref('')
const notice = ref('')

let openSeq = 0

const shareId = computed(() => String(props.share?.id || '').trim())
const shareTitle = computed(() => {
  const s = props.share as any
  return String(s?.title || s?.name || '').trim()
})
const shareCreator = computed(() => {
  const s = props.share as any
  return String(s?.creatorName || '').trim()
})
const shareResourceId = computed(() => {
  const s = props.share as any
  return String(s?.resourceId || '').trim()
})
const shareWay = computed<1 | 2>(() => {
  const s = props.share as any
  return s?.way === 1 ? 1 : 2
})
const shareType = computed<'D' | 'F'>(() =>
  normalizeResourceType((props.share as any)?.resourceType, 'F'),
)

const busy = computed(() => phase.value === 'transferring')
const canSubmit = computed(
  () =>
    !busy.value &&
    phase.value !== 'done' &&
    !!shareId.value &&
    !!selectedId.value &&
    (shareType.value !== 'D' ||
      mode.value === 'whole' ||
      selectedKeys.value.length > 0),
)

const selectedKeySet = computed(() => new Set(selectedKeys.value))
const allSelected = computed(
  () =>
    sourceItems.value.length > 0 &&
    sourceItems.value.every((it) => selectedKeySet.value.has(itemKey(it))),
)
const someSelected = computed(() =>
  sourceItems.value.some((it) => selectedKeySet.value.has(itemKey(it))),
)

const visibleRows = computed(() => {
  const rows: Array<{ node: TreeNode; depth: number }> = []
  const walk = (nodes: TreeNode[], depth: number) => {
    for (const node of nodes) {
      rows.push({ node, depth })
      if (node.expanded) walk(node.children, depth + 1)
    }
  }
  walk(tree.value, 0)
  return rows
})

function itemKey(item: DiskShareResourceItem): string {
  return item.resourceId || item.id
}

function uniqueRoots(list: Array<{ id: string; name?: string }>): TargetRoot[] {
  const seen = new Set<string>()
  const out: TargetRoot[] = []
  for (const root of list) {
    const id = String(root?.id || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: String(root?.name || id) })
  }
  return out
}

function deriveRoots(): TargetRoot[] {
  if (props.roots && props.roots.length) return uniqueRoots(props.roots)
  const uid = String(authService.getCurrentUserId() || '').trim()
  const explicit = String(props.targetRootId || '').trim()
  if (explicit) {
    return [
      { id: explicit, name: explicit === uid ? '个人盘' : '目标目录' },
    ]
  }
  if (uid) return [{ id: uid, name: '个人盘' }]
  return []
}

function createNode(
  id: string,
  name: string,
  parentPath: string,
  forbidden = false,
): TreeNode {
  const path = parentPath ? `${parentPath} / ${name}` : name
  return {
    id,
    name,
    path,
    forbidden,
    loaded: false,
    loading: false,
    expanded: false,
    error: '',
    children: [],
  }
}

function resetState() {
  openSeq++
  tree.value = []
  selectedId.value = ''
  selectedName.value = ''
  selectedPath.value = ''
  sourceItems.value = []
  selectedKeys.value = []
  sourceLoading.value = false
  sourceError.value = ''
  mode.value = 'whole'
  phase.value = 'idle'
  progress.value = 0
  error.value = ''
  notice.value = ''
}

function selectNode(node: TreeNode) {
  if (node.forbidden || busy.value || phase.value === 'done') return
  selectedId.value = node.id
  selectedName.value = node.name
  selectedPath.value = node.path
  error.value = ''
}

async function toggleNode(node: TreeNode) {
  if (node.forbidden || node.loading || busy.value) return
  if (node.loaded) {
    node.expanded = !node.expanded
    return
  }
  node.expanded = true
  node.loading = true
  node.error = ''
  const seq = openSeq
  try {
    const items = await listDir(node.id)
    if (seq !== openSeq) return
    node.children = items
      .filter(
        (it) =>
          it &&
          it.type === 'D' &&
          !!it.id &&
          it.permissions?.readable !== false,
      )
      .map((it) => createNode(String(it.id), String(it.name || it.id), node.path))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    node.loaded = true
  } catch (e: any) {
    if (seq !== openSeq) return
    node.error = '加载子目录失败：' + (e?.message || String(e))
    node.expanded = false
    node.loaded = false
  } finally {
    if (seq === openSeq) node.loading = false
  }
}

async function loadSource(seq: number) {
  if (!shareId.value || shareType.value !== 'D') return
  sourceLoading.value = true
  sourceError.value = ''
  try {
    let list = await listMyShareChildren(shareId.value)
    if (seq !== openSeq) return
    // 分享内只有根目录自身时，继续按目录 id 拉取子项
    if (
      list.length === 1 &&
      shareResourceId.value &&
      list[0]!.type === 'D' &&
      (list[0]!.id === shareResourceId.value ||
        list[0]!.resourceId === shareResourceId.value)
    ) {
      try {
        const children = await listMyShareChildren(
          shareId.value,
          shareResourceId.value,
          'D',
          shareWay.value,
        )
        if (seq !== openSeq) return
        if (children.length) list = children
      } catch {
        /* 保留根资源列表，允许整体转存 */
      }
    }
    sourceItems.value = list
    selectedKeys.value = list.map(itemKey)
  } catch (e: any) {
    if (seq !== openSeq) return
    sourceItems.value = []
    selectedKeys.value = []
    // 回退：直接列分享根目录（分享资源接口失败时尝试目录列表）
    if (shareResourceId.value) {
      try {
        const fallback = await listMyShareChildren(
          shareId.value,
          shareResourceId.value,
          'D',
          shareWay.value,
        )
        if (seq !== openSeq) return
        sourceItems.value = fallback
        selectedKeys.value = fallback.map(itemKey)
        return
      } catch {
        /* 走下方错误提示 */
      }
    }
    sourceError.value = '加载分享子项失败：' + (e?.message || String(e))
  } finally {
    if (seq === openSeq) sourceLoading.value = false
  }
}

function reloadSource() {
  if (sourceLoading.value || busy.value) return
  void loadSource(openSeq)
}

function toggleItem(item: DiskShareResourceItem) {
  if (busy.value) return
  const key = itemKey(item)
  const next = new Set(selectedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selectedKeys.value = [...next]
}

function toggleAll(event: Event) {
  if (busy.value) return
  const checked = (event.target as HTMLInputElement).checked
  selectedKeys.value = checked ? sourceItems.value.map(itemKey) : []
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitTransferTask(taskId: string, seq: number) {
  while (seq === openSeq) {
    const p = await copyProgress(taskId)
    if (seq !== openSeq) throw new Error('转存已取消')
    progress.value = p.progress
    if (p.failed) throw new Error(p.message || '服务端返回失败状态')
    if (p.cancelled) throw new Error('转存已取消')
    if (p.done) return
    await sleep(500)
  }
  throw new Error('转存已取消')
}

function selectedResources(): PanShareResource[] {
  return sourceItems.value
    .filter((it) => selectedKeySet.value.has(itemKey(it)))
    .map((it) => ({
      resourceId: it.resourceId || it.id,
      resourceType: it.type,
    }))
}

async function runTransfer() {
  if (!canSubmit.value) return
  const targetId = selectedId.value
  const targetName = selectedName.value
  const targetPath = selectedPath.value
  const id = shareId.value
  if (!id) {
    error.value = '缺少分享信息'
    return
  }
  if (!targetId) {
    error.value = '请选择目标目录'
    return
  }
  const whole = shareType.value !== 'D' || mode.value === 'whole'
  const resources = whole ? [] : selectedResources()
  if (!whole && !resources.length) {
    error.value = '请至少选择一个要转存的资源'
    return
  }
  error.value = ''
  notice.value = ''
  progress.value = 0
  phase.value = 'transferring'
  const seq = openSeq
  try {
    const result = await transferShareWithResources(
      id,
      targetId,
      resources,
      whole,
    )
    if (!result.done && result.taskId) {
      await waitTransferTask(result.taskId, seq)
    }
    if (seq !== openSeq) return
    progress.value = 100
    phase.value = 'done'
    const count = whole ? Math.max(sourceItems.value.length, 1) : resources.length
    notice.value = `已转存到「${targetPath || targetName}」`
    emit('done', {
      shareId: id,
      targetId,
      targetName,
      targetPath,
      count,
      whole,
    })
  } catch (e: any) {
    if (seq !== openSeq) return
    phase.value = 'idle'
    error.value = '转存失败：' + (e?.message || String(e))
  }
}

async function init() {
  resetState()
  if (!props.open) return
  if (!props.share || !shareId.value) {
    error.value = '缺少分享信息，无法转存'
    return
  }
  const roots = deriveRoots()
  if (!roots.length) {
    error.value = '没有可用的目标目录，请先登录或传入 roots'
    return
  }
  tree.value = roots.map((r) => createNode(r.id, r.name, ''))
  const preferred =
    tree.value.find((n) => n.id === props.targetRootId) || tree.value[0]
  if (preferred && !preferred.forbidden) {
    selectNode(preferred)
    if (tree.value.length === 1) void toggleNode(preferred)
  }
  void loadSource(openSeq)
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      resetState()
      return
    }
    void init()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  openSeq++
})

function close() {
  if (busy.value) return
  emit('update:open', false)
}
</script>

<style scoped>
.transfer-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.transfer-dialog {
  width: min(620px, 100%); max-height: min(88vh, 820px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.transfer-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.transfer-dialog h3 { font-size: 16px; font-weight: 600; }

.source-box {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.source-title { color: var(--text-muted); font-size: 12px; }
.source-name { font-weight: 600; word-break: break-all; line-height: 1.5; }
.source-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.type-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.type-badge.is-dir {
  background: var(--primary-soft); color: var(--primary-soft-text);
}
.muted { color: var(--text-muted); font-size: 12px; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.state { padding: 8px 4px; color: var(--text-muted); }

.field { display: flex; flex-direction: column; gap: 8px; }
.field-label { font-size: 13px; font-weight: 600; }
.mode-row { display: flex; gap: 8px; }
.mode-row label {
  flex: 1 1 0;
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  padding: 8px 12px;
  border: 1px solid var(--border); border-radius: 8px;
  color: var(--text-muted); cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.mode-row label:hover { background: var(--hover); }
.mode-row label.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-weight: 500;
}
.transfer-dialog input[type='checkbox'],
.transfer-dialog input[type='radio'] {
  flex: none; width: 15px; height: 15px;
  padding: 0; margin: 0;
}

.resource-box {
  border: 1px solid var(--divider); border-radius: 8px;
  background: var(--surface);
  overflow: hidden;
}
.resource-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 12px;
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--divider);
  font-size: 12px;
}
.check-all { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
.resource-list { max-height: 200px; overflow-y: auto; }
.resource-row {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 12px; cursor: pointer;
}
.resource-row + .resource-row { border-top: 1px solid var(--divider); }
.resource-row:hover { background: var(--hover); }
.resource-icon { flex: none; }
.resource-name {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.resource-type { flex: none; color: var(--text-muted); font-size: 11px; }

.target-box { display: flex; flex-direction: column; gap: 8px; }
.target-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
}
.target-selected {
  font-size: 12px; color: var(--primary-soft-text);
  word-break: break-all; text-align: right;
}
.target-selected.muted { color: var(--text-muted); }

.tree-box {
  max-height: min(34vh, 280px); overflow-y: auto;
  border: 1px solid var(--divider); border-radius: 8px;
  padding: 4px 0; background: var(--surface);
}
.tree-row {
  display: flex; align-items: center; gap: 2px;
  min-height: 32px; padding-right: 8px;
}
.tree-row:hover { background: var(--hover); }
.tree-row.selected { background: var(--primary-soft); }
.tree-row.forbidden { opacity: 0.55; }
.tree-toggle {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; padding: 0;
  background: transparent; color: var(--text-muted); border-radius: 4px;
}
.tree-toggle:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.tree-toggle-spacer { flex: none; width: 24px; height: 24px; }
.caret { display: inline-flex; transition: transform 0.15s; }
.caret.open { transform: rotate(90deg); }
.loading-dot { font-size: 12px; line-height: 1; }
.tree-select {
  flex: 1; min-width: 0;
  display: flex; align-items: center; gap: 8px;
  padding: 5px 8px; background: transparent; color: var(--text);
  border-radius: 6px; text-align: left; font-size: 13px;
}
.tree-select:hover:not(:disabled) { background: transparent; }
.tree-select:disabled { opacity: 1; cursor: not-allowed; }
.tree-name {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.tree-tag {
  flex: none; padding: 0 6px; border-radius: 4px; font-size: 11px;
  background: var(--chip-bg); color: var(--chip-text);
}
.tree-error {
  padding: 4px 8px 6px 0;
  color: var(--danger); font-size: 12px; line-height: 1.5;
}
.tree-empty {
  padding: 4px 8px 6px 0;
  color: var(--text-muted); font-size: 12px;
}

.progress-box {
  display: flex; flex-direction: column; gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--divider); border-radius: 8px;
  background: var(--bg-subtle);
}
.progress-head {
  display: flex; align-items: center; justify-content: space-between;
  font-weight: 600;
}
.progress-track {
  height: 8px; border-radius: 999px;
  background: var(--surface-2); overflow: hidden;
}
.progress-fill {
  height: 100%; border-radius: 999px;
  background: var(--primary); transition: width 0.2s;
}

.error-bar {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.notice-bar {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text);
  font-size: 12px; line-height: 1.5; word-break: break-word;
}
.error-inline {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 10px; color: var(--danger); font-size: 12px;
}
.transfer-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 12px; border-top: 1px solid var(--divider);
}
.transfer-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
