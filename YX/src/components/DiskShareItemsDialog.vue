<template>
  <div v-if="open" class="items-mask" @click.self="close">
    <section class="items-dialog" role="dialog" aria-modal="true" aria-label="分享内子项">
      <header>
        <div class="header-title">
          <h3>分享内子项</h3>
          <span v-if="shareTitle" class="subtitle" :title="shareTitle">
            {{ shareTitle }}
          </span>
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

      <div v-if="share" class="share-box">
        <div class="share-name">{{ shareTitle || '未命名分享' }}</div>
        <div class="share-meta">
          <span class="type-badge" :class="shareType === 'D' ? 'is-dir' : 'is-file'">
            {{ shareType === 'D' ? '目录分享' : '文件分享' }}
          </span>
          <span v-if="share.shareType === 'S'" class="type-badge">内部共享</span>
          <span v-else class="type-badge">外链共享</span>
          <span v-if="share.creatorName" class="muted">
            分享人：{{ share.creatorName }}
          </span>
        </div>
        <div class="share-link-line">
          <span v-if="share.href" class="link-preview" :title="share.href">
            {{ share.href }}
          </span>
          <span v-if="share.password" class="muted">提取码：{{ share.password }}</span>
          <span v-if="!isShareValid" class="invalid-tag">该分享已过期或失效</span>
        </div>
      </div>

      <div class="toolbar">
        <div class="crumbs">
          <button
            type="button"
            class="crumb-link"
            :disabled="busy || crumbs.length === 0"
            @click="gotoCrumb(-1)"
          >
            分享根目录
          </button>
          <template v-for="(c, idx) in crumbs" :key="c.id + idx">
            <span class="crumb-sep">/</span>
            <button
              type="button"
              class="crumb-link"
              :disabled="busy || idx === crumbs.length - 1"
              @click="gotoCrumb(idx)"
            >
              {{ c.name }}
            </button>
          </template>
        </div>
        <div class="toolbar-actions">
          <button
            class="secondary small"
            :disabled="busy || loading"
            @click="goUp"
          >
            返回上级
          </button>
          <button
            class="secondary small"
            :disabled="busy || loading || !shareId"
            @click="refresh"
          >
            刷新
          </button>
          <button
            class="secondary small"
            :disabled="actionBusy || !shareId"
            @click="copyShareLink"
          >
            {{ copying ? '准备链接…' : '复制链接' }}
          </button>
          <button
            class="small"
            :disabled="actionBusy || !shareId"
            @click="openShareInBrowser"
          >
            {{ opening ? '打开中…' : '打开分享页' }}
          </button>
        </div>
      </div>

      <p v-if="notice" class="items-notice" role="status">{{ notice }}</p>
      <p v-if="actionError" class="items-error" role="alert">{{ actionError }}</p>

      <div v-if="loading" class="state">加载中…</div>
      <div v-else-if="listError" class="items-error list-error" role="alert">
        <span>{{ listError }}</span>
        <button class="secondary small" :disabled="busy" @click="load">
          重试
        </button>
      </div>
      <template v-else>
        <div v-if="items.length" class="items-table-wrap">
          <div class="items-table">
            <div class="items-row head">
              <div class="col-name">名称</div>
              <div class="col-type">类型</div>
              <div class="col-size">大小</div>
              <div class="col-time">更新时间</div>
              <div class="col-ops">操作</div>
            </div>
            <div v-for="item in items" :key="item.id || item.resourceId" class="items-row">
              <div class="col-name" :title="item.name">
                <span class="item-icon">{{ item.type === 'D' ? '📁' : '📄' }}</span>
                <span class="name-text">{{ item.name || '未命名' }}</span>
              </div>
              <div class="col-type">
                <span class="type-badge" :class="item.type === 'D' ? 'is-dir' : 'is-file'">
                  {{ item.type === 'D' ? '目录' : '文件' }}
                </span>
              </div>
              <div class="col-size">{{ fmtSize(item.size) }}</div>
              <div class="col-time" :title="fmtTime(item.updatedAt)">
                {{ fmtTime(item.updatedAt) }}
              </div>
              <div class="col-ops">
                <button
                  v-if="item.type === 'D'"
                  class="secondary small"
                  :disabled="busy"
                  @click="enterDir(item)"
                >
                  进入
                </button>
                <span v-else class="muted">—</span>
              </div>
            </div>
          </div>
        </div>
        <div v-else class="state">该目录下暂无内容</div>

        <p class="hint">
          分享内子项目前支持查看与进入目录；原版新模块未提供取消单个子项共享的独立接口，
          如需停止分享请返回「我的共享」取消整条共享。
        </p>
      </template>

      <footer>
        <button class="secondary small" :disabled="busy" @click="close">关闭</button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { openUrl } from '@tauri-apps/plugin-opener'
