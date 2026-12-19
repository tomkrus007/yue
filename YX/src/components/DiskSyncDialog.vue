<template>
  <div v-if="sync.dialogOpen" class="sync-mask" @click.self="close">
    <section class="sync-dialog" role="dialog" aria-modal="true" aria-label="同步到本地">
      <header>
        <div class="title-block">
          <h3>同步到本地</h3>
          <p class="subtitle">支持双向同步与单向下行：按任务设置同步云端与本地变更</p>
        </div>
        <button
          class="secondary small"
          :disabled="submitting"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <!-- 创建确认态：由云盘目录行「同步到本地」触发 -->
      <template v-if="sync.createTarget">
        <div class="create-panel">
          <div class="info-row">
            <span class="info-label">所选目录</span>
            <span class="info-value">{{ sync.createTarget.serverLabel }} · {{ sync.createTarget.name }}</span>
          </div>

          <div class="info-row">
            <span class="info-label">本地父目录</span>
            <div class="path-row">
              <code class="path" :title="displayBaseDir">{{ displayBaseDir }}</code>
              <button
                class="secondary small"
                :disabled="submitting || pickingDir"
                @click="pickBaseDir"
              >
                {{ pickingDir ? '选择中…' : '更改' }}
              </button>
              <button
                v-if="baseDir"
                class="secondary small"
                :disabled="submitting"
                @click="baseDir = ''"
              >
                恢复默认
              </button>
            </div>
          </div>

          <div class="info-row">
            <span class="info-label">本地目录</span>
            <code class="path" :title="localPreviewPath">{{ localPreviewPath }}</code>
          </div>

          <div class="field">
            <span class="field-label">同步模式</span>
            <div class="policy-list">
              <label :class="{ active: syncMode === 'bidirectional' }">
                <input v-model="syncMode" type="radio" value="bidirectional" />
                <span class="policy-text">
                  双向同步
                  <small>
                    云端 ↔ 本地：本地新增、修改、删除会同步到云端，云端变更也会下载到本地；删除或覆盖旧云端文件时，旧云端文件会进入回收站
                  </small>
                </span>
              </label>
              <label :class="{ active: syncMode === 'download_only' }">
                <input v-model="syncMode" type="radio" value="download_only" />
                <span class="policy-text">
                  单向下载
                  <small>仅云端 → 本地：只下载云端新增、修改和删除，不上传本地改动</small>
                </span>
              </label>
            </div>
          </div>

          <div class="field">
            <span class="field-label">本地文件冲突处理</span>
            <div class="policy-list">
              <label :class="{ active: conflictPolicy === 'backup_and_overwrite' }">
                <input v-model="conflictPolicy" type="radio" value="backup_and_overwrite" />
                <span class="policy-text">
                  云端覆盖本地（先备份本地改动）
                  <small>本地修改过的文件先备份到冲突备份目录，再写入云端版本</small>
                </span>
              </label>
              <label
                v-if="syncMode === 'bidirectional'"
                :class="{ active: conflictPolicy === 'local_overwrite_cloud' }"
              >
                <input v-model="conflictPolicy" type="radio" value="local_overwrite_cloud" />
                <span class="policy-text">
                  本地覆盖云端
                  <small>以本地版本覆盖云端文件；旧云端文件会进入回收站</small>
                </span>
              </label>
              <label :class="{ active: conflictPolicy === 'skip' }">
                <input v-model="conflictPolicy" type="radio" value="skip" />
                <span class="policy-text">
                  跳过冲突文件
                  <small>保留本地文件，不同步该文件的云端版本或本地上传</small>
                </span>
              </label>
            </div>
          </div>

          <div class="field">
            <span class="field-label">过滤与大小限制</span>
            <div class="filter-grid">
              <label class="filter-field">
                <span class="filter-label">跳过超过（MB）</span>
                <input
                  v-model="maxFileSizeMbInput"
                  class="text-input"
                  type="number"
                  min="0"
                  step="1"
                  placeholder="0 或留空表示不限"
                />
                <small class="field-hint">超过该大小的云端文件不下载，已有本地文件保留</small>
              </label>
              <label class="filter-field">
                <span class="filter-label">忽略规则（分号分隔）</span>
                <input
                  v-model="ignorePatternsInput"
                  class="text-input"
                  type="text"
                  :placeholder="DEFAULT_SYNC_IGNORE_PATTERNS"
                />
                <small class="field-hint">
                  支持后缀（.tmp）、Office 锁文件前缀（~$）与通配符（*.bak），逗号也可分隔
                </small>
              </label>
            </div>
          </div>

          <p class="down-only-hint">
            <template v-if="syncMode === 'bidirectional'">
              当前为双向同步：本地新增、修改和删除会上传到云端，云端变更也会下载到本地；删除或覆盖旧云端文件时，旧云端文件会进入回收站。
            </template>
            <template v-else>
              当前为单向下行：只下载云端新增、修改和删除，不会上传本地的修改或新增文件。
            </template>
          </p>
          <p v-if="sync.createError" class="sync-error" role="alert">{{ sync.createError }}</p>
        </div>

        <footer>
          <button class="secondary small" :disabled="submitting" @click="sync.cancelCreate()">取消</button>
          <button class="small" :disabled="submitting" @click="submitCreate">
            {{ submitting ? '正在创建…' : '确认同步' }}
          </button>
        </footer>
      </template>

      <!-- 任务列表态 -->
      <template v-else>
        <div class="list-toolbar">
          <span class="summary">
            共 {{ sync.tasks.length }} 个同步目录
            <template v-if="sync.isSyncing && runningTaskName"> · 正在同步「{{ runningTaskName }}」</template>
          </span>
          <div class="toolbar-actions">
            <button
              class="secondary small"
              :disabled="sync.loading || sync.isSyncing || !sync.tasks.length"
              @click="syncAll"
            >
              全部同步
            </button>
            <button class="secondary small" :disabled="sync.loading" @click="refresh">刷新</button>
          </div>
        </div>

        <p v-if="sync.error" class="sync-error" role="alert">{{ sync.error }}</p>

        <div v-if="sync.loading && !sync.tasks.length" class="state">加载中…</div>
        <div v-else-if="!sync.tasks.length" class="empty-state">
          <p>还没有同步任务。</p>
          <p class="hint">在云盘目录行点击「同步到本地」即可创建；支持双向同步与单向下行同步。</p>
        </div>

        <div v-else class="task-list">
          <article v-for="task in sync.tasks" :key="task.id" class="task-card">
            <div class="task-head">
              <div class="task-title">
                <span class="task-name" :title="task.dirName">{{ task.dirName }}</span>
                <span class="mode-tag" :class="taskMode(task)">{{ taskModeLabel(task) }}</span>
                <span class="status-tag" :class="statusClass(task)">{{ statusLabel(task) }}</span>
              </div>
              <div class="task-actions">
                <button
                  v-if="!isPausedTask(task) && task.status !== 'abandoned'"
                  class="secondary small"
                  :disabled="isRunning(task)"
                  @click="syncNow(task)"
                >
                  立即同步
                </button>
                <button
                  v-if="task.status !== 'abandoned'"
                  class="secondary small"
                  @click="togglePause(task)"
                >
                  {{ isPausedTask(task) ? '继续' : '暂停' }}
                </button>
                <button
                  v-if="task.status === 'error' && !isPausedTask(task)"
                  class="secondary small"
                  :disabled="isRunning(task)"
                  @click="retry(task)"
                >
                  重试
                </button>
                <button class="secondary small" @click="openFolder(task)">打开本地</button>
                <button
                  class="secondary small"
                  @click="toggleSettings(task)"
                >
                  {{ editingSettingsId === task.id ? '收起设置' : '过滤设置' }}
                </button>
                <button class="secondary small danger-text" @click="askCancel(task)">取消同步</button>
              </div>
            </div>

            <div class="task-meta">
              <span class="meta-item">
                <span class="meta-label">云端</span>
                <span class="meta-value" :title="task.serverLabel">{{ task.serverLabel }}</span>
              </span>
              <span class="meta-item">
                <span class="meta-label">本地</span>
                <button
                  class="path-link"
                  :title="task.localPath"
                  @click="openFolder(task)"
                >
                  {{ task.localPath }}
                </button>
              </span>
              <span class="meta-item">
                <span class="meta-label">最后同步</span>
                <span class="meta-value">{{ fmtTime(task.lastSyncAt) }}</span>
              </span>
              <span class="meta-item">
                <span class="meta-label">过滤</span>
                <span class="meta-value filter-summary" :title="taskFilterSummary(task)">
                  {{ taskFilterSummary(task) }}
                </span>
              </span>
            </div>

            <p v-if="task.status === 'abandoned'" class="task-message warn">
              远端目录已删除或无权访问，任务已失效，本地文件保留。请取消同步后重新添加。
            </p>
            <p v-else-if="taskError(task)" class="task-message error">{{ taskError(task) }}</p>

            <div v-if="editingSettingsId === task.id" class="settings-panel">
              <div class="filter-grid">
                <label class="filter-field">
                  <span class="filter-label">同步模式</span>
                  <select v-model="editSyncMode">
                    <option value="download_only">单向下载（仅云端 → 本地）</option>
                    <option value="bidirectional">双向同步（云端 ↔ 本地）</option>
                  </select>
                  <small class="field-hint">
                    双向会同步本地新增/修改/删除到云端；删除或覆盖旧云端文件会进入回收站
                  </small>
                </label>
                <label class="filter-field">
                  <span class="filter-label">冲突策略</span>
                  <select v-model="editConflictPolicy">
                    <option value="backup_and_overwrite">云端覆盖本地（先备份本地改动）</option>
                    <option
                      v-if="editSyncMode === 'bidirectional'"
                      value="local_overwrite_cloud"
                    >
                      本地覆盖云端（旧云端文件进入回收站）
                    </option>
                    <option value="skip">跳过冲突文件</option>
                  </select>
                  <small class="field-hint">修改后下次同步生效</small>
                </label>
              </div>
              <div class="filter-grid">
                <label class="filter-field">
                  <span class="filter-label">跳过超过（MB）</span>
                  <input
                    v-model="editMaxFileSizeInput"
                    class="text-input"
                    type="number"
                    min="0"
                    step="1"
                    placeholder="0 或留空表示不限"
                  />
                  <small class="field-hint">0 或留空表示不限制大小</small>
                </label>
                <label class="filter-field">
                  <span class="filter-label">忽略规则（分号分隔）</span>
                  <input
                    v-model="editIgnorePatterns"
                    class="text-input"
                    type="text"
                    :placeholder="DEFAULT_SYNC_IGNORE_PATTERNS"
                  />
                  <small class="field-hint">修改后下次同步生效；已有本地文件不会被误删</small>
                </label>
              </div>
              <div class="settings-actions">
                <button
                  class="secondary small"
                  :disabled="savingSettings"
                  @click="cancelSettings"
                >
                  取消
                </button>
                <button
                  class="small"
                  :disabled="savingSettings"
                  @click="saveSettings(task)"
                >
                  {{ savingSettings ? '保存中…' : '保存设置' }}
                </button>
              </div>
            </div>

            <div
              v-if="
                isRunning(task) ||
                (sync.progressFor(task.id)?.failures.length ?? 0) > 0 ||
                !!sync.progressFor(task.id)?.summary
              "
              class="progress-box"
            >
              <template v-if="isRunning(task)">
                <div class="progress-line">
                  <span v-if="sync.progressFor(task.id)?.phase === 'scanning'">
                    正在扫描云端目录… 已发现 {{ sync.progressFor(task.id)?.total ?? 0 }} 项
                  </span>
                  <span v-else-if="sync.progressFor(task.id)?.phase === 'planning'">
                    正在比较云端与本地…
                  </span>
                  <span v-else-if="sync.progressFor(task.id)?.phase === 'applying'">
                    正在整理本地目录…
                  </span>
                  <span v-else-if="sync.progressFor(task.id)?.phase === 'downloading'">
                    正在下载 {{ sync.progressFor(task.id)?.done ?? 0 }} /
                    {{ sync.progressFor(task.id)?.total ?? 0 }} 个文件
                  </span>
                  <span v-else-if="sync.progressFor(task.id)?.phase === 'uploading'">
                    正在同步云端变更
                    <template v-if="(sync.progressFor(task.id)?.uploadCount ?? 0) > 0">
                      · 上传 {{ sync.progressFor(task.id)?.uploaded ?? 0 }}/{{
                        sync.progressFor(task.id)?.uploadCount ?? 0
                      }}
                    </template>
                    <template v-if="(sync.progressFor(task.id)?.remoteDeleteCount ?? 0) > 0">
                      · 删除云端 {{ sync.progressFor(task.id)?.remoteDeleted ?? 0 }}/{{
                        sync.progressFor(task.id)?.remoteDeleteCount ?? 0
                      }}
                    </template>
                  </span>
                  <span v-else-if="sync.progressFor(task.id)?.phase === 'reconciling'">
                    正在更新同步记录…
                  </span>
                  <span v-else>正在同步…</span>
                  <span
                    v-if="(sync.progressFor(task.id)?.failed ?? 0) > 0"
                    class="failed-text"
                  >
                    {{ sync.progressFor(task.id)?.failed }} 个失败
                  </span>
                </div>
                <div
                  v-if="sync.progressFor(task.id)?.phase === 'downloading'"
                  class="progress-bar"
                >
                  <div class="progress-fill" :style="{ width: percent(task.id) + '%' }"></div>
                </div>
                <div
                  v-else-if="
                    sync.progressFor(task.id)?.phase === 'uploading' &&
                    ((sync.progressFor(task.id)?.uploadCount ?? 0) > 0 ||
                      (sync.progressFor(task.id)?.remoteDeleteCount ?? 0) > 0)
                  "
                  class="progress-bar"
                >
                  <div
                    class="progress-fill"
                    :style="{ width: remotePercent(task.id) + '%' }"
                  ></div>
                </div>
                <div v-if="sync.progressFor(task.id)?.current" class="current-file">
                  <span class="current-name" :title="sync.progressFor(task.id)?.current">
                    {{ sync.progressFor(task.id)?.current }}
                  </span>
                  <span
                    v-if="
                      typeof sync.progressFor(task.id)?.totalBytes === 'number' &&
                      (sync.progressFor(task.id)?.totalBytes ?? 0) > 0
                    "
                    class="bytes"
                  >
                    {{ fmtSize(sync.progressFor(task.id)?.received ?? 0) }} /
                    {{ fmtSize(sync.progressFor(task.id)?.totalBytes ?? 0) }}
                  </span>
                </div>
                <p v-if="sync.progressFor(task.id)?.summary" class="progress-summary">
                  {{ sync.progressFor(task.id)?.summary }}
                </p>
              </template>
              <template v-else>
                <p
                  v-if="
                    (sync.progressFor(task.id)?.uploadCount ?? 0) > 0 ||
                    (sync.progressFor(task.id)?.remoteDeleteCount ?? 0) > 0
                  "
                  class="progress-summary"
                >
                  <template v-if="(sync.progressFor(task.id)?.uploadCount ?? 0) > 0">
                    上传 {{ sync.progressFor(task.id)?.uploaded ?? 0 }}/{{
                      sync.progressFor(task.id)?.uploadCount ?? 0
                    }} 个文件到云端
                  </template>
                  <template
                    v-if="
                      (sync.progressFor(task.id)?.uploadCount ?? 0) > 0 &&
                      (sync.progressFor(task.id)?.remoteDeleteCount ?? 0) > 0
                    "
                  >
                    ·
                  </template>
                  <template v-if="(sync.progressFor(task.id)?.remoteDeleteCount ?? 0) > 0">
                    删除云端 {{ sync.progressFor(task.id)?.remoteDeleted ?? 0 }}/{{
                      sync.progressFor(task.id)?.remoteDeleteCount ?? 0
                    }} 项
                  </template>
                </p>
                <p v-if="sync.progressFor(task.id)?.summary" class="progress-summary">
                  {{ sync.progressFor(task.id)?.summary }}
                </p>
                <template v-if="(sync.progressFor(task.id)?.failures.length ?? 0) > 0">
                  <div class="failure-head">
                    失败明细（{{ sync.progressFor(task.id)?.failed ?? 0 }}）
                  </div>
                  <ul class="failure-list">
                    <li v-for="(failure, index) in sync.progressFor(task.id)?.failures ?? []" :key="index">
                      <span class="failure-name" :title="failure.name">{{ failure.name }}</span>
                      <span class="failure-error">{{ failure.error }}</span>
                    </li>
                  </ul>
                </template>
              </template>
            </div>

            <!-- 取消同步确认：默认保留本地文件，可选同时删除本地文件夹 -->
            <div v-if="cancelTaskId === task.id" class="cancel-confirm">
              <p>确定取消同步「{{ task.dirName }}」？</p>
              <label class="check-row">
                <input v-model="deleteLocalOnCancel" type="checkbox" />
                同时删除本地同步文件夹
              </label>
              <p v-if="deleteLocalOnCancel" class="warn-text">
                将删除本地目录「{{ task.localPath }}」及其中全部文件，且不可恢复。
              </p>
              <p v-else class="hint">默认保留本地已同步的文件。</p>
              <div class="confirm-actions">
                <button
                  class="secondary small"
                  :disabled="removing"
                  @click="cancelTaskId = ''"
                >
                  返回
                </button>
                <button
                  class="danger small"
                  :disabled="removing"
                  @click="confirmRemove(task)"
                >
                  {{ removing ? '正在取消…' : '确认取消同步' }}
                </button>
              </div>
            </div>
          </article>
        </div>

        <footer class="list-footer">
          <div class="auto-sync">
            <label class="check-row">
              <input
                type="checkbox"
                :checked="sync.autoSyncEnabled"
                @change="onToggleAuto"
              />
              自动同步
            </label>
            <select
              :value="sync.intervalMinutes"
              :disabled="!sync.autoSyncEnabled"
              @change="onIntervalChange"
            >
              <option v-for="m in intervalOptions" :key="m" :value="m">每 {{ m }} 分钟</option>
            </select>
          </div>
          <button class="secondary small" @click="close">关闭</button>
        </footer>
      </template>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { open } from '@tauri-apps/plugin-dialog'
