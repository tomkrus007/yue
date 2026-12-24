<template>
  <div v-if="open" class="mc-mask" @click.self="close">
    <section class="mc-dialog" role="dialog" aria-modal="true" :aria-label="title">
      <header>
        <h3>{{ title }}</h3>
        <button
          class="secondary small"
          :disabled="!canClose"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <div class="mc-source">
        <div class="source-title">来源条目（{{ sourceCount }} 项）</div>
        <div
          class="source-names"
          :title="sourceFiles.map((f) => f.name).join('、')"
        >
          {{ sourceSummary }}
        </div>
        <div class="hint">
          {{
            mode === 'move'
              ? '移动到目标目录后，原位置不再保留这些条目。'
              : '复制会在目标目录生成副本，原位置保留。'
          }}
        </div>
      </div>

      <div class="mc-target">
        <div class="target-head">
          <span class="field-label">目标目录</span>
          <span v-if="selectedId" class="target-selected">
            已选择：{{ selectedName }}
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
                :disabled="row.node.loading"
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
                :disabled="
                  row.node.forbidden || busy || phase === 'done'
                "
                :title="
                  row.node.forbidden
                    ? '不能选择自身或其子目录'
                    : row.node.name
                "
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
          只展示可进入的目录；不能选择来源目录自身或其子目录。
        </p>
      </div>

      <div
        v-if="phase === 'copying' || phase === 'moving'"
        class="mc-progress"
      >
        <div class="progress-head">
          <span>{{ phase === 'copying' ? '正在复制' : '正在移动' }}</span>
          <span v-if="phase === 'copying'">{{ Math.round(progress) }}%</span>
        </div>
        <div
          class="progress-track"
          role="progressbar"
          :aria-valuenow="Math.round(progress)"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <div
            class="progress-fill"
            :style="{
              width: (phase === 'moving' ? 100 : progress) + '%',
            }"
          />
        </div>
        <div class="progress-sub">
          {{
            phase === 'copying'
              ? '正在处理复制任务，可随时取消。'
              : '正在移动到目标目录…'
          }}
        </div>
      </div>

      <p v-if="error" class="mc-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="mc-notice" role="status">{{ notice }}</p>

      <footer>
        <template v-if="phase === 'copying'">
          <button
            class="secondary small"
            :disabled="cancelling"
            @click="cancelRunningCopy"
          >
            {{ cancelling ? '正在取消…' : '取消复制' }}
          </button>
          <button class="small" disabled>{{ actionLabel }}中…</button>
        </template>
        <template
          v-else-if="
            phase === 'done' || phase === 'failed' || phase === 'cancelled'
          "
        >
          <button class="small" @click="close">关闭</button>
        </template>
        <template v-else>
          <button class="secondary small" :disabled="busy" @click="close">
            取消
          </button>
          <button class="small" :disabled="!canSubmit" @click="runAction">
            {{ phase === 'moving' ? '移动中…' : actionLabel }}
          </button>
        </template>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { authService } from '../services/auth'
import type { PanCopyProgress, PanCopyResult } from '../services/disk-pan'
import { useDiskStore, type DiskFileRef } from '../stores/disk'

/** 自定义操作实现（群聊抽屉等非当前云盘列表场景）；缺省走 disk store */
export interface DiskMoveCopyOps {
  listDirs: (dirId: string) => Promise<Array<{ id: string; name: string }>>
  move: (files: DiskFileRef[], targetDirId: string) => Promise<void>
  copy: (files: DiskFileRef[], targetDirId: string) => Promise<PanCopyResult>
  copyProgress: (taskId: string) => Promise<PanCopyProgress>
  cancelCopy: (taskId: string) => Promise<unknown>
  refresh: () => Promise<void>
}

interface TargetRoot {
  id: string
  name: string
}

interface TreeNode {
  id: string
  name: string
  /** 来源目录自身或其子目录，禁止作为目标 */
  forbidden: boolean
  loaded: boolean
  loading: boolean
  expanded: boolean
  error: string
  children: TreeNode[]
}

type Phase = 'idle' | 'moving' | 'copying' | 'done' | 'failed' | 'cancelled'

const props = defineProps<{
  open: boolean
  /** move = 移动，copy = 复制 */
  mode: 'move' | 'copy'
  /** 来源条目，支持单选/多选 */
  files: DiskFileRef[]
  /** 可选目标根目录；不传时按当前盘根/当前团队或部门推导 */
  roots?: TargetRoot[]
  /** 单根目录快捷传参（roots 为空时生效） */
  rootDirId?: string
  rootName?: string
  /** 自定义操作实现；缺省走 disk store */
  ops?: DiskMoveCopyOps
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 移动完成、复制完成/取消后触发，T7 用于刷新列表 */
  (
    e: 'done',
    payload: {
      mode: 'move' | 'copy'
      targetId: string
      targetName: string
      count: number
    },
  ): void
  (e: 'cancelled', payload: { taskId: string }): void
}>()

const disk = useDiskStore()

const tree = ref<TreeNode[]>([])
const selectedId = ref('')
const selectedName = ref('')
const phase = ref<Phase>('idle')
const progress = ref(0)
const error = ref('')
const notice = ref('')
const cancelling = ref(false)
const activeTaskId = ref('')

