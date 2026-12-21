<template>
  <Teleport to="body">
    <button
      v-if="showLauncher"
      class="transfer-launcher"
      type="button"
      title="打开传输中心：上传队列、同步任务、目录下载与限速设置"
      @click="openCenter"
    >
      <span>传输中心</span>
      <span v-if="activeCount" class="launcher-badge">{{ activeCount }}</span>
    </button>

    <section v-if="uploads.visible" :class="['upload-panel', { collapsed: uploads.collapsed }]" role="region" aria-label="上传进度">
      <header class="panel-head" @click="uploads.collapsed = !uploads.collapsed">
        <span class="head-title">
          上传 · {{ summary }}
        </span>
        <span class="head-actions" @click.stop>
          <button class="mini" :title="uploads.collapsed ? '展开' : '收起'" @click="uploads.collapsed = !uploads.collapsed">
            {{ uploads.collapsed ? '▴' : '▾' }}
          </button>
          <button class="mini" title="关闭" @click="uploads.close()" aria-label="关闭"><AppIcon name="close" /></button>
        </span>
      </header>

      <div v-if="uploads.collapsed" class="collapsed-body">
        <div class="bar"><div class="bar-fill" :class="{ err: hasError }" :style="{ width: overall + '%' }"></div></div>
      </div>

      <template v-else>
        <ul v-if="uploads.tasks.length" class="task-list">
          <li v-for="task in uploads.tasks" :key="task.id" class="task">
            <div class="task-line">
              <span class="task-name" :title="task.name">{{ task.name }}</span>
              <span
                v-if="duplicateName(task) && task.status !== 'done' && task.status !== 'skipped'"
                class="dup-tag"
                title="队列中存在同名任务；上传前会按重名处理策略检查云端同名项目"
              >同名</span>
              <span class="task-state" :class="task.status">{{ stateText(task) }}</span>
            </div>
            <div class="bar">
              <div
                class="bar-fill"
                :class="{
                  done: task.status === 'done',
                  skipped: task.status === 'skipped',
                  err: task.status === 'error',
                  cancelled: task.status === 'cancelled',
                  paused: task.status === 'paused',
                  conflict: task.status === 'conflict',
                }"
                :style="{
                  width:
                    Math.max(
                      task.status === 'error' || task.status === 'cancelled' || task.status === 'skipped'
                        ? 100
                        : 0,
                      task.progress,
                    ) + '%',
                }"
              ></div>
            </div>
            <div class="task-sub">
              <span class="task-meta">
                <span class="task-dir" :title="task.dirLabel">{{ task.dirLabel || '云盘' }}</span>
                <span v-if="progressText(task)" class="task-size">{{ progressText(task) }}</span>
              </span>
              <span class="task-actions">
                <template v-if="task.status === 'queued'">
                  <button class="task-btn" @click="uploads.pause(task.id)">暂停</button>
                  <button class="task-btn" @click="uploads.cancel(task.id)">取消</button>
                </template>
                <template v-else-if="task.status === 'uploading'">
                  <button class="task-btn" @click="uploads.pause(task.id)">暂停</button>
                  <button class="task-btn" @click="uploads.cancel(task.id)">取消</button>
                </template>
                <template v-else-if="task.status === 'saving'">
                  <button
                    class="task-btn"
                    disabled
                    title="正在保存到云盘，暂不可暂停"
                  >暂停</button>
                  <button class="task-btn" @click="uploads.cancel(task.id)">取消</button>
                </template>
                <template v-else-if="task.status === 'paused'">
                  <button class="task-btn primary" @click="uploads.resume(task.id)">继续</button>
                  <button class="task-btn" @click="uploads.cancel(task.id)">取消</button>
                </template>
                <template v-else-if="task.status === 'conflict'">
                  <button class="task-btn" @click="uploads.cancel(task.id)">取消</button>
                </template>
                <template v-else-if="task.status === 'error' || task.status === 'cancelled'">
                  <button class="task-btn primary" @click="uploads.retry(task.id)">重试</button>
                  <button class="task-btn" @click="uploads.remove(task.id)">移除</button>
                </template>
                <template v-else-if="task.status === 'skipped'">
                  <button class="task-btn" @click="uploads.remove(task.id)">移除</button>
                </template>
                <button v-if="task.status === 'done'" class="task-btn" @click="uploads.remove(task.id)">移除</button>
              </span>
            </div>
            <div v-if="task.status === 'conflict' && task.conflict" class="conflict-box">
              <p class="conflict-text">
                目标目录已存在同名项目「{{ task.conflict.existingName }}」，请选择处理方式：
              </p>
              <div class="conflict-actions">
                <button
                  class="task-btn danger"
                  title="上传完成后替换同名文件，旧文件进入回收站"
                  @click="uploads.resolveConflict(task.id, 'overwrite')"
                >覆盖</button>
                <button
                  class="task-btn"
                  title="跳过本次上传，保留云端已有项目"
                  @click="uploads.resolveConflict(task.id, 'skip')"
                >跳过</button>
                <button
                  class="task-btn primary"
                  title="自动生成不重名名称后上传"
                  @click="uploads.resolveConflict(task.id, 'rename')"
                >自动重命名</button>
              </div>
            </div>
            <p v-else-if="task.status === 'skipped'" class="task-note">
              已跳过同名文件
            </p>
            <p v-if="task.status === 'error'" class="task-error" :title="task.error">{{ task.error }}</p>
          </li>
        </ul>
        <div v-else-if="visibleHistory.length" class="empty-tasks">本次会话没有上传任务</div>

        <div v-if="visibleHistory.length" class="history-block">
          <div class="history-head">
            <span>历史记录（{{ visibleHistory.length }}）</span>
            <button class="mini-text" @click="uploads.clearHistory()">清除历史</button>
          </div>
          <ul class="history-list">
            <li v-for="record in visibleHistory" :key="record.id" class="history-item">
              <div class="task-line">
                <span class="task-name" :title="record.name">{{ record.name }}</span>
                <span class="task-state" :class="record.status">{{ historyStateText(record) }}</span>
              </div>
              <div class="task-sub">
                <span class="task-meta">
                  <span class="task-dir" :title="record.dirLabel">{{ record.dirLabel || '云盘' }}</span>
                  <span class="task-size">{{ fmtSize(record.size) }}</span>
                  <span class="task-size">{{ fmtTime(record.finishedAt) }}</span>
                </span>
                <span class="task-actions">
                  <template v-if="record.status === 'error' || record.status === 'cancelled'">
                    <button
                      v-if="record.source === 'local' && record.localPath"
                      class="task-btn primary"
                      @click="uploads.reuploadFromHistory(record.id)"
                    >重试</button>
                    <span
                      v-else-if="record.source === 'file'"
                      class="history-hint"
                      title="浏览器文件句柄已失效，需重新选择文件上传"
                    >需重新选择文件</span>
                  </template>
                  <button class="task-btn" @click="uploads.dismissHistory(record.id)">移除</button>
                </span>
              </div>
              <p v-if="record.status === 'skipped'" class="task-note">已跳过同名文件</p>
              <p v-if="record.error" class="task-error" :title="record.error">{{ record.error }}</p>
            </li>
          </ul>
        </div>

        <footer class="panel-foot">
          <label class="concurrency">
            <span>并发</span>
            <select :value="uploads.concurrency" @change="onConcurrencyChange">
              <option v-for="n in concurrencyOptions" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
          <label class="concurrency">
            <span>重名</span>
            <select :value="uploads.duplicatePolicy" @change="onDuplicatePolicyChange">
              <option value="ask">询问</option>
              <option value="overwrite">覆盖</option>
              <option value="skip">跳过</option>
              <option value="rename">自动重命名</option>
            </select>
          </label>
          <span class="foot-spacer"></span>
          <button v-if="uploads.queuePaused || hasPaused" class="mini-text" @click="uploads.resumeAll()">全部继续</button>
          <button v-else-if="hasRunningOrQueued" class="mini-text" @click="uploads.pauseAll()">全部暂停</button>
          <button v-if="activeCount" class="mini-text" @click="uploads.cancelAll()">全部取消</button>
          <button v-if="hasError" class="mini-text" @click="uploads.retryAll()">重试全部失败</button>
          <button v-if="hasCancelled" class="mini-text" @click="uploads.clearCancelled()">清除已取消</button>
          <button v-if="hasDone" class="mini-text" @click="uploads.clearFinished()">清除已完成</button>
        </footer>
      </template>
    </section>
  </Teleport>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useUploadStore, type UploadHistoryRecord, type UploadTask } from '../stores/uploads'