import AppIcon from './AppIcon.vue'
import {
  DISK_SYNC_INTERVAL_OPTIONS,
  isTaskPaused,
  useDiskSyncStore,
  type DiskSyncConflictPolicy,
  type DiskSyncMode,
} from '../stores/diskSync'
import { usePreferencesStore } from '../stores/preferences'
import type { SyncTask } from '../services/disk-sync'
import {
  DEFAULT_SYNC_IGNORE_PATTERNS,
  sanitizeSyncError,
} from '../services/disk-sync'

const sync = useDiskSyncStore()
const prefs = usePreferencesStore()

const baseDir = ref('')
const syncMode = ref<DiskSyncMode>('bidirectional')
const conflictPolicy = ref<DiskSyncConflictPolicy>('backup_and_overwrite')
const maxFileSizeMbInput = ref('')
const ignorePatternsInput = ref(DEFAULT_SYNC_IGNORE_PATTERNS)
const submitting = ref(false)
const pickingDir = ref(false)
const cancelTaskId = ref('')
const deleteLocalOnCancel = ref(false)
const removing = ref(false)
const editingSettingsId = ref('')
const editSyncMode = ref<DiskSyncMode>('download_only')
const editConflictPolicy = ref<DiskSyncConflictPolicy>('backup_and_overwrite')
const editMaxFileSizeInput = ref('')
const editIgnorePatterns = ref(DEFAULT_SYNC_IGNORE_PATTERNS)
const savingSettings = ref(false)

