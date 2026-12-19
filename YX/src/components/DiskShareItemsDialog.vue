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
            type="button"
            class="secondary small"
            :disabled="busy || loading"
            @click="goUp"
          >
            返回上级
          </button>
          <button
            type="button"
            class="secondary small"
            :disabled="busy || loading || !shareId"
            @click="refresh"
          >
            刷新
          </button>
          <button
            type="button"
            class="secondary small"
            :disabled="actionBusy || !shareId"
            @click="copyShareLink"
          >
            {{ copying ? '准备链接…' : '复制链接' }}
          </button>
          <button
            type="button"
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

      <div v-if="dirDownload" class="download-box">
        <div class="download-head">
          <span>目录下载：{{ dirDownload.name }}</span>
          <span class="muted">{{ dirDownloadStatusText }}</span>
        </div>
        <div
          v-if="dirDownloading"
          class="progress-track"
          role="progressbar"
          :aria-valuenow="dirDownloadPercent"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <div class="progress-fill" :style="{ width: dirDownloadPercent + '%' }" />
        </div>
        <div class="download-meta muted">
          <span v-if="dirDownload.phase !== 'scanning'">
            已完成 {{ dirDownload.done }} / {{ dirDownload.total }} 个文件
            <template v-if="dirDownload.failed">
              ，失败 {{ dirDownload.failed }} 个
            </template>
          </span>
          <span v-if="dirDownload.current" :title="dirDownload.current">
            当前：{{ dirDownload.current }}
          </span>
          <span v-if="dirDownload.folder" :title="dirDownload.folder">
            保存位置：下载目录/YX/{{ dirDownload.folder }}
          </span>
          <span v-if="dirDownload.error">{{ dirDownload.error }}</span>
        </div>
        <div class="download-actions">
          <button
            v-if="dirDownloading"
            type="button"
            class="secondary small"
            @click="cancelDirDownload"
          >
            取消下载
          </button>
          <button
            v-else-if="dirDownload.phase === 'done' && dirDownload.folder"
            type="button"
            class="secondary small"
            @click="openDownloadFolder"
          >
            打开文件夹
          </button>
          <button
            v-if="!dirDownloading"
            type="button"
            class="secondary small"
            @click="dismissDirDownload"
          >
            关闭提示
          </button>
        </div>
      </div>

      <div v-if="loading" class="state">加载中…</div>
      <div v-else-if="listError" class="items-error list-error" role="alert">
        <span>{{ listError }}</span>
        <button type="button" class="secondary small" :disabled="busy" @click="load">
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
                  type="button"
                  class="secondary small op-btn"
                  :disabled="opsLocked || !canDownload(item)"
                  :title="canDownload(item) ? '下载' : '该资源没有下载权限'"
                  @click.stop="downloadItem(item)"
                >
                  下载
                </button>
                <template v-if="item.type === 'D'">
                  <button
                    type="button"
                    class="secondary small op-btn"
                    :disabled="opsLocked"
                    title="进入目录查看"
                    @click.stop="enterDir(item)"
                  >
                    进入
                  </button>
                </template>
                <template v-else>
                  <button
                    type="button"
                    class="secondary small op-btn"
                    :disabled="opsLocked || !canPreview(item)"
                    :title="canPreview(item) ? '预览文件' : '该文件没有预览权限'"
                    @click.stop="previewItem(item)"
                  >
                    预览
                  </button>
                  <button
                    type="button"
                    class="secondary small op-btn"
                    :disabled="opsLocked || !canEdit(item)"
                    :title="canEdit(item) ? '在线编辑' : '该文件没有在线编辑权限'"
                    @click.stop="editItem(item)"
                  >
                    在线编辑
                  </button>
                </template>
                <button
                  type="button"
                  class="secondary small op-btn"
                  :disabled="opsLocked"
                  title="移动至其他目录"
                  @click.stop="openMove(item)"
                >
                  移动至
                </button>
                <button
                  type="button"
                  class="secondary small op-btn"
                  :disabled="opsLocked"
                  title="重命名"
                  @click.stop="openRename(item)"
                >
                  重命名
                </button>
              </div>
            </div>
          </div>
        </div>
        <div v-else class="state">该目录下暂无内容</div>

        <p class="hint">
          目录支持下载、进入查看、移动至、重命名；文件支持下载、预览、在线编辑、移动至、重命名。
          在线编辑/移动/重命名依赖服务端分享上下文权限，失败时会显示具体原因。
          原版新模块未提供取消单个子项共享的独立接口，如需停止分享请返回「我的共享」取消整条共享。
        </p>
      </template>

      <footer>
        <button type="button" class="secondary small" :disabled="busy" @click="close">
          关闭
        </button>
      </footer>
    </section>

    <!-- 重命名小弹窗 -->
    <div v-if="renameTarget" class="sub-mask" @click.self="cancelRename">
      <form class="sub-dialog" @submit.prevent="submitRename">
        <h4>重命名{{ renameTarget.type === 'D' ? '目录' : '文件' }}</h4>
        <p class="muted rename-old" :title="renameTarget.name">
          原名称：{{ renameTarget.name }}
        </p>
        <input
          ref="renameInputEl"
          v-model="renameValue"
          class="rename-input"
          type="text"
          maxlength="255"
          placeholder="请输入新名称"
          :disabled="renaming"
          @keydown.esc.stop="cancelRename"
        />
        <p v-if="renameError" class="items-error" role="alert">{{ renameError }}</p>
        <div class="sub-actions">
          <button
            type="button"
            class="secondary small"
            :disabled="renaming"
            @click="cancelRename"
          >
            取消
          </button>
          <button
            type="submit"
            class="small"
            :disabled="renaming || !renameValue.trim()"
          >
            {{ renaming ? '保存中…' : '保存' }}
          </button>
        </div>
      </form>
    </div>

    <!-- 移动至目标目录 -->
    <DiskShareMoveDialog
      v-model:open="moveOpen"
      :share-id="shareId"
      :item="moveTarget"
      :root-id="moveRoot.id"
      :root-name="moveRoot.name"
      :list-way="moveRoot.way"
      :current-parent-id="currentParentId"
      @moved="onMoved"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { authService } from '../services/auth'