import type { UploadDuplicatePolicy } from '../services/disk-upload'
import { openTransferCenter } from '../stores/transferCenter'

const uploads = useUploadStore()
const route = useRoute()
const concurrencyOptions = [1, 2, 3, 4]
/** 传输中心入口只在云盘页面显示，避免悬浮在所有视图上。 */
const showLauncher = computed(() => route.path === '/disk')

function openCenter(): void {
  openTransferCenter()
}

function isActive(task: UploadTask): boolean {
  return (
    task.status === 'queued' ||
    task.status === 'uploading' ||
    task.status === 'saving' ||
    task.status === 'paused' ||
    task.status === 'conflict'
  )
}

const activeCount = computed(() => uploads.tasks.filter(isActive).length)
const hasRunningOrQueued = computed(() =>
  uploads.tasks.some(
    (t) => t.status === 'queued' || t.status === 'uploading' || t.status === 'saving',
  ),
)
const hasPaused = computed(() => uploads.tasks.some((t) => t.status === 'paused'))
const hasError = computed(() => uploads.tasks.some((t) => t.status === 'error'))
const hasDone = computed(() =>
  uploads.tasks.some((t) => t.status === 'done' || t.status === 'skipped'),
)
const hasCancelled = computed(() => uploads.tasks.some((t) => t.status === 'cancelled'))
const visibleHistory = computed(() => uploads.visibleHistory())