function stripTrailingSep(path: string): string {
  return path.replace(/[\\/]+$/, '')
}

function detectSep(path: string): string {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/'
}

function joinPath(parent: string, child: string): string {
  const base = stripTrailingSep(parent)
  if (!base) return child
  return base + detectSep(base) + child
}

/**
 * 与 T1 `normalize_sync_base` 保持一致：折叠连续的「同步盘」并保证父目录以「同步盘」结尾，
 * 这样界面预览的本地路径就是 Rust 实际创建/同步的路径。
 */
function normalizeSyncBaseDir(input: string): string {
  const raw = input.trim()
  if (!raw) return ''
  const sep = detectSep(raw)
  const trimmed = raw.replace(/[\\/]+$/, '')
  // 根目录（/ 或 C:\）单独处理，避免 split 产生多余空段。
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) {
    return trimmed ? trimmed + sep + '同步盘' : sep + '同步盘'
  }
  const segments = trimmed.split(/[\\/]+/)
  const collapsed: string[] = []
  for (const segment of segments) {
    if (segment === '同步盘' && collapsed[collapsed.length - 1] === '同步盘') continue
    collapsed.push(segment)
  }
  if (collapsed[collapsed.length - 1] !== '同步盘') collapsed.push('同步盘')
  return collapsed.join(sep)
}

