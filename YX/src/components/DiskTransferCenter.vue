<template>
  <div v-if="center.visible" class="tc-mask" @click.self="close">
    <section class="tc-dialog" role="dialog" aria-modal="true" aria-label="传输中心">
      <header class="tc-head">
        <div class="title-block">
          <h3>传输中心</h3>
          <p class="subtitle">上传队列、同步任务、目录下载与限速/并发设置</p>
        </div>
        <button class="secondary small icon-btn" type="button" title="关闭" aria-label="关闭" @click="close">
          <AppIcon name="close" />
        </button>
      </header>

      <div class="tc-body">
        <!-- 上传队列 -->
        <section class="tc-section">
          <div class="section-head">
            <h4>
              上传队列
              <span class="count">{{ uploads.tasks.length }} 任务 · {{ uploadHistory.length }} 历史</span>
            </h4>
            <div class="toolbar-actions">
              <button v-if="uploads.queuePaused || hasPaused" class="secondary small" type="button" @click="uploads.resumeAll()">全部继续</button>
              <button v-else-if="hasUploadingOrQueued" class="secondary small" type="button" @click="uploads.pauseAll()">全部暂停</button>
              <button v-if="hasActiveUploads" class="secondary small" type="button" @click="uploads.cancelAll()">全部取消</button>
              <button v-if="hasUploadError" class="secondary small" type="button" @click="uploads.retryAll()">重试失败</button>
              <button v-if="hasFinishedUploads" class="secondary small" type="button" @click="uploads.clearFinished()">清除已完成</button>
            </div>
          </div>
          <p v-if="uploads.queuePaused" class="hint">队列已暂停：新排队任务不会自动开始，可点击「全部继续」恢复。</p>
          <div v-if="!uploads.tasks.length && !uploadHistory.length" class="empty">暂无上传任务</div>

          <ul v-if="uploads.tasks.length" class="task-list">
            <li v-for="task in uploads.tasks" :key="task.id" class="task-card">
              <div class="task-head">
                <div class="task-title">
                  <span class="task-name" :title="task.name">{{ task.name }}</span>
                  <span class="status-tag" :class="uploadStatusClass(task)">{{ uploadStatusLabel(task) }}</span>
                </div>
                <div class="task-actions">
                  <template v-if="task.status === 'queued'">
                    <button class="secondary small" type="button" @click="uploads.pause(task.id)">暂停</button>
                    <button class="secondary small" type="button" @click="uploads.cancel(task.id)">取消</button>
                  </template>
                  <template v-else-if="task.status === 'uploading'">
                    <button class="secondary small" type="button" @click="uploads.pause(task.id)">暂停</button>
                    <button class="secondary small" type="button" @click="uploads.cancel(task.id)">取消</button>
                  </template>
                  <template v-else-if="task.status === 'saving'">
                    <button class="secondary small" type="button" disabled title="正在保存到云盘，暂不可暂停">暂停</button>
                    <button class="secondary small" type="button" @click="uploads.cancel(task.id)">取消</button>
                  </template>
                  <template v-else-if="task.status === 'paused'">
                    <button class="small" type="button" @click="uploads.resume(task.id)">继续</button>
                    <button class="secondary small" type="button" @click="uploads.cancel(task.id)">取消</button>
                  </template>
                  <template v-else-if="task.status === 'conflict'">
                    <button class="secondary small" type="button" @click="uploads.cancel(task.id)">取消</button>
                  </template>
                  <template v-else-if="task.status === 'error' || task.status === 'cancelled'">
                    <button class="small" type="button" @click="uploads.retry(task.id)">重试</button>
                    <button class="secondary small" type="button" @click="uploads.remove(task.id)">移除</button>
                  </template>
                  <template v-else>
                    <button class="secondary small" type="button" @click="uploads.remove(task.id)">移除</button>
                  </template>
                </div>
              </div>
              <div class="progress-bar">
                <div
                  class="progress-fill"
                  :class="{
                    done: task.status === 'done' || task.status === 'skipped',
                    error: task.status === 'error',
                    paused: task.status === 'paused' || task.status === 'conflict',
                  }"
                  :style="{ width: uploadPercent(task) + '%' }"
                ></div>
              </div>
              <div class="meta-line">
                <span class="ellipsis">目录：{{ task.dirLabel || '云盘' }}</span>
                <span>大小：{{ fmtSize(task.size) }}</span>
                <span v-if="task.status === 'uploading' || task.status === 'saving' || task.status === 'paused'">{{ task.progress }}%</span>
              </div>
              <div v-if="task.status === 'conflict' && task.conflict" class="conflict-box">
                <p>目标目录已存在同名项目「{{ task.conflict.existingName }}」，请选择处理方式：</p>
                <div class="conflict-actions">
                  <button class="danger small" type="button" title="上传完成后替换同名文件，旧文件进入回收站" @click="uploads.resolveConflict(task.id, 'overwrite')">覆盖</button>
                  <button class="secondary small" type="button" title="跳过本次上传，保留云端已有项目" @click="uploads.resolveConflict(task.id, 'skip')">跳过</button>
                  <button class="small" type="button" title="自动生成不重名名称后上传" @click="uploads.resolveConflict(task.id, 'rename')">自动重命名</button>
                </div>
              </div>
              <p v-else-if="task.status === 'skipped'" class="task-note">已跳过同名文件</p>
              <p v-if="task.status === 'error'" class="task-error">{{ task.error }}</p>
            </li>
          </ul>

          <div v-if="uploadHistory.length" class="history-block">
            <div class="sub-head">
              <span>上传历史（{{ uploadHistory.length }}）</span>
              <button class="link-btn" type="button" @click="uploads.clearHistory()">清除历史</button>
            </div>
            <ul class="history-list">
              <li v-for="record in uploadHistory" :key="record.id" class="history-item">
                <div class="task-head">
                  <div class="task-title">
                    <span class="task-name" :title="record.name">{{ record.name }}</span>
                    <span class="status-tag" :class="historyStatusClass(record)">{{ historyStatusLabel(record) }}</span>
                  </div>
                  <div class="task-actions">
                    <button
                      v-if="(record.status === 'error' || record.status === 'cancelled') && record.source === 'local' && record.localPath"
                      class="secondary small"
                      type="button"
                      @click="uploads.reuploadFromHistory(record.id)"
                    >重试</button>
                    <button class="secondary small" type="button" @click="uploads.dismissHistory(record.id)">移除</button>
                  </div>
                </div>
                <div class="meta-line">
                  <span class="ellipsis">{{ record.dirLabel || '云盘' }}</span>
                  <span>{{ fmtSize(record.size) }}</span>
                  <span>{{ fmtTime(record.finishedAt) }}</span>
                </div>
                <p v-if="record.status === 'skipped'" class="task-note">已跳过同名文件</p>
                <p v-if="record.error" class="task-error">{{ record.error }}</p>
              </li>
            </ul>
          </div>
        </section>

        <!-- 同步任务 -->
        <section class="tc-section">
          <div class="section-head">
            <h4>
              同步任务
              <span class="count">{{ sync.tasks.length }} 个同步目录</span>
            </h4>
            <div class="toolbar-actions">
              <button class="secondary small" type="button" :disabled="sync.loading" @click="refreshSync">刷新</button>
              <button class="small" type="button" @click="openSyncManager">打开同步管理</button>
            </div>
          </div>
          <p v-if="sync.error" class="task-error" role="alert">{{ sync.error }}</p>
          <div v-if="!sync.tasks.length" class="empty">
            {{ sync.loading ? '加载中…' : '暂无同步任务，可在云盘目录点击「同步到本地」创建' }}
          </div>
          <ul v-else class="task-list">
            <li v-for="task in sync.tasks" :key="task.id" class="task-card">
              <div class="task-head">
                <div class="task-title">
                  <span class="task-name" :title="task.dirName">{{ task.dirName }}</span>
                  <span class="status-tag" :class="syncStatusClass(task)">{{ syncStatusLabel(task) }}</span>
                </div>
                <div class="task-actions">
                  <button
                    v-if="!isSyncPaused(task) && task.status !== 'abandoned'"
                    class="secondary small"
                    type="button"
                    :disabled="sync.runningTaskId === task.id"
                    @click="sync.syncTask(task.id)"
                  >立即同步</button>
                  <button
                    v-if="task.status !== 'abandoned'"
                    class="secondary small"
                    type="button"
                    @click="toggleSyncPause(task)"
                  >{{ isSyncPaused(task) ? '继续' : '暂停' }}</button>
                  <button
                    v-if="task.status === 'error' && !isSyncPaused(task)"
                    class="secondary small"
                    type="button"
                    :disabled="sync.runningTaskId === task.id"
                    @click="sync.retryTask(task.id)"
                  >重试</button>
                  <button class="secondary small" type="button" @click="openSyncFolder(task)">打开本地</button>
                  <template v-if="pendingRemoveId === task.id">
                    <button
                      class="danger small"
                      type="button"
                      :disabled="removingId === task.id"
                      @click="confirmRemoveSync(task.id)"
                    >{{ removingId === task.id ? '移除中…' : '确认移除' }}</button>
                    <button class="secondary small" type="button" @click="pendingRemoveId = ''">返回</button>
                  </template>
                  <button v-else class="secondary small danger-text" type="button" @click="pendingRemoveId = task.id">移除</button>
                </div>
              </div>
              <div class="meta-line">
                <span class="ellipsis">云端：{{ task.serverLabel || task.dirId }}</span>
                <span class="ellipsis" :title="task.localPath">本地：{{ task.localPath }}</span>
                <span>最后同步：{{ fmtTime(task.lastSyncAt) }}</span>
              </div>
              <template v-if="showSyncProgress(task)">
                <div class="progress-bar">
                  <div class="progress-fill" :style="{ width: syncPercent(task.id) + '%' }"></div>
                </div>
                <div class="meta-line">
                  <span>{{ syncProgressSummary(task.id) }}</span>
                  <span v-if="sync.progressFor(task.id)?.current" class="ellipsis">{{ sync.progressFor(task.id)?.current }}</span>
                </div>
                <p v-if="sync.progressFor(task.id)?.summary" class="task-note">{{ sync.progressFor(task.id)?.summary }}</p>
              </template>
              <p v-if="task.status === 'abandoned'" class="task-note">
                远端目录已删除或无权访问，任务已失效，本地文件保留。请移除后重新添加。
              </p>
              <p v-else-if="task.lastError" class="task-error">{{ task.lastError }}</p>
            </li>
          </ul>
        </section>

        <!-- 目录下载 -->
        <section class="tc-section">
          <div class="section-head">
            <h4>目录下载</h4>
          </div>
          <div v-if="!disk.dirDownload" class="empty">当前没有目录下载任务</div>
          <div v-else class="task-card">
            <div class="task-head">
              <div class="task-title">
                <span class="task-name" :title="disk.dirDownload.name">{{ disk.dirDownload.name }}</span>
                <span class="status-tag" :class="downloadStatusClass">{{ downloadStatusLabel }}</span>
              </div>
              <div class="task-actions">
                <button v-if="downloadActive" class="secondary small" type="button" @click="disk.cancelDirDownload()">取消</button>
                <button v-if="disk.dirDownload.phase === 'done'" class="small" type="button" @click="disk.openDownloadFolder()">打开文件夹</button>
                <button v-if="!downloadActive" class="secondary small" type="button" @click="disk.dismissDirDownload()">关闭</button>
              </div>
            </div>
            <div class="progress-bar">
              <div class="progress-fill" :class="{ done: disk.dirDownload.phase === 'done' }" :style="{ width: dirPercent + '%' }"></div>
            </div>
            <div class="meta-line">
              <span v-if="disk.dirDownload.phase === 'scanning'">正在统计文件…</span>
              <span v-else>{{ disk.dirDownload.done }} / {{ disk.dirDownload.total }} 个文件</span>
              <span v-if="disk.dirDownload.current" class="ellipsis">{{ disk.dirDownload.current }}</span>
              <span v-if="disk.dirDownload.failed">{{ disk.dirDownload.failed }} 个失败</span>
            </div>
            <p v-if="disk.dirDownload.error" class="task-error">{{ disk.dirDownload.error }}</p>
            <p v-if="disk.dirDownload.folder && disk.dirDownload.phase === 'done'" class="task-note">
              保存到：{{ disk.dirDownload.folder }}
            </p>
            <ul v-if="disk.dirDownload.failures.length" class="failure-list">
              <li v-for="(failure, index) in disk.dirDownload.failures.slice(0, 5)" :key="index">
                <span class="fail-name" :title="failure.name">{{ failure.name }}</span>
                <span class="fail-error">{{ failure.error }}</span>
              </li>
            </ul>
          </div>
        </section>

        <!-- 设置 -->
        <section class="tc-section">
          <div class="section-head">
            <h4>传输设置</h4>
          </div>
          <div class="settings-grid">
            <label class="setting-field">
              <span class="setting-label">上传并发（1–4）</span>
              <select :value="uploads.concurrency" @change="onConcurrencyChange">
                <option v-for="n in concurrencyOptions" :key="n" :value="n">{{ n }}</option>
              </select>
              <small class="field-hint">同时进行的上传任务数，超出部分排队等待。</small>
            </label>
            <label class="setting-field">
              <span class="setting-label">上传限速（KB/s）</span>
              <input
                v-model="uploadRateInput"
                class="text-input"
                type="number"
                min="0"
                step="64"
                placeholder="0 或留空表示不限"
                @keydown.enter.prevent="saveRates"
              />
              <small class="field-hint">
                0 或留空表示不限；1 KB/s = 1024 字节/秒。对 File 分片 commit 与本地路径直传流式生效。
              </small>
            </label>
            <label class="setting-field">
              <span class="setting-label">下载限速（KB/s）</span>
              <input
                v-model="downloadRateInput"
                class="text-input"
                type="number"
                min="0"
                step="64"
                placeholder="0 或留空表示不限"
                @keydown.enter.prevent="saveRates"
              />
              <small class="field-hint">
                0 或留空表示不限；对目录/单文件下载生效，同步任务下载也读取同一设置。
              </small>
            </label>
            <label class="setting-field">
              <span class="setting-label">重名处理</span>
              <select :value="uploads.duplicatePolicy" @change="onDuplicatePolicyChange">
                <option value="ask">询问</option>
                <option value="overwrite">覆盖</option>
                <option value="skip">跳过</option>
                <option value="rename">自动重命名</option>
              </select>
              <small class="field-hint">上传前检测云端同名项目；询问策略会在上传队列中显示冲突选择面板。</small>
            </label>
          </div>
          <div class="settings-actions">
            <span class="hint">当前生效：{{ currentRateSummary }}</span>
            <button class="small" type="button" @click="saveRates">保存限速设置</button>
          </div>
        </section>
      </div>

      <footer class="tc-foot">
        <span class="hint">关闭窗口后，上传、下载与同步任务仍在后台继续。</span>
        <button class="secondary small" type="button" @click="close">关闭</button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { useTransferCenterStore } from '../stores/transferCenter'