const overall = computed(() => {
  const items = uploads.tasks.filter((t) => t.status !== 'cancelled')
  if (!items.length) return 0
  const total = items.reduce((n, t) => n + (t.size || 0), 0)
  if (total > 0) {
    const done = items.reduce((n, t) => {
      const size = t.size || 0
      if (t.status === 'done' || t.status === 'skipped') return n + size
      if (t.status === 'error') return n
      return n + (size * Math.max(0, Math.min(100, t.progress))) / 100
    }, 0)
    return Math.round((done / total) * 100)
  }
  const sum = items.reduce(
    (n, t) =>
      n +
      (t.status === 'done' || t.status === 'skipped'
        ? 100
        : t.status === 'error'
          ? 0
          : t.progress),
    0,
  )
  return Math.round(sum / items.length)
})

const summary = computed(() => {
  const conflicts = uploads.tasks.filter((t) => t.status === 'conflict').length
  if (conflicts) return `${conflicts} 项等待处理重名冲突`
  if (uploads.queuePaused) {
    return activeCount.value ? `队列已暂停 · ${activeCount.value} 项待处理` : '队列已暂停'
  }
  if (hasError.value && activeCount.value) return `${activeCount.value} 个进行中 · 有失败`
  if (hasError.value) return '有失败任务'
  if (hasPaused.value) return '已暂停'
  if (activeCount.value) return `${activeCount.value} 个进行中`
  if (hasCancelled.value) return '已取消'
  return '已完成'
})

function stateText(task: UploadTask): string {
  switch (task.status) {
    case 'queued':
      return uploads.queuePaused ? '等待（队列暂停）' : '等待'
    case 'uploading':
      return `${task.progress}%`
    case 'saving':
      return '保存中…'
    case 'paused':
      return '已暂停'
    case 'conflict':
      return '重名冲突'
    case 'done':
      return '已完成'
    case 'skipped':
      return '已跳过'
    case 'error':
      return '失败'
    case 'cancelled':
      return '已取消'
    default:
      return ''
  }
}

function historyStateText(record: UploadHistoryRecord): string {
  switch (record.status) {
    case 'done':
      return '已完成'
    case 'skipped':
      return '已跳过'
    case 'error':
      return '失败'
    case 'cancelled':
      return '已取消'
    default:
      return ''
  }
}