const defaultBaseDir = computed(() => {
  const dir = stripTrailingSep(prefs.downloadDir || prefs.downloadDirDefault || '')
  return dir ? normalizeSyncBaseDir(dir) : ''
})

const effectiveBaseDir = computed(() => {
  const custom = stripTrailingSep(baseDir.value.trim())
  return custom ? normalizeSyncBaseDir(custom) : defaultBaseDir.value
})

const displayBaseDir = computed(
  () => effectiveBaseDir.value || '默认（下载目录/同步盘）',
)

const localPreviewPath = computed(() => {
  const target = sync.createTarget
  if (!target) return ''
  const parent = effectiveBaseDir.value
  return parent
    ? joinPath(parent, target.name)
    : `默认：下载目录/同步盘/${target.name}`
})

const runningTaskName = computed(() => {
  if (!sync.runningTaskId) return ''
  return sync.tasks.find((task) => task.id === sync.runningTaskId)?.dirName || ''
})

const intervalOptions = computed(() => {
  const base = [...DISK_SYNC_INTERVAL_OPTIONS]
  const current = sync.intervalMinutes
  if (!base.includes(current)) base.push(current)
  return base.sort((a, b) => a - b)
})

watch(
  () => sync.createTarget,
  (target) => {
    if (!target) return
    baseDir.value = ''
    syncMode.value = 'bidirectional'
    conflictPolicy.value = 'backup_and_overwrite'
    maxFileSizeMbInput.value = ''
    ignorePatternsInput.value = DEFAULT_SYNC_IGNORE_PATTERNS
    submitting.value = false
    void prefs.load().catch(() => {})
  },
  { immediate: true },
)

