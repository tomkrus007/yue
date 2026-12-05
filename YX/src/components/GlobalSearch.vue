<template>
  <Teleport to="body">
    <div v-if="open" class="gs-backdrop" @mousedown.self="close">
      <div ref="panelEl" class="gs-panel" role="dialog" aria-label="全局搜索">
        <div class="gs-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m16 16 4.2 4.2" />
          </svg>
          <input
            ref="inputEl"
            v-model="keyword"
            type="search"
            placeholder="搜索消息、邮件、日程、云盘、联系人"
            aria-label="搜索"
          />
          <span v-if="loading" class="gs-loading">搜索中…</span>
          <button type="button" class="gs-esc" aria-label="关闭搜索" @click="close" title="关闭"><AppIcon name="close" /></button>
        </div>

        <div class="gs-body">
          <p v-if="!kw" class="gs-empty">
            输入关键词搜索聊天记录、会话、联系人、企业通讯录、邮件、日程、云盘、共享、待办、应用和收藏
            <span>本地数据不出本机 · ⌘K 或左侧搜索按钮打开 · ↑↓ 选择 · Enter 打开</span>
          </p>
          <template v-else>
            <section v-for="group in groups" :key="group.id" class="gs-group">
              <h4>{{ group.label }}</h4>
              <button
                v-for="(item, index) in group.items"
                :key="item.key"
                :class="['gs-item', { on: activeIndex === group.start + index }]"
                @click="choose(item)"
                @mousemove="activeIndex = group.start + index"
              >
                <ContactAvatar
                  v-if="item.avatarId"
                  class="gs-avatar"
                  :id="item.avatarId"
                  :type="item.avatarType"
                  :name="item.title"
                />
                <span v-else class="gs-source-icon">{{ item.icon || fallbackIcon(group.id) }}</span>
                <span class="gs-main">
                  <span class="gs-title-row">
                    <span class="gs-title">{{ item.title }}</span>
                    <span v-if="item.sub" class="gs-sub">{{ item.sub }}</span>
                    <span v-if="item.time" class="gs-time">{{ formatTime(item.time) }}</span>
                  </span>
                  <span v-if="item.snippet" class="gs-snippet">
                    <template v-if="highlight(item.snippet).hit">
                      {{ highlight(item.snippet).before }}<mark>{{ highlight(item.snippet).hit }}</mark>{{ highlight(item.snippet).after }}
                    </template>
                    <template v-else>{{ highlight(item.snippet).before }}</template>
                  </span>
                </span>
              </button>
            </section>

            <p v-if="!groups.length && !loading" class="gs-empty">
              没有找到匹配内容
              <span>换个关键词试试；离线时只能搜到本地已缓存的数据</span>
            </p>
          </template>

          <div class="gs-history">
            <template v-if="im.historyBackfill.running">
              <p class="gs-history-title">正在拉取全部历史：{{ im.historyBackfill.done }}/{{ im.historyBackfill.total }} 个会话</p>
              <p v-if="scanned" class="gs-history-note">当前会话已扫描 {{ scanned }} 条，边拉取边建立索引。</p>
              <div class="gs-history-actions">
                <button class="secondary gs-small" @click="im.cancelBackfillAllHistory()">取消拉取</button>
              </div>
            </template>
            <template v-else-if="confirmOpen">
              <p class="gs-history-title">拉取全部历史后重新搜索</p>
              <ul class="gs-history-cost">
                <li>逐会话向服务端翻页，一次拉取几百到上千个请求，可能要几分钟。</li>
                <li>历史消息会写入本地数据库并建立索引，占用额外的磁盘和内存。</li>
                <li>过程中可以随时取消，已拉取的部分会保留并参与搜索。</li>
              </ul>
              <div class="gs-history-actions">
                <button class="secondary gs-small" @click="confirmOpen = false">取消</button>
                <button class="gs-small" @click="startBackfill">开始拉取</button>
              </div>
            </template>
            <template v-else-if="backfilled">
              <p class="gs-history-title">
                {{ im.historyBackfill.cancelled
                  ? '已取消拉取，已拉到的部分已参与搜索'
                  : (kw && messageCount ? '已拉取全部历史' : '已拉取全部历史，仍未找到匹配') }}
              </p>
              <p v-if="im.historyBackfill.failed || (!im.historyBackfill.cancelled && !(kw && messageCount))" class="gs-history-note">
                <template v-if="im.historyBackfill.failed">
                  有 {{ im.historyBackfill.failed }} 个会话拉取失败，可以再试一次。
                </template>
                <template v-else>
                  这条消息可能不在服务端历史里，例如已被撤回或超出服务端保留范围。
                </template>
              </p>
              <div class="gs-history-actions">
                <button class="secondary gs-small" @click="startBackfill">再拉一次</button>
              </div>
            </template>
            <template v-else>
              <p class="gs-history-title">
                {{ kw && !messageCount ? '本地已加载的记录里没有匹配' : '拉取全部历史' }}
              </p>
              <p class="gs-history-note">可以拉取服务端全部历史后再搜索。只补未完成的会话，已拉取的部分不会重复。</p>
              <div class="gs-history-actions">
                <button class="secondary gs-small" @click="confirmOpen = true">拉取全部历史</button>
              </div>
            </template>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { useImStore } from '../stores/im'