let openSeq = 0
let pollSeq = 0

const sourceFiles = computed(() => props.files || [])
const sourceCount = computed(() => sourceFiles.value.length)
const sourceSummary = computed(() => {
  const names = sourceFiles.value.map((f) => f.name)
  if (!names.length) return '未选择条目'
  const shown = names.slice(0, 3).join('、')
  return names.length > 3
    ? `${shown} 等 ${names.length} 项`
    : `${shown}（${names.length} 项）`
})
const sourceDirIds = computed(
  () =>
    new Set(
      sourceFiles.value.filter((f) => f.type === 'D').map((f) => f.id),
    ),
)
const title = computed(() => (props.mode === 'move' ? '移动到' : '复制到'))
const actionLabel = computed(() => (props.mode === 'move' ? '移动' : '复制'))
const busy = computed(
  () => phase.value === 'moving' || phase.value === 'copying',
)
const canClose = computed(() => !busy.value && !cancelling.value)
const canSubmit = computed(
  () =>
    !busy.value &&
    phase.value !== 'done' &&
    !!selectedId.value &&
    sourceCount.value > 0,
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

function uniqueRoots(list: TargetRoot[]): TargetRoot[] {
  const seen = new Set<string>()
  const out: TargetRoot[] = []
  for (const root of list) {
    if (!root || !root.id || seen.has(root.id)) continue
    seen.add(root.id)
    out.push({ id: root.id, name: root.name || root.id })
  }
  return out
}

/** 未显式传入 roots 时，从当前盘/当前团队或部门推导可选根目录 */
function deriveRoots(): TargetRoot[] {
  if (props.roots && props.roots.length) return uniqueRoots(props.roots)
  if (props.rootDirId) {
    return uniqueRoots([
      { id: props.rootDirId, name: props.rootName || '目标目录' },
    ])
  }
  const drive = disk.currentDrive
  if (!drive) return []
  if (drive.kind === 'private') {
    const id = authService.getCurrentUserId()
    return id ? [{ id, name: drive.name || '个人盘' }] : []
  }
  if (drive.kind === 'public') {
    const id = drive.classId || disk.trail[0]?.id || ''
    return id ? [{ id, name: drive.name || '公开文档' }] : []
  }
  if (drive.kind === 'team' || drive.kind === 'org') {
    const current = disk.trail[1]
    if (current?.id) return [{ id: current.id, name: current.name }]
    return uniqueRoots(
      disk.subEntries
        .filter((entry) => entry.type === 'D' && !!entry.id)
        .map((entry) => ({ id: entry.id, name: entry.name })),
    )
  }
  return []
}

function createNode(
  id: string,
  name: string,
  inheritedForbidden: boolean,
): TreeNode {
  return {
    id,
    name,
    forbidden: inheritedForbidden || sourceDirIds.value.has(id),
    loaded: false,
    loading: false,
    expanded: false,
    error: '',
    children: [],
  }
}

function stopPolling() {
  pollSeq++
}

function resetState() {
  openSeq++
  stopPolling()
  tree.value = []
  selectedId.value = ''
  selectedName.value = ''
  phase.value = 'idle'
  progress.value = 0
  error.value = ''
  notice.value = ''
  cancelling.value = false
  activeTaskId.value = ''
}

async function toggleNode(node: TreeNode) {
  if (node.forbidden || node.loading) return
  if (node.loaded) {
    node.expanded = !node.expanded
    return
  }
  node.expanded = true
  node.loading = true
  node.error = ''
  const seq = openSeq
  try {
    const dirs = props.ops
      ? await props.ops.listDirs(node.id)
      : await disk.listDirs(node.id)
    if (seq !== openSeq) return
    node.children = dirs.map((dir) =>
      createNode(dir.id, dir.name, node.forbidden),
    )
    node.loaded = true
  } catch (e: any) {
    if (seq !== openSeq) return
    node.error = e?.message || String(e)
    node.expanded = false
  } finally {
    if (seq === openSeq) node.loading = false
  }
}

function selectNode(node: TreeNode) {
  if (node.forbidden || busy.value || phase.value === 'done') return
  selectedId.value = node.id
  selectedName.value = node.name
  if (phase.value === 'failed' || phase.value === 'cancelled') {
    phase.value = 'idle'
    progress.value = 0
    activeTaskId.value = ''
  }
  error.value = ''
  notice.value = ''
}

function close() {
  if (!canClose.value) return
  emit('update:open', false)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function refreshCurrent() {
  try {
    if (props.ops) await props.ops.refresh()
    else await disk.refresh()
  } catch {
    /* 刷新失败不影响操作结果提示，T7 仍可通过 done 事件刷新 */
  }
}

async function pollCopy(
  taskId: string,
  targetId: string,
  targetName: string,
  count: number,
) {
  const seq = ++pollSeq
  while (seq === pollSeq) {
    try {
      const p = props.ops
        ? await props.ops.copyProgress(taskId)
        : await disk.copyProgress(taskId)
      if (seq !== pollSeq) return
      progress.value = p.progress
      if (p.failed) {
        phase.value = 'failed'
        error.value = '复制失败：' + (p.message || '服务端返回失败状态')
        return
      }
      if (p.cancelled) {
        phase.value = 'cancelled'
        notice.value = '复制已取消'
        progress.value = 0
        await refreshCurrent()
        emit('cancelled', { taskId })
        emit('done', { mode: 'copy', targetId, targetName, count })
        return
      }
      if (p.done) {
        progress.value = 100
        phase.value = 'done'
        notice.value = `已复制 ${count} 项到「${targetName}」`
        await refreshCurrent()
        emit('done', { mode: 'copy', targetId, targetName, count })
        return
      }
    } catch (e: any) {
      if (seq !== pollSeq) return
      phase.value = 'failed'
      error.value = '查询复制进度失败：' + (e?.message || String(e))
      return
    }
    await sleep(500)
  }
}

async function cancelRunningCopy() {
  const taskId = activeTaskId.value
  if (!taskId || phase.value !== 'copying' || cancelling.value) return
  const seq = pollSeq
  cancelling.value = true
  error.value = ''
  try {
    if (props.ops) await props.ops.cancelCopy(taskId)
    else await disk.cancelCopy(taskId)
    if (seq !== pollSeq) return
    stopPolling()
    phase.value = 'cancelled'
    notice.value = '复制已取消'
    progress.value = 0
    await refreshCurrent()
    emit('cancelled', { taskId })
    emit('done', {
      mode: 'copy',
      targetId: selectedId.value,
      targetName: selectedName.value,
      count: sourceCount.value,
    })
  } catch (e: any) {
    if (seq !== pollSeq) return
    error.value = '取消复制失败：' + (e?.message || String(e))
  } finally {
    cancelling.value = false
  }
}

async function runAction() {
  if (!canSubmit.value) return
  const targetId = selectedId.value
  const targetName = selectedName.value
  const files = sourceFiles.value
  if (!targetId) {
    error.value = '请选择目标目录'
    return
  }
  if (!files.length) {
    error.value = '请选择要移动或复制的文件或目录'
    return
  }
  error.value = ''
  notice.value = ''
  progress.value = 0
  activeTaskId.value = ''

  if (props.mode === 'move') {
    phase.value = 'moving'
    try {
      if (props.ops) await props.ops.move(files, targetId)
      else await disk.move(files, targetId)
      phase.value = 'done'
      notice.value = `已移动 ${files.length} 项到「${targetName}」`
      emit('done', { mode: 'move', targetId, targetName, count: files.length })
    } catch (e: any) {
      phase.value = 'failed'
      error.value = e?.message || String(e)
    }
    return
  }

  phase.value = 'copying'
  try {
    const result = props.ops
      ? await props.ops.copy(files, targetId)
      : await disk.copy(files, targetId)
    if (result.done) {
      progress.value = 100
      phase.value = 'done'
      notice.value = `已复制 ${files.length} 项到「${targetName}」`
      emit('done', {
        mode: 'copy',
        targetId,
        targetName,
        count: files.length,
      })
      return
    }
    activeTaskId.value = result.taskId
    await pollCopy(result.taskId, targetId, targetName, files.length)
  } catch (e: any) {
    phase.value = 'failed'
    error.value = e?.message || String(e)
  }
}

async function init() {
  resetState()
  if (!props.open) return
  if (sourceFiles.value.length === 0) {
    error.value = '请选择要移动或复制的文件或目录'
  }
  const roots = deriveRoots()
  if (!roots.length) {
    if (!error.value) {
      error.value = '没有可用的目标目录，请先进入一个云盘目录'
    }
    return
  }
  tree.value = roots.map((root) => createNode(root.id, root.name, false))
  if (tree.value.every((node) => node.forbidden)) {
    error.value = '目标目录不能是自身或其子目录'
    return
  }
  // 单根时自动展开第一层，减少一次点击；子目录仍按需懒加载。
  if (tree.value.length === 1 && !tree.value[0]!.forbidden) {
    await toggleNode(tree.value[0]!)
  }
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
  resetState()
})
</script>

<style scoped>
.mc-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.mc-dialog {
  width: min(560px, 100%); max-height: min(88vh, 780px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.mc-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.mc-dialog h3 { font-size: 16px; font-weight: 600; }

.mc-source {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.source-title { font-weight: 600; }
.source-names { word-break: break-all; line-height: 1.5; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.state { padding: 8px 4px; color: var(--text-muted); }

.mc-target { display: flex; flex-direction: column; gap: 8px; }
.target-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
}
.field-label { font-size: 13px; font-weight: 600; }
.target-selected {
  font-size: 12px; color: var(--primary-soft-text);
  word-break: break-all; text-align: right;
}
.target-selected.muted { color: var(--text-muted); }

.tree-box {
  max-height: min(38vh, 320px); overflow-y: auto;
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

.mc-progress {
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
.progress-sub { color: var(--text-muted); font-size: 12px; }

.mc-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.mc-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.mc-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 12px; border-top: 1px solid var(--divider);
}
.mc-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