watch(syncMode, (mode) => {
  if (mode === 'download_only' && conflictPolicy.value === 'local_overwrite_cloud') {
    conflictPolicy.value = 'backup_and_overwrite'
  }
})

watch(editSyncMode, (mode) => {
  if (
    mode === 'download_only' &&
    editConflictPolicy.value === 'local_overwrite_cloud'
  ) {
    editConflictPolicy.value = 'backup_and_overwrite'
  }
})

watch(
  () => sync.dialogOpen,
  (isOpen) => {
    if (!isOpen) {
      cancelTaskId.value = ''
      deleteLocalOnCancel.value = false
      removing.value = false
      editingSettingsId.value = ''
      savingSettings.value = false
    }
  },
)

watch(
  () => sync.tasks.map((task) => task.id).join(','),
  () => {
    if (
      cancelTaskId.value &&
      !sync.tasks.some((task) => task.id === cancelTaskId.value)
    ) {
      cancelTaskId.value = ''
      deleteLocalOnCancel.value = false
    }
  },
)

function fmtTime(ts?: number | null): string {
  if (!ts) return '从未同步'
  const ms = ts < 1e12 ? ts * 1000 : ts
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function isRunning(task: SyncTask): boolean {
  return sync.runningTaskId === task.id
}

function isPausedTask(task: SyncTask): boolean {
  return isTaskPaused(task)
}

function statusClass(task: SyncTask): string {
  if (isRunning(task)) return 'running'
  if (isPausedTask(task)) return 'paused'
  if (task.status === 'abandoned') return 'abandoned'
  if (task.status === 'error') return 'error'
  if (task.status === 'syncing') return 'running'
  return 'idle'
}

function statusLabel(task: SyncTask): string {
  if (isRunning(task)) return '同步中'
  if (isPausedTask(task)) return '已暂停'
  if (task.status === 'abandoned') return '已失效'
  if (task.status === 'error') return '有失败'
  if (task.status === 'syncing') return '同步中'
  return '已就绪'
}

function percent(taskId: string): number {
  const progress = sync.progressFor(taskId)
  if (!progress || !progress.total) return 0
  return Math.min(100, Math.round((progress.done / progress.total) * 100))
}

function remotePercent(taskId: string): number {
  const progress = sync.progressFor(taskId)
  if (!progress) return 0
  const uploadTotal = Math.max(0, progress.uploadCount || 0)
  const deleteTotal = Math.max(0, progress.remoteDeleteCount || 0)
  const total = uploadTotal + deleteTotal
  if (!total) return 0
  const done =
    Math.min(uploadTotal, Math.max(0, progress.uploaded || 0)) +
    Math.min(deleteTotal, Math.max(0, progress.remoteDeleted || 0))
  return Math.min(100, Math.round((done / total) * 100))
}

function taskMode(task: SyncTask): 'download_only' | 'bidirectional' {
  return task.mode === 'bidirectional' ? 'bidirectional' : 'download_only'
}

function taskModeLabel(task: SyncTask): string {
  return taskMode(task) === 'bidirectional' ? '双向同步' : '单向下载'
}

function taskError(task: SyncTask): string {
  return task.lastError ? sanitizeSyncError(task.lastError, '同步失败') : ''
}

function parseMaxFileSizeMb(raw: string): number | null {
  const text = raw.trim()
  if (!text) return null
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) return null
  return value
}