function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtTime(ts: number): string {
  if (!ts) return ''
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function progressText(task: UploadTask): string {
  if (!task.size) return ''
  if (task.status === 'uploading' || task.status === 'saving' || task.status === 'paused') {
    const sent = Math.round((task.size * Math.max(0, Math.min(100, task.progress))) / 100)
    return `${fmtSize(sent)} / ${fmtSize(task.size)}`
  }
  return fmtSize(task.size)
}

function duplicateName(task: UploadTask): boolean {
  if (!task.name) return false
  return uploads.tasks.some(
    (other) =>
      other.id !== task.id &&
      other.dirId === task.dirId &&
      other.name === task.name &&
      other.status !== 'cancelled',
  )
}

function onConcurrencyChange(event: Event): void {
  uploads.setConcurrency(Number((event.target as HTMLSelectElement).value))
}

function onDuplicatePolicyChange(event: Event): void {
  uploads.setDuplicatePolicy((event.target as HTMLSelectElement).value as UploadDuplicatePolicy)
}
</script>

<style scoped>
.transfer-launcher {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 59;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  color: var(--text-muted);
  box-shadow: var(--shadow-1);
  cursor: pointer;
  font-size: 11px;
  line-height: 1.5;
}
.transfer-launcher:hover {
  background: var(--hover);
  color: var(--text);
}
.launcher-badge {
  min-width: 15px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--primary);
  color: #fff;
  font-size: 10px;
  line-height: 15px;
  text-align: center;
}
.upload-panel {
  position: fixed;
  right: 18px;
  bottom: 58px;
  z-index: 60;
  width: 380px;
  max-width: calc(100vw - 36px);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: var(--shadow-2);
  overflow: hidden;
  font-size: 12px;
}
.upload-panel.collapsed { width: 220px; }
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  user-select: none;
}
.head-title { font-weight: 600; color: var(--text); }
.head-actions { display: flex; gap: 2px; }
.mini {
  border: none;
  background: transparent;
  color: var(--text-muted);
  padding: 2px 6px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 13px;
}
.mini:hover { background: var(--hover); color: var(--text); }
.collapsed-body { padding: 8px 10px; }
.task-list {
  list-style: none;
  margin: 0;
  padding: 6px 10px;
  max-height: 280px;
  overflow-y: auto;
}
.empty-tasks { padding: 10px; color: var(--text-muted); text-align: center; }
.task { padding: 7px 0; border-bottom: 1px dashed var(--divider); }
.task:last-child { border-bottom: none; }
.task-line { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.task-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
.dup-tag {
  flex: none;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-subtle, var(--surface-2));
  color: var(--text-muted);
  font-size: 10px;
  line-height: 16px;
}
.task-state { flex: none; color: var(--text-muted); }
.task-state.done { color: var(--success); }
.task-state.skipped { color: var(--text-muted); }
.task-state.error { color: var(--danger); }
.task-state.cancelled { color: var(--text-muted); }
.task-state.paused { color: var(--warning, var(--primary)); }
.task-state.conflict { color: var(--warning-text, var(--primary)); }
.bar {
  height: 4px;
  margin-top: 5px;
  background: var(--surface-2);
  border-radius: 2px;
  overflow: hidden;
}
.bar-fill {
  height: 100%;
  background: var(--primary);
  transition: width 0.2s ease;
}
.bar-fill.done { background: var(--success); }
.bar-fill.skipped { background: var(--text-muted); }
.bar-fill.err { background: var(--danger); }
.bar-fill.cancelled { background: var(--text-muted); }
.bar-fill.paused { background: var(--warning, var(--primary)); }
.bar-fill.conflict { background: var(--warning-text, var(--primary)); }
.task-sub {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
}
.task-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--text-muted);
}
.task-dir { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-size { flex: none; white-space: nowrap; }
.task-actions { display: flex; flex: none; align-items: center; gap: 4px; }
.task-btn {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-muted);
  padding: 1px 8px;
  border-radius: 10px;
  cursor: pointer;
  font-size: 11px;
}
.task-btn:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.task-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.task-btn.primary { color: var(--primary); }
.task-btn.danger { color: var(--danger); }
.task-note {
  margin-top: 4px;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.4;
}
.conflict-box {
  margin-top: 6px;
  padding: 7px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-subtle, var(--surface-2));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.conflict-text {
  color: var(--text);
  font-size: 11px;
  line-height: 1.5;
  word-break: break-word;
}
.conflict-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.task-error {
  margin-top: 4px;
  color: var(--danger);
  font-size: 11px;
  line-height: 1.4;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.history-block {
  border-top: 1px solid var(--border);
  padding: 6px 10px 2px;
}
.history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--text-muted);
  font-size: 11px;
  padding: 2px 0 4px;
}
.history-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 180px;
  overflow-y: auto;
}
.history-item { padding: 6px 0; border-bottom: 1px dashed var(--divider); }
.history-item:last-child { border-bottom: none; }
.history-hint { color: var(--text-muted); font-size: 10px; white-space: nowrap; }
.panel-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  justify-content: flex-end;
  padding: 6px 10px 8px;
  border-top: 1px solid var(--border);
}
.foot-spacer { flex: 1; }
.concurrency {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-muted);
  font-size: 11px;
}
.concurrency select {
  padding: 1px 4px;
  font-family: inherit;
  font-size: 11px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 4px;
  outline: none;
}
.concurrency select:focus { border-color: var(--primary); }
.mini-text {
  border: none;
  background: transparent;
  color: var(--primary);
  cursor: pointer;
  font-size: 11px;
  padding: 0;
}
</style>