import { useFavoritesStore } from '../stores/favorites'
import {
  createSearchSources,
  type SearchItem,
} from '../services/global-search'
import ContactAvatar from './ContactAvatar.vue'

interface Snippet {
  before: string
  hit: string
  after: string
}

interface Group {
  id: string
  label: string
  start: number
  items: SearchItem[]
}

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{
  'update:open': [value: boolean]
  open: [item: SearchItem]
}>()

const im = useImStore()
const favorites = useFavoritesStore()
const sources = createSearchSources({ im, favorites })
const keyword = ref('')
const results = ref<Record<string, SearchItem[]>>({})
const pending = ref(0)
const loading = ref(false)
const activeIndex = ref(0)
const confirmOpen = ref(false)
/** 本次面板会话里是否已经跑过一次全量拉取（用于区分“没搜过”和“搜过还是没有”）。 */
const backfilled = ref(false)
const inputEl = ref<HTMLInputElement | null>(null)
const panelEl = ref<HTMLElement | null>(null)

let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0
let controller: AbortController | null = null

const kw = computed(() => keyword.value.trim().toLowerCase())

const groups = computed<Group[]>(() => {
  let start = 0
  const list: Group[] = []
  for (const source of sources) {
    const items = results.value[source.id] || []
    if (!items.length) continue
    list.push({ id: source.id, label: source.label, start, items })
    start += items.length
  }
  return list
})

const items = computed(() => groups.value.flatMap((group) => group.items))
const messageCount = computed(() => (results.value.message || []).length)

/** 当前正在扫描的会话进度（historyProgress 是单会话粒度）。 */
const scanned = computed(() => {
  const active = Object.values(im.historyProgress).find(progress => progress.running)
  return active?.scanned || 0
})

watch(
  () => props.open,
  async (open) => {
    if (!open) {
      window.removeEventListener('keydown', onKeydown)
      if (timer) clearTimeout(timer)
      controller?.abort()
      return
    }
    window.addEventListener('keydown', onKeydown)
    keyword.value = ''
    results.value = {}
    pending.value = 0
    loading.value = false
    activeIndex.value = 0
    confirmOpen.value = false
    backfilled.value = false
    if (!favorites.complete && !favorites.loading) void favorites.sync().catch(() => {})
    await nextTick()
    inputEl.value?.focus()
  },
  { immediate: true },
)

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  controller?.abort()
})

watch(keyword, () => {
  if (timer) clearTimeout(timer)
  activeIndex.value = 0
  confirmOpen.value = false
  const text = keyword.value.trim()
  if (!text) {
    seq++
    controller?.abort()
    results.value = {}
    pending.value = 0
    loading.value = false
    return
  }
  loading.value = true
  timer = setTimeout(() => void runSearch(text), 180)
})

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('搜索超时')), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * 并行跑所有数据源：先到先显示，单源失败或超时只清空该分组；
 * 换关键词时旧请求通过序号作废，不会覆盖新结果。
 */
async function runSearch(text: string): Promise<void> {
  const run = ++seq
  controller?.abort()
  const current = new AbortController()
  controller = current
  results.value = {}
  pending.value = sources.length
  loading.value = true
  activeIndex.value = 0

  const jobs = sources.map(async (source) => {
    try {
      const found = await withTimeout(source.search(text), source.timeout ?? 1200)
      if (current.signal.aborted || run !== seq) return
      results.value = { ...results.value, [source.id]: found.slice(0, source.limit) }
    } catch {
      if (current.signal.aborted || run !== seq) return
      results.value = { ...results.value, [source.id]: [] }
    } finally {
      if (run === seq) {
        pending.value = Math.max(0, pending.value - 1)
        if (!pending.value) loading.value = false
      }
    }
  })
  await Promise.allSettled(jobs)
  if (run === seq) loading.value = false
}

