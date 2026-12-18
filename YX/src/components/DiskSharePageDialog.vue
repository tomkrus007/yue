<template>
  <div v-if="open" class="page-mask" @click.self="close">
    <section class="page-dialog" role="dialog" aria-modal="true" aria-label="外链分享页">
      <header>
        <h3>外链分享页</h3>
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

      <div class="page-box">
        <div class="page-title">{{ displayTitle }}</div>
        <div class="page-meta">
          <span v-if="displayShareType" class="type-badge">
            {{ displayShareType === 'S' ? '内部共享' : '外链共享' }}
          </span>
          <span v-if="resolvedShareId" class="muted">
            分享 ID：{{ resolvedShareId }}
          </span>
        </div>
        <div v-if="linkPreview" class="link-line">
          <span class="link-label">链接</span>
          <span class="link-text" :title="linkPreview">{{ linkPreview }}</span>
        </div>
        <p class="hint">
          输入提取码后可校验并打开外链分享页；保存到我的盘需要登录，默认保存到个人盘根目录。
        </p>
      </div>

      <div class="field">
        <label class="field-label" for="share-page-password">提取码</label>
        <input
          id="share-page-password"
          v-model="password"
          maxlength="16"
          :disabled="busy"
          placeholder="如有提取码请输入（4-8 位字母或数字）"
          autocomplete="off"
          spellcheck="false"
          @keydown.enter.prevent="validateAndOpen"
        />
        <p class="hint">无需提取码时留空即可。</p>
      </div>

      <div v-if="loadingResources" class="state">正在加载分享资源…</div>
      <div v-else-if="resources.length" class="field">
        <div class="resource-head">
          <span class="field-label">分享资源（{{ resources.length }} 项）</span>
          <label class="check-all">
            <input
              type="checkbox"
              :checked="allSelected"
              :indeterminate="someSelected && !allSelected"
              :disabled="busy"
              @change="toggleAll"
            />
            <span>全选（保存所选条目）</span>
          </label>
        </div>
        <div class="resource-box">
          <label
            v-for="item in resources"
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
      </div>
      <p v-else class="hint">
        {{ openInfo ? '未获取到分享内资源列表，保存时将按整条分享处理。' : '校验并打开分享页后可选择要保存的资源子项。' }}
      </p>

      <div class="field">
        <label class="field-label">保存位置</label>
        <select
          v-if="rootOptions.length > 1"
          v-model="saveTargetId"
          :disabled="busy"
          aria-label="保存位置"
        >
          <option v-for="root in rootOptions" :key="root.id" :value="root.id">
            {{ root.name }}
          </option>
        </select>
        <div v-else-if="rootOptions.length === 1" class="target-fixed">
          {{ rootOptions[0]!.name }}
        </div>
        <div v-else class="target-fixed muted">
          缺少保存目标，请先登录或传入目标根目录
        </div>
        <p class="hint">
          {{ resources.length ? '仅保存勾选的条目；不勾选任何条目时无法保存。' : '将整条分享保存到所选位置。' }}
        </p>
      </div>

      <div v-if="saving" class="progress-box">
        <div class="progress-head">
          <span>正在保存到我的盘…</span>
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

      <p v-if="error" class="page-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="page-notice" role="status">{{ notice }}</p>

      <footer>
        <template v-if="savedDone">
          <button class="small" @click="close">完成</button>
        </template>
        <template v-else>
          <button class="secondary small" :disabled="busy" @click="close">
            取消
          </button>
          <button
            class="secondary small"
            :disabled="busy || !canOpen"
            @click="validateAndOpen"
          >
            {{ validating ? '打开中…' : '校验并打开' }}
          </button>
          <button
            class="small"
            :disabled="busy || !canSave"
            @click="saveToMyDrive"
          >
            {{ saving ? '保存中…' : '保存到我的盘' }}
          </button>
        </template>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { openUrl } from '@tauri-apps/plugin-opener'