function formatMaxFileSizeMb(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
  return String(value)
}

function taskFilterSummary(task: SyncTask): string {
  const patterns =
    task.ignorePatterns !== undefined && task.ignorePatterns !== null
      ? task.ignorePatterns
      : DEFAULT_SYNC_IGNORE_PATTERNS
  const patternsText = patterns.trim() ? `忽略 ${patterns.trim()}` : '不忽略临时文件'
  const maxText =
    typeof task.maxFileSizeMb === 'number' && task.maxFileSizeMb > 0
      ? `大小上限 ${task.maxFileSizeMb} MB`
      : '大小不限'
  return `${patternsText} · ${maxText}`
}

function toggleSettings(task: SyncTask): void {
  if (editingSettingsId.value === task.id) {
    editingSettingsId.value = ''
    return
  }
  editingSettingsId.value = task.id
  editSyncMode.value = task.mode === 'bidirectional' ? 'bidirectional' : 'download_only'
  const policy = String(task.conflictPolicy || '')
  editConflictPolicy.value =
    policy === 'skip' || policy === 'local_overwrite_cloud'
      ? policy
      : 'backup_and_overwrite'
  if (editSyncMode.value === 'download_only' && editConflictPolicy.value === 'local_overwrite_cloud') {
    editConflictPolicy.value = 'backup_and_overwrite'
  }
  editMaxFileSizeInput.value = formatMaxFileSizeMb(task.maxFileSizeMb)
  editIgnorePatterns.value =
    task.ignorePatterns !== undefined && task.ignorePatterns !== null
      ? task.ignorePatterns
      : DEFAULT_SYNC_IGNORE_PATTERNS
  savingSettings.value = false
}

function cancelSettings(): void {
  editingSettingsId.value = ''
  savingSettings.value = false
}

async function saveSettings(task: SyncTask): Promise<void> {
  if (savingSettings.value) return
  savingSettings.value = true
  try {
    const mode = editSyncMode.value
    const policy =
      mode === 'download_only' && editConflictPolicy.value === 'local_overwrite_cloud'
        ? 'backup_and_overwrite'
        : editConflictPolicy.value
    const ok = await sync.updateTaskSettings(task.id, {
      ignorePatterns: editIgnorePatterns.value.trim(),
      maxFileSizeMb: parseMaxFileSizeMb(editMaxFileSizeInput.value),
      mode,
      conflictPolicy: policy,
    })
    if (ok) {
      editingSettingsId.value = ''
    }
  } finally {
    savingSettings.value = false
  }
}