import {
  normalizeDiskName,
  sharedDownloadUrl,
  sharedPreviewUrl,
  shareInfo,
  type PanShareItem,
} from '../services/disk-pan'
import {
  buildSharePageUrl,
  listMyShareChildren,
  normalizeResourceType,
  openSharePage,
  renameShareItem,
  shareItemEditUrl,
  type DiskShareResourceItem,
} from '../services/disk-share-extra'
import { downloadDiskTree } from '../services/disk-download'
import DiskShareMoveDialog from './DiskShareMoveDialog.vue'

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

interface ShareItemRef {
  id: string
  name: string
  type: 'D' | 'F'
}

interface DirDownloadState {
  name: string
  phase: 'scanning' | 'downloading' | 'done' | 'failed' | 'cancelled'
  done: number
  total: number
  current: string
  failed: number
  folder: string
  error: string
}

const items = ref<DiskShareResourceItem[]>([])
const crumbs = ref<Crumb[]>([])
const loading = ref(false)
const listError = ref('')
const notice = ref('')
const actionError = ref('')
const copying = ref(false)
const opening = ref(false)
const rowBusy = ref('')
const renaming = ref(false)
const renameTarget = ref<ShareItemRef | null>(null)
const renameValue = ref('')
const renameError = ref('')
const renameInputEl = ref<HTMLInputElement | null>(null)
const moveOpen = ref(false)
const moveTarget = ref<ShareItemRef | null>(null)
const dirDownload = ref<DirDownloadState | null>(null)
let dirDownloadController: AbortController | null = null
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
const dirDownloading = computed(() => {
  const phase = dirDownload.value?.phase
  return phase === 'scanning' || phase === 'downloading'
})
const actionBusy = computed(
  () =>
    copying.value ||
    opening.value ||
    renaming.value ||
    !!rowBusy.value ||
    dirDownloading.value,
)
const busy = computed(() => loading.value || actionBusy.value)
const opsLocked = computed(() => busy.value || !isShareValid.value)

const dirDownloadPercent = computed(() => {
  const d = dirDownload.value
  if (!d) return 0
  if (d.phase === 'done') return 100
  if (!d.total) return 0
  return Math.max(0, Math.min(100, Math.round((d.done / d.total) * 100)))
})