import { authService } from '../services/auth'
import {
  copyProgress,
  type PanShareItem,
  type PanShareResource,
  type PanShareType,
} from '../services/disk-pan'
import {
  buildSharePageUrl,
  listShareResources,
  openSharePage,
  saveShareResource,
  type DiskShareOpenInfo,
  type DiskShareResourceItem,
  type DiskTransferResult,
} from '../services/disk-share-extra'

interface TargetRoot {
  id: string
  name: string
}

const props = defineProps<{
  open: boolean
  /** 分享条目（可选）；传了可预填标题、链接与提取码 */
  share?: PanShareItem | null
  /** 分享 id（可选）；与 share/shareUrl 至少提供一种 */
  shareId?: string
  /** 分享页地址（可选）；缺少 shareId 时仅能直接打开 */
  shareUrl?: string
  /** 可选保存目标根目录，缺省为个人盘根（当前用户 id） */
  targetRootId?: string
  /** 可选保存目标根列表 */
  roots?: Array<{ id: string; name: string }>
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (
    e: 'saved',
    payload: {
      shareId: string
      targetDirId: string
      targetName: string
      resources: PanShareResource[]
      result: DiskTransferResult
    },
  ): void
}>()

const password = ref('')
const openInfo = ref<DiskShareOpenInfo | null>(null)
const resources = ref<DiskShareResourceItem[]>([])
const selectedKeys = ref<string[]>([])
const loadingResources = ref(false)
const validating = ref(false)
const saving = ref(false)
const savedDone = ref(false)
const progress = ref(0)
const error = ref('')
const notice = ref('')
const saveTargetId = ref('')
let openSeq = 0

const busy = computed(() => validating.value || saving.value)

const resolvedShareId = computed(() => {
  const direct = String(props.share?.id || props.shareId || '').trim()
  if (direct) return direct
  return parseShareIdFromInput(String(props.shareUrl || ''))
})

const displayTitle = computed(() => {
  const title = String(props.share?.title || openInfo.value?.title || openInfo.value?.name || '').trim()
  return title || (resolvedShareId.value ? `分享 ${resolvedShareId.value}` : '外链分享')
})

const displayShareType = computed<PanShareType | ''>(() => {
  if (props.share?.shareType) return props.share.shareType
  if (openInfo.value?.shareType) return openInfo.value.shareType
  return ''
})

const linkPreview = computed(() => {
  const explicit = String(props.shareUrl || '').trim()
  if (explicit) return explicit
  const href = String(props.share?.href || '').trim()
  if (href) return href
  if (openInfo.value?.url) return openInfo.value.url
  if (resolvedShareId.value) return buildSharePageUrl(resolvedShareId.value)
  return ''
})

const rootOptions = computed<TargetRoot[]>(() => {
  const list = Array.isArray(props.roots) ? props.roots : []
  const seen = new Set<string>()
  const out: TargetRoot[] = []
  for (const root of list) {
    const id = String(root?.id || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: String(root?.name || id) })
  }
  if (out.length) return out
  const uid = String(authService.getCurrentUserId() || '').trim()
  const target = String(props.targetRootId || uid).trim()
  if (!target) return []
  return [
    {
      id: target,
      name: target === uid ? '个人盘' : '目标目录',
    },
  ]
})

const selectedKeySet = computed(() => new Set(selectedKeys.value))
const allSelected = computed(
  () =>
    resources.value.length > 0 &&
    resources.value.every((it) => selectedKeySet.value.has(itemKey(it))),
)
const someSelected = computed(() =>
  resources.value.some((it) => selectedKeySet.value.has(itemKey(it))),
)
const canOpen = computed(
  () => !busy.value && (!!resolvedShareId.value || !!String(props.shareUrl || '').trim()),
)
const canSave = computed(
  () => !busy.value && !!resolvedShareId.value && !!saveTargetId.value,
)

