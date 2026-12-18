<template>
  <div v-if="open" class="move-mask" @click.self="close">
    <section class="move-dialog" role="dialog" aria-modal="true" aria-label="移动到">
      <header>
        <div class="move-head">
          <h3>移动到</h3>
          <span v-if="item" class="move-item-name" :title="item.name">
            {{ item.name }}
          </span>
        </div>
        <button
          type="button"
          class="secondary small"
          :disabled="busy"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <p class="hint">
        选择目标目录（仅展示目录）；不能移动到自身或自身子目录。
      </p>

      <div class="selected-line">
        <span class="field-label">目标目录</span>
        <span v-if="selectedPath" class="selected-path" :title="selectedPath">
          {{ selectedPath }}
        </span>
        <span v-else class="selected-path muted">请选择目标目录</span>
      </div>

      <div class="tree-box" role="tree" aria-label="目标目录树">
        <div v-if="!rootNode" class="state">没有可用的目标目录</div>
        <template v-else>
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
                :disabled="row.node.forbidden || busy"
                :title="row.node.forbidden ? forbiddenText : row.node.path"
                @click="selectNode(row.node)"
              >
                <AppIcon name="folder" />
                <span class="tree-name">{{ row.node.name }}</span>
                <span
                  v-if="currentParentId && row.node.id === currentParentId"
                  class="tree-tag"
                >
                  当前目录
                </span>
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
        </template>
      </div>

      <p v-if="error" class="move-error" role="alert">{{ error }}</p>

      <footer>
        <button
          type="button"
          class="secondary small"
          :disabled="busy"
          @click="close"
        >
          取消
        </button>
        <button
          type="button"
          class="small"
          :disabled="!canSubmit"
          @click="submitMove"
        >
          {{ busy ? '移动中…' : '移动到此处' }}
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { listMyShareChildren, moveShareItem } from '../services/disk-share-extra'

interface MoveItem {
  id: string
  name: string
  type: 'D' | 'F'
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

const props = withDefaults(
  defineProps<{
    open: boolean
    shareId: string
    item: MoveItem | null
    /** 起始根目录（分享根目录，或文件分享时的个人盘根） */
    rootId?: string
    rootName?: string
    /** 1 = 我的共享（列表不带分享头）；2 = 共享上下文（带分享头） */
    listWay?: 1 | 2
    /** 当前所在父目录 id，仅用于在树中标注 */
    currentParentId?: string
  }>(),
  {
    rootId: '',
    rootName: '',
    listWay: 1,
    currentParentId: '',
  },
)

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (
    e: 'moved',
    payload: { shareId: string; targetId: string; targetName: string },
  ): void
}>()

const rootNode = ref<TreeNode | null>(null)
const selectedId = ref('')
const selectedName = ref('')
const selectedPath = ref('')
const error = ref('')
const busy = ref(false)
let openSeq = 0

const forbiddenText = '不能移动到自身或自身子目录'

const visibleRows = computed(() => {
  const rows: Array<{ node: TreeNode; depth: number }> = []
  const walk = (nodes: TreeNode[], depth: number) => {
    for (const node of nodes) {
      rows.push({ node, depth })
      if (node.expanded) walk(node.children, depth + 1)
    }
  }
  if (rootNode.value) walk([rootNode.value], 0)
  return rows
})

const canSubmit = computed(
  () =>
    !busy.value &&
    !!selectedId.value &&
    !!selectedPath.value &&
    !(
      props.item?.type === 'D' &&
      selectedId.value === String(props.item?.id || '')
    ),
)

function createNode(
  id: string,
  name: string,
  parentPath: string,
  forbidden = false,
): TreeNode {
  return {
    id,
    name,
    path: parentPath ? `${parentPath} / ${name}` : name,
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
  rootNode.value = null
  selectedId.value = ''
  selectedName.value = ''
  selectedPath.value = ''
  error.value = ''
  busy.value = false
}

function selectNode(node: TreeNode) {
  if (node.forbidden || busy.value) return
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
  const way = props.listWay === 2 ? 2 : 1
  try {
    const items = await listMyShareChildren(props.shareId, node.id, 'D', way)
    if (seq !== openSeq) return
    const forbiddenId =
      props.item?.type === 'D' ? String(props.item.id || '') : ''
    node.children = items
      .filter((it) => {
        if (!it || it.type !== 'D' || !it.id) return false
        if (it.permissions?.readable === false) return false
        // 防止服务端异常返回自身造成树循环
        if (String(it.id) === node.id) return false
        return true
      })
      .map((it) => {
        const id = String(it.id)
        return createNode(
          id,
          String(it.name || it.title || id),
          node.path,
          !!forbiddenId && id === forbiddenId,
        )
      })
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

async function submitMove() {
  if (!canSubmit.value) return
  const item = props.item
  const targetId = selectedId.value
  const targetName = selectedName.value || selectedPath.value
  if (!item) {
    error.value = '缺少要移动的子项'
    return
  }
  if (item.type === 'D' && targetId === String(item.id)) {
    error.value = forbiddenText
    return
  }
  error.value = ''
  busy.value = true
  const seq = openSeq
  try {
    await moveShareItem(props.shareId, item, targetId)
    if (seq !== openSeq) return
    emit('moved', { shareId: props.shareId, targetId, targetName })
    emit('update:open', false)
  } catch (e: any) {
    if (seq !== openSeq) return
    error.value = String(e?.message || e || '移动失败')
  } finally {
    if (seq === openSeq) busy.value = false
  }
}

function close() {
  if (busy.value) return
  emit('update:open', false)
}

function init() {
  resetState()
  if (!props.open) return
  const sid = String(props.shareId || '').trim()
  if (!sid) {
    error.value = '缺少分享 ID'
    return
  }
  const item = props.item
  if (!item || !String(item.id || '').trim()) {
    error.value = '缺少要移动的子项'
    return
  }
  const rootId = String(props.rootId || '').trim()
  if (!rootId) {
    error.value = '没有可用的目标目录'
    return
  }
  const rootForbidden =
    item.type === 'D' && rootId === String(item.id || '').trim()
  const node = createNode(
    rootId,
    String(props.rootName || '分享根目录'),
    '',
    rootForbidden,
  )
  rootNode.value = node
  // 自动展开根目录，方便直接选择下级目录
  const reactiveRoot = rootNode.value
  if (reactiveRoot && !reactiveRoot.forbidden) void toggleNode(reactiveRoot)
}

watch(
  () => [props.open, props.shareId, props.item?.id] as const,
  () => {
    if (!props.open) {
      resetState()
      return
    }
    init()
  },
  { immediate: true },
)
</script>

<style scoped>
.move-mask {
  position: fixed; inset: 0; z-index: 70;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.move-dialog {
  width: min(620px, 100%); max-height: min(88vh, 780px); overflow-y: auto;
  padding: 20px 22px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 12px;
  font-size: 13px;
}
.move-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.move-head { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.move-dialog h3 { font-size: 16px; font-weight: 600; flex: none; }
.move-item-name {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.muted { color: var(--text-muted); font-size: 12px; }
.state { padding: 8px 4px; color: var(--text-muted); }

.selected-line {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
}
.field-label { font-size: 13px; font-weight: 600; flex: none; }
.selected-path {
  font-size: 12px; color: var(--primary-soft-text);
  word-break: break-all; text-align: right;
}
.selected-path.muted { color: var(--text-muted); }

.tree-box {
  max-height: min(44vh, 340px); overflow-y: auto;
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

.move-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.move-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 12px; border-top: 1px solid var(--divider);
}
.move-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