import {
  useUploadStore,
  type UploadHistoryRecord,
  type UploadTask,
} from '../stores/uploads'
import { isTaskPaused, useDiskSyncStore } from '../stores/diskSync'
import { useDiskStore } from '../stores/disk'
import type { SyncTask } from '../services/disk-sync'
import type { UploadDuplicatePolicy } from '../services/disk-upload'
import type { DirDownloadState } from '../stores/disk'
import {
  getDownloadRateKbps,
  getUploadRateKbps,
  onTransferSettingsChange,
  setDownloadRateKbps,
  setUploadRateKbps,
  type TransferSettingKind,
} from '../services/transferSettings'

const center = useTransferCenterStore()
const uploads = useUploadStore()
const sync = useDiskSyncStore()
const disk = useDiskStore()
const concurrencyOptions = [1, 2, 3, 4]

const uploadHistory = computed(() => uploads.visibleHistory())
const hasActiveUploads = computed(() =>
  uploads.tasks.some(
    (t) =>
      t.status === 'queued' ||
      t.status === 'uploading' ||
      t.status === 'saving' ||
      t.status === 'paused' ||
      t.status === 'conflict',
  ),
)
const hasUploadingOrQueued = computed(() =>
  uploads.tasks.some(
    (t) => t.status === 'queued' || t.status === 'uploading' || t.status === 'saving',
  ),
)
const hasPaused = computed(() => uploads.tasks.some((t) => t.status === 'paused'))
const hasUploadError = computed(() => uploads.tasks.some((t) => t.status === 'error'))
const hasFinishedUploads = computed(() =>
  uploads.tasks.some((t) => t.status === 'done' || t.status === 'skipped'),
)