function itemKey(item: DiskShareResourceItem): string {
  return item.resourceId || item.id
}

function parseShareIdFromInput(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  const match = /[?&](?:shareId|shareid|id)=([^&#]+)/i.exec(value)
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]).trim()
    } catch {
      return match[1].trim()
    }
  }
  try {
    const base = typeof location !== 'undefined' ? location.origin : 'https://localhost'
    const parsed = new URL(value, base)
    return String(
      parsed.searchParams.get('shareId') ||
        parsed.searchParams.get('id') ||
        '',
    ).trim()
  } catch {
    return ''
  }
}

function setResources(list: DiskShareResourceItem[]) {
  resources.value = list
  selectedKeys.value = list.map(itemKey)
}

function resetState() {
  openSeq++
  password.value = ''
  openInfo.value = null
  resources.value = []
  selectedKeys.value = []
  loadingResources.value = false
  validating.value = false
  saving.value = false
  savedDone.value = false
  progress.value = 0
  error.value = ''
  notice.value = ''
  const options = rootOptions.value
  const preferred = options.find((r) => r.id === props.targetRootId) || options[0]
  saveTargetId.value = preferred?.id || ''
}

function init() {
  resetState()
  if (!props.open) return
  password.value = String(props.share?.password || '').trim()
  if (!rootOptions.value.length) {
    error.value = '缺少保存目标，请先登录后再保存到我的盘'
  }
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
  selectedKeys.value = checked ? resources.value.map(itemKey) : []
}

async function loadResourcesAfterOpen(shareId: string, info: DiskShareOpenInfo) {
  if (info.resources.length) {
    setResources(info.resources)
    return
  }
  loadingResources.value = true
  try {
    const list = await listShareResources(shareId)
    if (list.length) setResources(list)
  } catch {
    /* 资源列表失败不阻断打开分享页，保存时按整条处理 */
  } finally {
    loadingResources.value = false
  }
}

async function validateAndOpen() {
  if (busy.value || !canOpen.value) return
  error.value = ''
  notice.value = ''
  const id = resolvedShareId.value
  const explicitUrl = String(props.shareUrl || '').trim()
  if (!id) {
    try {
      await openUrl(explicitUrl || linkPreview.value)
      notice.value = '已在系统浏览器打开分享链接'
    } catch (e: any) {
      error.value = '打开分享链接失败：' + (e?.message || String(e))
    }
    return
  }
  validating.value = true
  const seq = openSeq
  try {
    const pwd = password.value.trim()
    const info = await openSharePage(id, pwd || undefined)
    if (seq !== openSeq) return
    openInfo.value = info
    await loadResourcesAfterOpen(id, info)
    if (seq !== openSeq) return
    const targetUrl =
      info.url ||
      explicitUrl ||
      String(props.share?.href || '').trim() ||
      buildSharePageUrl(id)
    await openUrl(targetUrl)
    if (seq !== openSeq) return
    notice.value = '提取码校验通过，已在系统浏览器打开分享页'
  } catch (e: any) {
    if (seq !== openSeq) return
    const msg = String(e?.message || e)
    if (/提取码|密码|password/i.test(msg) && /错|invalid|fail|不能为空|required/i.test(msg)) {
      error.value = msg
    } else {
      error.value = '打开分享页失败：' + msg
    }
  } finally {
    if (seq === openSeq) validating.value = false
  }
}