import {
  shareInfo,
  type PanShareItem,
} from '../services/disk-pan'
import {
  buildSharePageUrl,
  listMyShareChildren,
  normalizeResourceType,
  openSharePage,
  type DiskShareResourceItem,
} from '../services/disk-share-extra'

const props = defineProps<{
  open: boolean
  share: PanShareItem | null
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 刷新/分享信息可能变化时触发，T7 可据此刷新分享列表 */
  (
    e: 'changed',
    payload: { shareId: string; action: 'refresh' | 'copy-link' | 'open-page' },
  ): void
}>()

interface Crumb {
  id: string
  name: string
}

const items = ref<DiskShareResourceItem[]>([])
const crumbs = ref<Crumb[]>([])
const loading = ref(false)
const listError = ref('')
const notice = ref('')
const actionError = ref('')
const copying = ref(false)
const opening = ref(false)
let openSeq = 0

const shareId = computed(() => String(props.share?.id || '').trim())
const shareTitle = computed(() => String(props.share?.title || '').trim())
const shareType = computed<'D' | 'F'>(() =>
  normalizeResourceType(props.share?.resourceType, 'F'),
)
const shareWay = computed<1 | 2>(() => (props.share?.way === 1 ? 1 : 2))
const isShareValid = computed(() => {
  const s = props.share?.status
  return s === undefined || s === 0 || s === -2
})
const busy = computed(() => loading.value)
const actionBusy = computed(() => copying.value || opening.value)

function resetState() {
  openSeq++
  items.value = []
  crumbs.value = []
  loading.value = false
  listError.value = ''
  notice.value = ''
  actionError.value = ''
  copying.value = false
  opening.value = false
}

async function load() {
  const id = shareId.value
  if (!id) {
    items.value = []
    listError.value = '缺少分享信息'
    return
  }
  const seq = ++openSeq
  loading.value = true
  listError.value = ''
  try {
    let list: DiskShareResourceItem[]
    if (crumbs.value.length) {
      const cur = crumbs.value[crumbs.value.length - 1]!
      list = await listMyShareChildren(id, cur.id, 'D', shareWay.value)
    } else {
      try {
        list = await listMyShareChildren(id)
      } catch (err) {
        // 资源列表失败时，目录分享退化为直接列根目录
        if (shareType.value === 'D' && props.share?.resourceId) {
          list = await listMyShareChildren(
            id,
            String(props.share.resourceId),
            'D',
            shareWay.value,
          )
        } else {
          throw err
        }
      }
      if (!list.length && shareType.value === 'F' && props.share?.resourceId) {
        list = [
          {
            id: String(props.share.resourceId),
            resourceId: String(props.share.resourceId),
            name: props.share.title || '文件',
            title: props.share.title || '文件',
            type: 'F',
            resourceType: 'F',
          },
        ]
      }
    }
    if (seq !== openSeq) return
    items.value = list
  } catch (e: any) {
    if (seq !== openSeq) return
    items.value = []
    listError.value = '加载分享内子项失败：' + (e?.message || String(e))
  } finally {
    if (seq === openSeq) loading.value = false
  }
}

function refresh() {
  if (loading.value || actionBusy.value) return
  notice.value = ''
  actionError.value = ''
  void load().then(() => {
    if (!listError.value && shareId.value) {
      emit('changed', { shareId: shareId.value, action: 'refresh' })
    }
  })
}

function enterDir(item: DiskShareResourceItem) {
  if (item.type !== 'D' || loading.value) return
  const id = String(item.id || item.resourceId || '').trim()
  if (!id) return
  crumbs.value = [
    ...crumbs.value,
    { id, name: item.name || item.title || id },
  ]
  notice.value = ''
  actionError.value = ''
  void load()
}

function goUp() {
  if (!crumbs.value.length || loading.value) return
  crumbs.value = crumbs.value.slice(0, -1)
  notice.value = ''
  actionError.value = ''
  void load()
}

function gotoCrumb(index: number) {
  if (loading.value) return
  if (index < 0) crumbs.value = []
  else crumbs.value = crumbs.value.slice(0, index + 1)
  notice.value = ''
  actionError.value = ''
  void load()
}