const appliedUploadKbps = ref(getUploadRateKbps())
const appliedDownloadKbps = ref(getDownloadRateKbps())
const uploadRateInput = ref(formatRateInput(appliedUploadKbps.value))
const downloadRateInput = ref(formatRateInput(appliedDownloadKbps.value))

const currentRateSummary = computed(
  () =>
    `上传并发 ${uploads.concurrency} · 上传限速 ${
      appliedUploadKbps.value > 0 ? `${appliedUploadKbps.value} KB/s` : '不限'
    } · 下载限速 ${
      appliedDownloadKbps.value > 0 ? `${appliedDownloadKbps.value} KB/s` : '不限'
    }`,
)

const pendingRemoveId = ref('')
const removingId = ref('')

const downloadActive = computed(() => {
  const phase = disk.dirDownload?.phase
  return phase === 'scanning' || phase === 'downloading'
})
const downloadStatusLabel = computed(() => {
  const state: DirDownloadState | null = disk.dirDownload
  if (!state) return ''
  switch (state.phase) {
    case 'scanning':
      return '统计中'
    case 'downloading':
      return '下载中'
    case 'done':
      return '已完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    default:
      return ''
  }
})
const downloadStatusClass = computed(() => {
  const state = disk.dirDownload
  if (!state) return 'idle'
  if (state.phase === 'scanning' || state.phase === 'downloading') return 'running'
  if (state.phase === 'done') return 'idle'
  if (state.phase === 'failed') return 'error'
  return ''
})
const dirPercent = computed(() => {
  const state = disk.dirDownload
  if (!state) return 0
  if (state.phase === 'done') return 100
  if (!state.total) return 0
  return Math.max(0, Math.min(100, Math.round((state.done / state.total) * 100)))
})