const dirDownloadStatusText = computed(() => {
  const d = dirDownload.value
  if (!d) return ''
  if (d.phase === 'scanning') return '正在扫描目录…'
  if (d.phase === 'downloading') return `正在下载 ${d.done} / ${d.total} 个文件`
  if (d.phase === 'done') return '下载完成'
  if (d.phase === 'cancelled') return '已取消'
  return '下载失败'
})

const moveRoot = computed<{ id: string; name: string; way: 1 | 2 }>(() => {
  if (shareType.value === 'D') {
    const rid = String(props.share?.resourceId || '').trim()
    if (rid) {
      return {
        id: rid,
        name: shareTitle.value || '分享根目录',
        way: shareWay.value,
      }
    }
  }
  // 文件分享没有目录树根，退回到个人盘根选择目标目录
  const uid = String(authService.getCurrentUserId() || '').trim()
  return { id: uid, name: '个人盘', way: 1 }
})

const currentParentId = computed(() => {
  if (crumbs.value.length) {
    return crumbs.value[crumbs.value.length - 1]!.id
  }
  return shareType.value === 'D'
    ? String(props.share?.resourceId || '').trim()
    : ''
})

function errText(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : ''
  return String(raw || '操作失败').replace(/https?:\/\/[^\s)]+/g, '[请求地址]')
}

function canDownload(item: DiskShareResourceItem): boolean {
  return item.permissions?.downloadable !== false
}

function canPreview(item: DiskShareResourceItem): boolean {
  return item.permissions?.previewable !== false
}

function canEdit(item: DiskShareResourceItem): boolean {
  return item.permissions?.onlineEditable !== false
}

function itemRef(item: DiskShareResourceItem): ShareItemRef | null {
  const id = String(item.id || item.resourceId || '').trim()
  if (!id) return null
  return {
    id,
    name: String(item.name || item.title || id),
    type: item.type === 'D' ? 'D' : 'F',
  }
}

function resetState() {
  openSeq++
  dirDownloadController?.abort()
  dirDownloadController = null
  items.value = []
  crumbs.value = []
  loading.value = false
  listError.value = ''
  notice.value = ''
  actionError.value = ''
  copying.value = false
  opening.value = false
  rowBusy.value = ''
  renaming.value = false
  renameTarget.value = null
  renameValue.value = ''
  renameError.value = ''
  moveOpen.value = false
  moveTarget.value = null
  dirDownload.value = null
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
    listError.value = '加载分享内子项失败：' + errText(e)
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

async function afterMutation(message: string) {
  notice.value = message
  actionError.value = ''
  await load()
  if (shareId.value) {
    emit('changed', { shareId: shareId.value, action: 'refresh' })
  }
}

function enterDir(item: DiskShareResourceItem) {
  if (item.type !== 'D' || loading.value || actionBusy.value) return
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
  if (!crumbs.value.length || loading.value || actionBusy.value) return
  crumbs.value = crumbs.value.slice(0, -1)
  notice.value = ''
  actionError.value = ''
  void load()
}

function gotoCrumb(index: number) {
  if (loading.value || actionBusy.value) return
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
    actionError.value = '复制链接失败：' + errText(e)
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
    actionError.value = '打开分享页失败：' + errText(e)
  } finally {
    opening.value = false
  }
}

async function downloadItem(item: DiskShareResourceItem) {
  if (busy.value) return
  if (!isShareValid.value) {
    actionError.value = '该分享已过期或失效，无法下载'
    return
  }
  if (!canDownload(item)) {
    actionError.value = '该资源没有下载权限'
    return
  }
  const target = itemRef(item)
  if (!target) {
    actionError.value = '缺少资源 ID'
    return
  }
  const id = shareId.value
  if (!id) {
    actionError.value = '缺少分享 ID'
    return
  }
  notice.value = ''
  actionError.value = ''
  if (target.type === 'D') {
    await startDirDownload(target)
    return
  }
  rowBusy.value = `download:${target.id}`
  try {
    const url = await sharedDownloadUrl(target.id, id)
    if (!url) throw new Error('服务端未返回下载地址')
    await openUrl(url)
    notice.value = `已开始下载「${target.name}」`
  } catch (e: any) {
    actionError.value = '下载失败：' + errText(e)
  } finally {
    rowBusy.value = ''
  }
}