function startBackfill(): void {
  confirmOpen.value = false
  backfilled.value = true
  const text = keyword.value.trim()
  void im.backfillAllHistory().finally(() => {
    if (keyword.value.trim() === text) void runSearch(text)
  })
}

watch(activeIndex, async () => {
  await nextTick()
  panelEl.value?.querySelector('.gs-item.on')?.scrollIntoView({ block: 'nearest' })
})

function onKeydown(event: KeyboardEvent): void {
  // 输入法用上下键翻候选时不要抢按键
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    return
  }
  // 焦点在按钮上时，Enter/方向键留给按钮自身处理
  if (event.target instanceof HTMLElement && event.target.tagName === 'BUTTON') return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    move(event.key === 'ArrowDown' ? 1 : -1)
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    choose(items.value[activeIndex.value])
  }
}

function move(step: number): void {
  const total = items.value.length
  if (!total) return
  activeIndex.value = (activeIndex.value + step + total) % total
}

function choose(item: SearchItem | undefined): void {
  if (!item) return
  close()
  emit('open', item)
}

function close(): void {
  emit('update:open', false)
}

function fallbackIcon(source: string): string {
  switch (source) {
    case 'mail': return '✉'
    case 'calendar': return '📅'
    case 'share': return '🔗'
    case 'todo': return '✓'
    case 'app': return '🧩'
    case 'favorite': return '★'
    default: return '•'
  }
}

function highlight(text: string): Snippet {
  const words = keyword.value.trim().split(/\s+/).filter(Boolean)
  const lower = text.toLowerCase()
  for (const word of words) {
    const index = lower.indexOf(word.toLowerCase())
    if (index < 0) continue
    const start = Math.max(0, index - 24)
    const end = Math.min(text.length, index + word.length + 48)
    return {
      before: (start > 0 ? '…' : '') + text.slice(start, index),
      hit: text.slice(index, index + word.length),
      after: text.slice(index + word.length, end) + (end < text.length ? '…' : ''),
    }
  }
  return { before: text.length > 72 ? text.slice(0, 72) + '…' : text, hit: '', after: '' }
}

function formatTime(timestamp: number): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  return sameDay
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}
</script>

<style scoped>
.gs-backdrop {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 12vh 16px 16px;
  background: rgba(0, 0, 0, 0.32);
  backdrop-filter: blur(2px);
}
.gs-panel {
  width: min(640px, 100%);
  max-height: 72vh;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-2);
  overflow: hidden;
}
.gs-search {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.gs-search svg {
  width: 17px;
  height: 17px;
  color: var(--text-muted);
  flex-shrink: 0;
}
.gs-search input {
  flex: 1;
  min-width: 0;
  height: 30px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 14px;
}
.gs-search kbd,
.gs-esc {
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  color: var(--text-muted);
  font-size: 11px;
  font-family: inherit;
}
.gs-esc {
  background: transparent;
  line-height: 1.5;
}
.gs-esc:hover { background: var(--hover); color: var(--text); }
.gs-loading { color: var(--text-muted); font-size: 11px; flex-shrink: 0; }
.gs-body { overflow-y: auto; padding: 6px; }
.gs-group h4 {
  margin: 6px 8px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}
.gs-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  color: var(--text);
}
.gs-item.on { background: var(--selected); }
.gs-item:hover { background: var(--hover); }
.gs-item.on:hover { background: var(--selected); }
.gs-avatar { width: 32px; height: 32px; flex-shrink: 0; font-size: 13px; }
.gs-source-icon {
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: var(--surface-2);
  font-size: 17px;
  line-height: 1;
}
.gs-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }
.gs-title-row { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.gs-title {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 70%;
}
.gs-sub {
  color: var(--text-muted);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gs-time { margin-left: auto; color: var(--text-muted); font-size: 11px; flex-shrink: 0; }
.gs-snippet {
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gs-snippet mark {
  background: rgba(255, 193, 7, 0.35);
  color: var(--text);
  border-radius: 2px;
  padding: 0 1px;
}
.gs-empty {
  margin: 0;
  padding: 26px 18px;
  color: var(--text-muted);
  font-size: 12px;
  text-align: center;
}
.gs-history {
  margin: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-2);
}
.gs-history-title { margin: 0; font-size: 12px; font-weight: 600; }
.gs-history-note {
  margin: 6px 0 0;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.5;
}
.gs-history-cost {
  margin: 8px 0 0;
  padding-left: 18px;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.6;
}
.gs-history-actions {
  margin-top: 10px;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.gs-small { padding: 4px 10px; font-size: 12px; }
.gs-empty span { display: block; margin-top: 6px; font-size: 11px; opacity: 0.75; }
</style>