async function resolveShareUrl(validate: boolean): Promise<{
  url: string
  password?: string
}> {
  const id = shareId.value
  if (!id) throw new Error('缺少分享 ID')
  const share = props.share as PanShareItem | null
  const fallbackPassword = share?.password
  if (validate) {
    const info = await openSharePage(id, fallbackPassword)
    return {
      url: info.url || share?.href || buildSharePageUrl(id),
      password: info.password || fallbackPassword,
    }
  }
  if (share?.href) {
    return { url: String(share.href), password: fallbackPassword }
  }
  try {
    const info = await shareInfo(id)
    if (info.href) {
      return {
        url: String(info.href),
        password: info.password || fallbackPassword,
      }
    }
  } catch {
    /* 详情接口失败时继续尝试 openSharePage */
  }
  const opened = await openSharePage(id, fallbackPassword)
  return {
    url: opened.url || buildSharePageUrl(id),
    password: opened.password || fallbackPassword,
  }
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    /* 尝试 execCommand 回退 */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

async function copyShareLink() {
  if (actionBusy.value || !shareId.value) return
  copying.value = true
  notice.value = ''
  actionError.value = ''
  try {
    const { url, password } = await resolveShareUrl(false)
    if (!url) throw new Error('服务端未返回链接地址')
    const text = password ? `${url} 提取码：${password}` : url
    const ok = await copyText(text)
    if (!ok) {
      notice.value = '复制失败，请手动复制：' + text
    } else {
      notice.value = password ? '链接及提取码已复制' : '链接已复制'
    }
    emit('changed', { shareId: shareId.value, action: 'copy-link' })
  } catch (e: any) {
    actionError.value = '复制链接失败：' + (e?.message || String(e))
  } finally {
    copying.value = false
  }
}

async function openShareInBrowser() {
  if (actionBusy.value || !shareId.value) return
  opening.value = true
  notice.value = ''
  actionError.value = ''
  try {
    const { url } = await resolveShareUrl(true)
    if (!url) throw new Error('服务端未返回分享页地址')
    await openUrl(url)
    notice.value = '已在系统浏览器打开分享页'
    emit('changed', { shareId: shareId.value, action: 'open-page' })
  } catch (e: any) {
    actionError.value = '打开分享页失败：' + (e?.message || String(e))
  } finally {
    opening.value = false
  }
}

function fmtSize(size?: number | null): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '-'
  if (size < 1024) return `${size} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = size
  let idx = -1
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`
}

function fmtTime(value?: number | string | null): string {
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
      const parsed = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T'))
      date = Number.isFinite(parsed) ? new Date(parsed) : null
    }
    if (!date) return raw
  }
  if (!date || Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

function close() {
  if (loading.value || actionBusy.value) return
  emit('update:open', false)
}

watch(
  () => [props.open, props.share?.id] as const,
  ([open]) => {
    if (!open) {
      resetState()
      return
    }
    resetState()
    void load()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  openSeq++
})
</script>

<style scoped>
.items-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.items-dialog {
  width: min(760px, 100%); max-height: min(88vh, 800px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.items-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.items-dialog h3 { font-size: 16px; font-weight: 600; flex: none; }
.subtitle {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.share-box {
  display: flex; flex-direction: column; gap: 5px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.share-name { font-weight: 600; word-break: break-all; line-height: 1.5; }
.share-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.share-link-line {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  font-size: 12px;
}
.link-preview {
  color: var(--text-muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  max-width: 100%;
}
.muted { color: var(--text-muted); font-size: 12px; }
.invalid-tag {
  padding: 0 6px; border-radius: 4px; font-size: 11px; line-height: 1.6;
  background: var(--danger-soft); color: var(--danger);
}
.type-badge {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.type-badge.is-dir {
  background: var(--primary-soft); color: var(--primary-soft-text);
}

.toolbar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 10px;
}
.crumbs {
  display: flex; align-items: center; gap: 4px; flex-wrap: wrap;
  min-width: 0; font-size: 12px;
}
.crumb-sep { color: var(--text-muted); }
.crumb-link {
  padding: 2px 4px; background: transparent; color: var(--primary-soft-text);
  border-radius: 4px; font-size: 12px;
}
.crumb-link:hover:not(:disabled) { background: var(--hover); }
.crumb-link:disabled { color: var(--text-muted); cursor: default; }
.toolbar-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }

.state { padding: 12px 0; color: var(--text-muted); }
.items-table-wrap {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow-x: auto;
}
.items-table { min-width: 560px; }
.items-row {
  display: grid;
  grid-template-columns: minmax(160px, 1.8fr) 72px 92px 150px 76px;
  align-items: center; gap: 10px;
  padding: 8px 12px;
}
.items-row + .items-row { border-top: 1px solid var(--divider); }
.items-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.items-row > div {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.col-name { display: flex; align-items: center; gap: 6px; }
.item-icon { flex: none; }
.name-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.col-ops { display: flex; justify-content: flex-end; gap: 6px; overflow: visible; }

.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.items-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.6; word-break: break-word;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.items-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text);
  font-size: 12px; line-height: 1.6; word-break: break-word;
}
.items-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 12px; border-top: 1px solid var(--divider);
}
.items-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