function syncNow(task: SyncTask): void {
  sync.syncTask(task.id)
}

function retry(task: SyncTask): void {
  sync.retryTask(task.id)
}

async function togglePause(task: SyncTask): Promise<void> {
  if (isPausedTask(task)) await sync.resumeTask(task.id)
  else await sync.pauseTask(task.id)
}

async function openFolder(task: SyncTask): Promise<void> {
  await sync.openFolder(task.id)
}

function syncAll(): void {
  sync.syncAll()
}

function refresh(): void {
  void sync.loadTasks()
}

function askCancel(task: SyncTask): void {
  cancelTaskId.value = task.id
  deleteLocalOnCancel.value = false
}

async function confirmRemove(task: SyncTask): Promise<void> {
  if (removing.value) return
  removing.value = true
  try {
    await sync.removeTask(task.id, deleteLocalOnCancel.value)
    cancelTaskId.value = ''
    deleteLocalOnCancel.value = false
  } finally {
    removing.value = false
  }
}

async function pickBaseDir(): Promise<void> {
  if (pickingDir.value) return
  pickingDir.value = true
  try {
    const picked = await open({
      directory: true,
      multiple: false,
      title: '选择本地同步父目录',
      defaultPath: effectiveBaseDir.value || undefined,
    })
    const path = Array.isArray(picked) ? picked[0] : picked
    if (typeof path === 'string' && path.trim()) {
      baseDir.value = stripTrailingSep(path.trim())
    }
  } catch {
    /* 用户取消或系统目录选择器不可用 */
  } finally {
    pickingDir.value = false
  }
}

async function submitCreate(): Promise<void> {
  if (submitting.value) return
  submitting.value = true
  try {
    const mode = syncMode.value
    const policy =
      mode === 'download_only' && conflictPolicy.value === 'local_overwrite_cloud'
        ? 'backup_and_overwrite'
        : conflictPolicy.value
    await sync.confirmCreate({
      baseDir: effectiveBaseDir.value || null,
      mode,
      conflictPolicy: policy,
      ignorePatterns: ignorePatternsInput.value.trim(),
      maxFileSizeMb: parseMaxFileSizeMb(maxFileSizeMbInput.value),
    })
  } finally {
    submitting.value = false
  }
}

function close(): void {
  if (submitting.value) return
  sync.closeManager()
}

function onToggleAuto(event: Event): void {
  sync.setAutoSync((event.target as HTMLInputElement).checked)
}

function onIntervalChange(event: Event): void {
  sync.setIntervalMinutes(Number((event.target as HTMLSelectElement).value))
}
</script>

<style scoped>
.sync-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.sync-dialog {
  width: min(760px, 100%); max-height: min(86vh, 780px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 16px;
  font-size: 13px;
}
.sync-dialog header {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
}
.title-block { display: flex; flex-direction: column; gap: 4px; }
.sync-dialog h3 { font-size: 16px; font-weight: 600; }
.subtitle { color: var(--text-muted); font-size: 12px; line-height: 1.5; }

.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.state { padding: 8px 0; color: var(--text-muted); font-size: 13px; }
.empty-state {
  display: flex; flex-direction: column; gap: 6px;
  padding: 28px 16px; text-align: center;
  border: 1px dashed var(--border); border-radius: 8px;
  color: var(--text-muted);
}

.sync-dialog button.small { padding: 5px 12px; font-size: 12px; }
.sync-dialog button.danger { background: var(--danger); color: #fff; }
.sync-dialog button.danger:hover { filter: brightness(0.94); }
.sync-dialog button.danger-text { color: var(--danger); }
.sync-dialog input[type='checkbox'],
.sync-dialog input[type='radio'] {
  flex: none; width: 15px; height: 15px;
  padding: 0; margin: 0;
}
.sync-dialog select {
  padding: 5px 10px;
  font-family: inherit; font-size: 12px; color: var(--text);
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 6px; outline: none;
}
.sync-dialog select:focus { border-color: var(--primary); }
.sync-dialog select:disabled { opacity: 0.5; }
.check-row {
  display: inline-flex; align-items: center; gap: 8px; cursor: pointer;
}

/* 创建确认态 */
.create-panel {
  display: flex; flex-direction: column; gap: 14px;
  padding: 14px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.info-row { display: flex; align-items: flex-start; gap: 10px; line-height: 1.6; }
.info-label { flex: none; width: 72px; color: var(--text-muted); }
.info-value { min-width: 0; word-break: break-all; }
.path-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; flex: 1; }
.path {
  min-width: 0; max-width: 100%;
  padding: 4px 8px;
  background: var(--surface);
  border: 1px solid var(--divider); border-radius: 6px;
  font-size: 12px; line-height: 1.5;
  word-break: break-all; user-select: text;
}
.field { display: flex; flex-direction: column; gap: 8px; }
.field-label { font-size: 13px; font-weight: 600; }
.filter-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
  gap: 10px;
}
@media (max-width: 620px) {
  .filter-grid { grid-template-columns: minmax(0, 1fr); }
}
.filter-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.filter-field select {
  width: 100%;
  box-sizing: border-box;
}
.filter-label { font-size: 12px; color: var(--text); }
.field-hint { color: var(--text-muted); font-size: 11px; line-height: 1.5; }
.sync-dialog .text-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  font-family: inherit;
  font-size: 12px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
}
.sync-dialog .text-input:focus { border-color: var(--primary); }
.sync-dialog .text-input::placeholder { color: var(--text-muted); opacity: 0.75; }
.filter-summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-subtle);
}
.settings-actions { display: flex; justify-content: flex-end; gap: 8px; }
.policy-list { display: flex; flex-direction: column; gap: 8px; }
.policy-list label {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 10px 12px;
  background: var(--surface);
  border: 1px solid var(--border); border-radius: 8px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.policy-list label:hover { background: var(--hover); }
.policy-list label.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
}
.policy-list input[type='radio'] { margin-top: 2px; }
.policy-text { display: flex; flex-direction: column; gap: 3px; line-height: 1.5; }
.policy-text small { color: var(--text-muted); font-size: 12px; }
.policy-list label.active .policy-text small { color: var(--primary-soft-text); opacity: 0.85; }
.down-only-hint {
  padding: 8px 10px; border-radius: 6px;
  background: var(--info-soft); color: var(--info-text);
  font-size: 12px; line-height: 1.6;
}
.sync-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
}