function formatRateInput(value: number): string {
  return Number.isFinite(value) && value > 0 ? String(value) : ''
}

function fmtTime(ts?: number | null): string {
  if (!ts) return '从未同步'
  const ms = ts < 1e12 ? ts * 1000 : ts
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function fmtSize(n?: number | null): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function uploadStatusLabel(task: UploadTask): string {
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

function uploadStatusClass(task: UploadTask): string {
  switch (task.status) {
    case 'uploading':
    case 'saving':
      return 'running'
    case 'paused':
    case 'conflict':
      return 'paused'
    case 'done':
    case 'skipped':
      return 'idle'
    case 'error':
      return 'error'
    default:
      return ''
  }
}

function uploadPercent(task: UploadTask): number {
  if (task.status === 'error' || task.status === 'cancelled' || task.status === 'skipped') {
    return 100
  }
  if (task.status === 'done') return 100
  return Math.max(0, Math.min(100, task.progress))
}

function historyStatusLabel(record: UploadHistoryRecord): string {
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

function historyStatusClass(record: UploadHistoryRecord): string {
  if (record.status === 'error') return 'error'
  if (record.status === 'done' || record.status === 'skipped') return 'idle'
  return ''
}

function refreshSync(): void {
  void sync.loadTasks()
}

function openSyncManager(): void {
  center.closeCenter()
  sync.openManager()
}

function openSyncFolder(task: SyncTask): void {
  void sync.openFolder(task.id)
}

async function toggleSyncPause(task: SyncTask): Promise<void> {
  if (isTaskPaused(task)) await sync.resumeTask(task.id)
  else await sync.pauseTask(task.id)
}

async function confirmRemoveSync(id: string): Promise<void> {
  if (removingId.value) return
  removingId.value = id
  try {
    await sync.removeTask(id, false)
    if (pendingRemoveId.value === id) pendingRemoveId.value = ''
  } finally {
    removingId.value = ''
  }
}

function isSyncRunning(task: SyncTask): boolean {
  return sync.runningTaskId === task.id
}

function isSyncPaused(task: SyncTask): boolean {
  return isTaskPaused(task)
}

function syncStatusLabel(task: SyncTask): string {
  if (isSyncRunning(task)) return '同步中'
  if (isSyncPaused(task)) return '已暂停'
  if (task.status === 'abandoned') return '已失效'
  if (task.status === 'error') return '有失败'
  if (task.status === 'syncing') return '同步中'
  return '已就绪'
}

function syncStatusClass(task: SyncTask): string {
  if (isSyncRunning(task)) return 'running'
  if (isSyncPaused(task)) return 'paused'
  if (task.status === 'abandoned' || task.status === 'error') return 'error'
  if (task.status === 'syncing') return 'running'
  return 'idle'
}

function showSyncProgress(task: SyncTask): boolean {
  if (isSyncRunning(task)) return true
  const progress = sync.progressFor(task.id)
  if (!progress) return false
  return !!progress.summary || progress.failures.length > 0
}

function syncPercent(taskId: string): number {
  const progress = sync.progressFor(taskId)
  if (!progress) return 0
  if (progress.phase === 'done' && !progress.error) return 100
  if (!progress.total) return 0
  return Math.max(0, Math.min(100, Math.round((progress.done / progress.total) * 100)))
}

function syncProgressSummary(taskId: string): string {
  const progress = sync.progressFor(taskId)
  if (!progress) return ''
  if (progress.phase === 'scanning') {
    return `正在扫描云端目录… 已发现 ${progress.total} 项`
  }
  if (progress.phase === 'planning') return '正在比较云端与本地…'
  if (progress.phase === 'applying') return '正在整理本地目录…'
  if (progress.phase === 'downloading') {
    if (progress.current) {
      const total = typeof progress.totalBytes === 'number' && progress.totalBytes > 0
        ? ` / ${fmtSize(progress.totalBytes)}`
        : ''
      return `正在下载 ${progress.done} / ${progress.total} 个文件 · ${fmtSize(progress.received)}${total}`
    }
    return `正在下载 ${progress.done} / ${progress.total} 个文件`
  }
  if (progress.phase === 'error') return progress.error || '同步失败'
  return progress.summary || '已完成'
}

function onConcurrencyChange(event: Event): void {
  uploads.setConcurrency(Number((event.target as HTMLSelectElement).value))
}

function onDuplicatePolicyChange(event: Event): void {
  uploads.setDuplicatePolicy((event.target as HTMLSelectElement).value as UploadDuplicatePolicy)
}

function refreshAppliedSettings(): void {
  appliedUploadKbps.value = getUploadRateKbps()
  appliedDownloadKbps.value = getDownloadRateKbps()
}

function refreshFromStorage(kind?: TransferSettingKind): void {
  if (kind === 'concurrency') return
  const beforeUpload = appliedUploadKbps.value
  const beforeDownload = appliedDownloadKbps.value
  refreshAppliedSettings()
  if (kind !== 'download' && appliedUploadKbps.value !== beforeUpload) {
    uploadRateInput.value = formatRateInput(appliedUploadKbps.value)
  }
  if (kind !== 'upload' && appliedDownloadKbps.value !== beforeDownload) {
    downloadRateInput.value = formatRateInput(appliedDownloadKbps.value)
  }
}

function saveRates(): void {
  const upload = setUploadRateKbps(uploadRateInput.value)
  const download = setDownloadRateKbps(downloadRateInput.value)
  uploadRateInput.value = formatRateInput(upload)
  downloadRateInput.value = formatRateInput(download)
  refreshAppliedSettings()
}

function refreshOnOpen(): void {
  pendingRemoveId.value = ''
  refreshAppliedSettings()
  uploadRateInput.value = formatRateInput(appliedUploadKbps.value)
  downloadRateInput.value = formatRateInput(appliedDownloadKbps.value)
  void sync.loadTasks()
}

function close(): void {
  center.closeCenter()
}

function onKeydown(event: KeyboardEvent): void {
  if (!center.visible || event.key !== 'Escape') return
  event.preventDefault()
  close()
}

const disposeSettingsListener = onTransferSettingsChange((kind) => refreshFromStorage(kind))

watch(
  () => center.visible,
  (visible) => {
    if (visible) refreshOnOpen()
  },
  { immediate: true },
)

watch(
  () => sync.tasks.map((task) => task.id).join(','),
  () => {
    if (pendingRemoveId.value && !sync.tasks.some((task) => task.id === pendingRemoveId.value)) {
      pendingRemoveId.value = ''
    }
  },
)

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  disposeSettingsListener()
  window.removeEventListener('keydown', onKeydown)
})
</script>

<style scoped>
.tc-mask {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.tc-dialog {
  width: min(860px, 100%);
  max-height: min(88vh, 820px);
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border-radius: 12px;
  box-shadow: var(--shadow-2);
  overflow: hidden;
  font-size: 13px;
}
.tc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 22px 14px;
  border-bottom: 1px solid var(--divider);
}
.title-block { display: flex; flex-direction: column; gap: 4px; }
.tc-head h3 { font-size: 16px; font-weight: 600; color: var(--text); }
.subtitle { color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.tc-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 22px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.tc-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--bg-subtle, var(--surface-2));
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.section-head h4 {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}
.count { color: var(--text-muted); font-size: 11px; font-weight: 400; }
.toolbar-actions, .task-actions, .conflict-actions, .settings-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.settings-actions { justify-content: space-between; }
.tc-dialog button.small { padding: 4px 11px; font-size: 12px; }
.tc-dialog button.icon-btn { padding: 4px 8px; }
.tc-dialog button.danger { background: var(--danger); color: #fff; }
.tc-dialog button.danger:hover { filter: brightness(0.94); }
.tc-dialog button.danger-text { color: var(--danger); }
.tc-dialog button:disabled { opacity: 0.5; cursor: not-allowed; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.empty {
  padding: 20px 14px;
  text-align: center;
  color: var(--text-muted);
  border: 1px dashed var(--border);
  border-radius: 8px;
  background: var(--surface);
  font-size: 12px;
}
.task-list, .history-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.task-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--surface);
}
.task-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.task-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.task-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}
.status-tag {
  flex: none;
  padding: 1px 7px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1.6;
  background: var(--chip-bg);
  color: var(--chip-text);
}
.status-tag.running { background: var(--primary-soft); color: var(--primary-soft-text); }
.status-tag.paused { background: var(--warning-soft); color: var(--warning-text); }
.status-tag.error { background: var(--danger-soft); color: var(--danger); }
.status-tag.idle { background: var(--success-soft); color: var(--success); }
.progress-bar {
  height: 6px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--surface-2);
}
.progress-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--primary);
  transition: width 0.2s ease;
}
.progress-fill.done { background: var(--success); }
.progress-fill.error { background: var(--danger); }
.progress-fill.paused { background: var(--warning-text, var(--primary)); }
.meta-line {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.5;
}
.ellipsis {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conflict-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-subtle, var(--surface-2));
  color: var(--text);
  font-size: 12px;
  line-height: 1.5;
}
.task-note { color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.task-error { color: var(--danger); font-size: 12px; line-height: 1.5; word-break: break-word; }
.history-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--divider);
}
.sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--text-muted);
  font-size: 12px;
}
.history-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border: 1px dashed var(--divider);
  border-radius: 8px;
  background: var(--surface);
}
.link-btn {
  border: none;
  background: transparent;
  color: var(--primary);
  cursor: pointer;
  font-size: 11px;
  padding: 0;
}
.failure-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
}
.failure-list li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.fail-name {
  flex: 0 1 45%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
}
.fail-error { flex: 1 1 55%; min-width: 0; color: var(--danger); word-break: break-word; }
.settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 620px) {
  .settings-grid { grid-template-columns: minmax(0, 1fr); }
}
.setting-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--surface);
}
.setting-label { font-size: 12px; color: var(--text); font-weight: 500; }
.field-hint { color: var(--text-muted); font-size: 11px; line-height: 1.5; }
.tc-dialog select,
.tc-dialog .text-input {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  font-family: inherit;
  font-size: 12px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
}
.tc-dialog select:focus,
.tc-dialog .text-input:focus { border-color: var(--primary); }
.tc-dialog .text-input::placeholder { color: var(--text-muted); opacity: 0.75; }
.tc-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 22px;
  border-top: 1px solid var(--divider);
}
</style>