function selectedResources(): PanShareResource[] {
  const keySet = selectedKeySet.value
  return resources.value
    .filter((it) => keySet.has(itemKey(it)))
    .map((it) => ({
      resourceId: it.resourceId || it.id,
      resourceType: it.type,
    }))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitSaveTask(taskId: string, seq: number) {
  while (seq === openSeq) {
    const p = await copyProgress(taskId)
    if (seq !== openSeq) throw new Error('保存已取消')
    progress.value = p.progress
    if (p.failed) throw new Error(p.message || '服务端返回失败状态')
    if (p.cancelled) throw new Error('保存已取消')
    if (p.done) return
    await sleep(500)
  }
  throw new Error('保存已取消')
}

async function saveToMyDrive() {
  if (busy.value || !resolvedShareId.value || !saveTargetId.value) return
  if (resources.value.length && !selectedKeys.value.length) {
    error.value = '请至少选择一个要保存的资源'
    return
  }
  error.value = ''
  notice.value = ''
  const id = resolvedShareId.value
  const targetId = saveTargetId.value
  const target = rootOptions.value.find((r) => r.id === targetId)
  const targetName = target?.name || targetId
  const whole = resources.value.length === 0
  const res = whole ? [] : selectedResources()
  if (!whole && !res.length) {
    error.value = '请至少选择一个要保存的资源'
    return
  }
  saving.value = true
  progress.value = 0
  const seq = openSeq
  try {
    const result = await saveShareResource(id, res, targetId)
    if (!result.done && result.taskId) {
      await waitSaveTask(result.taskId, seq)
    }
    if (seq !== openSeq) return
    progress.value = 100
    savedDone.value = true
    notice.value = `已保存到「${targetName}」`
    emit('saved', {
      shareId: id,
      targetDirId: targetId,
      targetName,
      resources: res,
      result,
    })
  } catch (e: any) {
    if (seq !== openSeq) return
    const msg = String(e?.message || e)
    if (/登录|401|unauthor/i.test(msg)) {
      error.value = '请先登录后再保存到我的盘（当前登录状态可能已失效）'
    } else {
      error.value = '保存失败：' + msg
    }
  } finally {
    if (seq === openSeq) saving.value = false
  }
}

function close() {
  if (busy.value) return
  emit('update:open', false)
}

watch(
  () => [props.open, props.share?.id, props.shareId, props.shareUrl] as const,
  ([open]) => {
    if (!open) {
      resetState()
      return
    }
    init()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  openSeq++
})
</script>

<style scoped>
.page-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.page-dialog {
  width: min(560px, 100%); max-height: min(88vh, 800px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.page-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.page-dialog h3 { font-size: 16px; font-weight: 600; }

.page-box {
  display: flex; flex-direction: column; gap: 5px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.page-title { font-weight: 600; word-break: break-all; line-height: 1.5; }
.page-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.link-line { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; }
.link-label { flex: none; color: var(--text-muted); }
.link-text {
  flex: 1; min-width: 0;
  color: var(--text-muted);
  word-break: break-all; user-select: text;
}
.type-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.muted { color: var(--text-muted); font-size: 12px; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.state { padding: 8px 4px; color: var(--text-muted); }

.field { display: flex; flex-direction: column; gap: 8px; }
.field-label { font-size: 13px; font-weight: 600; }
.page-dialog input[type='checkbox'] {
  flex: none; width: 15px; height: 15px; padding: 0; margin: 0;
}
.page-dialog select {
  width: 100%; padding: 8px 12px;
  font-family: inherit; font-size: 13px; color: var(--text); background: var(--surface);
  border: 1px solid var(--border); border-radius: 6px;
  outline: none; transition: border-color 0.15s;
}
.page-dialog select:focus { border-color: var(--primary); }
.target-fixed {
  padding: 8px 12px;
  border: 1px solid var(--divider); border-radius: 6px;
  background: var(--bg-subtle);
  word-break: break-all;
}

.resource-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  flex-wrap: wrap;
}
.check-all { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: 12px; }
.resource-box {
  border: 1px solid var(--divider); border-radius: 8px;
  max-height: 190px; overflow-y: auto;
  background: var(--surface);
}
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

.page-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.page-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text);
  font-size: 12px; line-height: 1.5; word-break: break-word;
}
.page-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 12px; border-top: 1px solid var(--divider);
}
.page-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