async function previewItem(item: DiskShareResourceItem) {
  if (busy.value) return
  if (!isShareValid.value) {
    actionError.value = '该分享已过期或失效，无法预览'
    return
  }
  if (!canPreview(item)) {
    actionError.value = '该文件没有预览权限'
    return
  }
  const target = itemRef(item)
  if (!target || target.type === 'D') return
  const id = shareId.value
  if (!id) {
    actionError.value = '缺少分享 ID'
    return
  }
  notice.value = ''
  actionError.value = ''
  rowBusy.value = `preview:${target.id}`
  try {
    const url = await sharedPreviewUrl(target.id, id)
    if (!url) throw new Error('服务端未返回预览地址')
    await openUrl(url)
    notice.value = `已打开预览「${target.name}」`
  } catch (e: any) {
    actionError.value = '预览失败：' + errText(e)
  } finally {
    rowBusy.value = ''
  }
}

async function editItem(item: DiskShareResourceItem) {
  if (busy.value) return
  if (!isShareValid.value) {
    actionError.value = '该分享已过期或失效，无法在线编辑'
    return
  }
  if (!canEdit(item)) {
    actionError.value = '该文件没有在线编辑权限'
    return
  }
  const target = itemRef(item)
  if (!target || target.type === 'D') return
  const id = shareId.value
  if (!id) {
    actionError.value = '缺少分享 ID'
    return
  }
  notice.value = ''
  actionError.value = ''
  rowBusy.value = `edit:${target.id}`
  let url = ''
  try {
    url = await shareItemEditUrl(id, target.id)
  } catch (e: any) {
    actionError.value = '获取在线编辑地址失败：' + errText(e)
    rowBusy.value = ''
    return
  }
  try {
    await openUrl(url)
    notice.value = `已打开在线编辑「${target.name}」`
    emit('changed', { shareId: id, action: 'refresh' })
  } catch (e: any) {
    actionError.value = '打开在线编辑失败：' + errText(e)
  } finally {
    rowBusy.value = ''
  }
}

function openRename(item: DiskShareResourceItem) {
  if (busy.value) return
  if (!isShareValid.value) {
    actionError.value = '该分享已过期或失效，无法重命名'
    return
  }
  const target = itemRef(item)
  if (!target) {
    actionError.value = '缺少资源 ID'
    return
  }
  notice.value = ''
  actionError.value = ''
  renameError.value = ''
  renameTarget.value = target
  renameValue.value = target.name
  void nextTick(() => {
    renameInputEl.value?.focus()
    renameInputEl.value?.select()
  })
}

function cancelRename() {
  if (renaming.value) return
  renameTarget.value = null
  renameValue.value = ''
  renameError.value = ''
}

async function submitRename() {
  const target = renameTarget.value
  if (!target || renaming.value) return
  const id = shareId.value
  if (!id) {
    renameError.value = '缺少分享 ID'
    return
  }
  if (!isShareValid.value) {
    renameError.value = '该分享已过期或失效，无法重命名'
    return
  }
  let nextName = ''
  try {
    nextName = normalizeDiskName(renameValue.value)
  } catch (e: any) {
    renameError.value = errText(e)
    return
  }
  if (nextName === target.name.trim()) {
    renameError.value = '新名称与原名称相同'
    return
  }
  renameError.value = ''
  renaming.value = true
  try {
    await renameShareItem(id, target, nextName)
    const oldName = target.name
    renameTarget.value = null
    renameValue.value = ''
    await afterMutation(`已将「${oldName}」重命名为「${nextName}」`)
  } catch (e: any) {
    renameError.value = errText(e)
  } finally {
    renaming.value = false
  }
}

function openMove(item: DiskShareResourceItem) {
  if (busy.value) return
  if (!isShareValid.value) {
    actionError.value = '该分享已过期或失效，无法移动'
    return
  }
  const target = itemRef(item)
  if (!target) {
    actionError.value = '缺少资源 ID'
    return
  }
  notice.value = ''
  actionError.value = ''
  moveTarget.value = target
  moveOpen.value = true
}

function onMoved(payload: {
  shareId: string
  targetId: string
  targetName: string
}) {
  moveOpen.value = false
  const name = moveTarget.value?.name || ''
  void afterMutation(`已移动「${name}」到「${payload.targetName}」`)
}