/* 任务列表 */
.list-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  flex-wrap: wrap;
}
.summary { color: var(--text-muted); font-size: 12px; }
.toolbar-actions { display: flex; gap: 8px; }

.task-list { display: flex; flex-direction: column; gap: 12px; }
.task-card {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--divider); border-radius: 10px;
  background: var(--surface);
}
.task-head {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: 10px; flex-wrap: wrap;
}
.task-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.task-name {
  font-size: 14px; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mode-tag {
  flex: none; padding: 1px 7px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--info-soft); color: var(--info-text);
}
.mode-tag.download_only { background: var(--chip-bg); color: var(--chip-text); }
.status-tag {
  flex: none; padding: 1px 7px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.status-tag.running { background: var(--primary-soft); color: var(--primary-soft-text); }
.status-tag.paused { background: var(--warning-soft); color: var(--warning-text); }
.status-tag.error { background: var(--danger-soft); color: var(--danger); }
.status-tag.abandoned { background: var(--danger-soft); color: var(--danger); }
.status-tag.idle { background: var(--success-soft); color: var(--success); }

.task-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.task-meta {
  display: flex; flex-direction: column; gap: 4px;
  color: var(--text-muted); font-size: 12px; line-height: 1.5;
}
.meta-item { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.meta-label { flex: none; width: 52px; }
.meta-value { min-width: 0; word-break: break-all; }
.path-link {
  min-width: 0; padding: 0; border-radius: 0;
  background: transparent; color: var(--link);
  font-size: 12px; line-height: 1.5; text-align: left;
  word-break: break-all; text-decoration: none;
}
.path-link:hover { background: transparent; text-decoration: underline; }

.task-message {
  padding: 7px 10px; border-radius: 6px;
  font-size: 12px; line-height: 1.5; word-break: break-word;
}
.task-message.error { background: var(--danger-soft); color: var(--danger); }
.task-message.warn { background: var(--warning-soft); color: var(--warning-text); }

.progress-box {
  display: flex; flex-direction: column; gap: 6px;
  padding: 8px 10px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider); border-radius: 6px;
  font-size: 12px;
}
.progress-line { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.failed-text { flex: none; color: var(--danger); }
.progress-bar {
  height: 6px; border-radius: 3px; overflow: hidden;
  background: var(--surface-2);
}
.progress-fill {
  height: 100%; border-radius: 3px;
  background: var(--primary);
  transition: width 0.2s ease;
}
.current-file { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.current-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--text-muted);
}
.bytes { flex: none; color: var(--text-muted); font-size: 11px; }

.progress-summary { color: var(--text-muted); line-height: 1.5; word-break: break-word; }
.failure-head { color: var(--danger); font-weight: 500; }
.failure-list {
  list-style: none; display: flex; flex-direction: column; gap: 4px;
  max-height: 120px; overflow-y: auto;
}
.failure-list li { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.failure-name {
  flex: 0 1 45%; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--text-muted);
}
.failure-error { flex: 1 1 55%; min-width: 0; color: var(--danger); word-break: break-word; }

.cancel-confirm {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-subtle);
  line-height: 1.6;
}
.warn-text { color: var(--danger); font-size: 12px; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

.sync-dialog footer {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.list-footer { justify-content: space-between; }
.auto-sync { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
</style>
