<template>
  <Teleport to="body">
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
        <ul class="task-list">
          <li v-for="task in uploads.tasks" :key="task.id" class="task">
            <div class="task-line">
              <span class="task-name" :title="task.name">{{ task.name }}</span>
              <span
                v-if="duplicateName(task)"
                class="dup-tag"
                title="存在同名任务；服务端重名冲突策略待联调，当前按默认上传流程处理"
              >同名</span>
              <span class="task-state" :class="task.status">{{ stateText(task) }}</span>
            </div>
            <div class="bar">
              <div
                class="bar-fill"
                :class="{
                  done: task.status === 'done',
                  err: task.status === 'error',
                  cancelled: task.status === 'cancelled',
                }"
                :style="{
                  width:
                    Math.max(
                      task.status === 'error' || task.status === 'cancelled' ? 100 : 0,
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
                <button v-if="isActive(task)" class="task-btn" @click="uploads.cancel(task.id)">取消</button>
                <template v-if="task.status === 'error' || task.status === 'cancelled'">
                  <button class="task-btn primary" @click="uploads.retry(task.id)">重试</button>
                  <button class="task-btn" @click="uploads.remove(task.id)">移除</button>
                </template>
                <button v-if="task.status === 'done'" class="task-btn" @click="uploads.remove(task.id)">移除</button>
              </span>
            </div>
            <p v-if="task.status === 'error'" class="task-error" :title="task.error">{{ task.error }}</p>
          </li>
        </ul>
        <footer class="panel-foot">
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
import { useUploadStore, type UploadTask } from '../stores/uploads'

const uploads = useUploadStore()

function isActive(task: UploadTask): boolean {
  return task.status === 'queued' || task.status === 'uploading' || task.status === 'saving'
}

const activeCount = computed(() => uploads.tasks.filter(isActive).length)
const hasError = computed(() => uploads.tasks.some((t) => t.status === 'error'))
const hasDone = computed(() => uploads.tasks.some((t) => t.status === 'done'))
const hasCancelled = computed(() => uploads.tasks.some((t) => t.status === 'cancelled'))
const overall = computed(() => {
  const items = uploads.tasks.filter((t) => t.status !== 'cancelled')
  if (!items.length) return 0
  const total = items.reduce((n, t) => n + (t.size || 0), 0)
  if (total > 0) {
    const done = items.reduce((n, t) => {
      const size = t.size || 0
      if (t.status === 'done') return n + size
      if (t.status === 'error') return n
      return n + (size * Math.max(0, Math.min(100, t.progress))) / 100
    }, 0)
    return Math.round((done / total) * 100)
  }
  const sum = items.reduce(
    (n, t) => n + (t.status === 'done' ? 100 : t.status === 'error' ? 0 : t.progress),
    0,
  )
  return Math.round(sum / items.length)
})
const summary = computed(() => {
  if (hasError.value && activeCount.value) return `${activeCount.value} 个进行中 · 有失败`
  if (hasError.value) return '有失败任务'
  if (activeCount.value) return `${activeCount.value} 个进行中`
  if (hasCancelled.value) return '已取消'
  return '已完成'
})

function stateText(task: UploadTask): string {
  switch (task.status) {
    case 'queued':
      return '等待'
    case 'uploading':
      return `${task.progress}%`
    case 'saving':
      return '保存中…'
    case 'done':
      return '已完成'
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

function progressText(task: UploadTask): string {
  if (!task.size) return ''
  if (task.status === 'uploading' || task.status === 'saving') {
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
</script>

<style scoped>
.upload-panel {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 60;
  width: 340px;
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
.task-state.error { color: var(--danger); }
.task-state.cancelled { color: var(--text-muted); }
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
.bar-fill.err { background: var(--danger); }
.bar-fill.cancelled { background: var(--text-muted); }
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
.task-btn:hover { background: var(--hover); color: var(--text); }
.task-btn.primary { color: var(--primary); }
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
.panel-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  justify-content: flex-end;
  padding: 6px 10px 8px;
  border-top: 1px solid var(--border);
}
.mini-text {
  border: none;
  background: transparent;
  color: var(--primary);
  cursor: pointer;
  font-size: 11px;
  padding: 0;
}
</style>