async function startDirDownload(target: ShareItemRef) {
  if (dirDownloadController) {
    actionError.value = '已有目录正在下载，请等待完成或先取消'
    return
  }
  const id = shareId.value
  if (!id) {
    actionError.value = '缺少分享 ID'
    return
  }
  notice.value = ''
  actionError.value = ''
  dirDownload.value = {
    name: target.name,
    phase: 'scanning',
    done: 0,
    total: 0,
    current: '',
    failed: 0,
    folder: '',
    error: '',
  }
  const state = dirDownload.value
  const controller = new AbortController()
  dirDownloadController = controller
  try {
    const result = await downloadDiskTree(
      { id: target.id, name: target.name },
      {
        shareId: id,
        signal: controller.signal,
        onFound: (total) => {
          state.phase = 'downloading'
          state.total = total
        },
        onProgress: (progress) => {
          state.done = progress.done
          state.current = progress.current
          state.failed = progress.failed
        },
      },
    )
    state.folder = result.folder
    state.done = result.files
    state.failed = result.failed.length
    state.current = ''
    if (result.failed.length && !result.files) {
      state.phase = 'failed'
      state.error = result.failed[0]!.error
      actionError.value = '目录下载失败：' + result.failed[0]!.error
    } else {
      state.phase = 'done'
      const failText = result.failed.length
        ? `，失败 ${result.failed.length} 个`
        : ''
      notice.value = `目录「${target.name}」下载完成：成功 ${result.files} 个文件${failText}`
      if (result.failed.length) {
        const brief = result.failed
          .slice(0, 3)
          .map((f) => `${f.name}（${f.error}）`)
          .join('；')
        actionError.value = `部分文件下载失败：${brief}${
          result.failed.length > 3 ? ' 等' : ''
        }`
      }
    }
  } catch (e: any) {
    const message = errText(e)
    if (
      controller.signal.aborted ||
      message.includes('下载已取消') ||
      message.includes('账号已切换')
    ) {
      state.phase = 'cancelled'
      notice.value = `已取消下载目录「${target.name}」`
    } else {
      state.phase = 'failed'
      state.error = message
      actionError.value = '目录下载失败：' + message
    }
  } finally {
    if (dirDownloadController === controller) {
      dirDownloadController = null
    }
  }
}

function cancelDirDownload() {
  dirDownloadController?.abort()
}

function dismissDirDownload() {
  if (dirDownloading.value) return
  dirDownload.value = null
}

async function openDownloadFolder() {
  const folder = dirDownload.value?.folder
  if (!folder) return
  actionError.value = ''
  try {
    await invoke('download_open_folder', { subdir: folder })
  } catch (e: any) {
    actionError.value = '打开下载目录失败：' + errText(e)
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
  if (busy.value) return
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
  dirDownloadController?.abort()
  dirDownloadController = null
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
  width: min(960px, 100%); max-height: min(88vh, 840px); overflow-y: auto;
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
.items-table { min-width: 820px; }
.items-row {
  display: grid;
  grid-template-columns: minmax(150px, 1.5fr) 60px 84px 140px minmax(320px, 1.9fr);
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
.col-ops {
  display: flex; justify-content: flex-end; align-items: center;
  flex-wrap: wrap; gap: 4px 6px;
  overflow: visible; white-space: normal;
}
.items-row .small.op-btn { padding: 3px 8px; font-size: 12px; }

.download-box {
  display: flex; flex-direction: column; gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--divider); border-radius: 8px;
  background: var(--bg-subtle);
}
.download-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  font-weight: 600;
}
.download-meta {
  display: flex; flex-direction: column; gap: 2px;
  word-break: break-all;
}
.download-actions { display: flex; justify-content: flex-end; gap: 8px; }
.progress-track {
  height: 8px; border-radius: 999px;
  background: var(--surface-2); overflow: hidden;
}
.progress-fill {
  height: 100%; border-radius: 999px;
  background: var(--primary); transition: width 0.2s;
}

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

.sub-mask {
  position: fixed; inset: 0; z-index: 70;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.sub-dialog {
  width: min(420px, 100%);
  padding: 18px 20px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 12px;
  font-size: 13px;
}
.sub-dialog h4 { font-size: 15px; font-weight: 600; }
.rename-old {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.rename-input {
  width: 100%; padding: 8px 10px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface); color: var(--text);
  font-size: 13px; outline: none;
}
.rename-input:focus { border-color: var(--primary); }
.rename-input:disabled { opacity: 0.65; }
.sub-actions { display: flex; justify-content: flex-end; gap: 8px; }
.sub-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
