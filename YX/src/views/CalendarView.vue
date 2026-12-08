<template>
  <div class="calendar-layout">
    <SideNav active="calendar" />

    <main class="calendar-main">
      <header class="cal-header" data-tauri-drag-region="deep">
        <div class="cal-title">
          <h3>{{ monthLabel }}</h3>
          <span v-if="syncing" class="sync">同步中…</span>
          <span v-else-if="lastSync" class="sync">已同步 {{ lastSync }}</span>
        </div>
        <select
          v-if="collections.length > 1"
          v-model="collection"
          class="cal-select"
          title="选择日历"
          @change="onCollectionChange"
        >
          <option v-for="item in collections" :key="item.href" :value="item.href">
            {{ item.display }}（{{ item.events }}）
          </option>
        </select>
        <span class="spacer"></span>
        <span class="mode-switch">
          <button :class="{ on: mode === 'month' }" @click="setMode('month')">月</button>
          <button :class="{ on: mode === 'week' }" @click="setMode('week')">周</button>
        </span>
        <button class="ghost" :title="mode === 'month' ? '上个月' : '上一周'" @click="shiftMonth(-1)">‹</button>
        <button class="ghost" @click="goToday">今天</button>
        <button class="ghost" :title="mode === 'month' ? '下个月' : '下一周'" @click="shiftMonth(1)">›</button>
        <button class="ghost" :disabled="syncing || !account" @click="refresh(true)">刷新</button>
      </header>

      <p v-if="error" class="banner error">{{ error }}</p>
      <p v-else-if="notice" class="banner notice">{{ notice }}</p>
      <p v-else-if="!account" class="banner">
        请先在「邮件 → 设置」里绑定邮箱账号；日历复用同一账号与本地邮箱凭据。
      </p>

      <div class="week-head">
        <span v-for="label in weekLabels" :key="label">{{ label }}</span>
      </div>
      <div
        ref="gridRef"
        class="month-grid"
        :class="{ week: mode === 'week' }"
        :style="mode === 'month' ? { gridTemplateRows: `repeat(${monthRows}, minmax(0, 1fr))` } : undefined"
      >
        <div
          v-for="cell in cells"
          :key="cell.key"
          class="day"
          :class="{ dim: !cell.inMonth, today: cell.isToday, weekend: cell.weekend }"
          @contextmenu.prevent="openDayMenu($event, cell.date)"
        >
          <div class="day-head">
            <span class="day-num" :title="`${cell.label}（右键新建日程）`">{{ cell.day }}</span>
            <button
              v-if="extraCount(cell)"
              class="more"
              :title="`还有 ${extraCount(cell)} 项：${cell.events.slice(shownEvents(cell).length).map((item) => item.summary).join('、')}`"
              @click.stop="openDayList($event, cell)"
              @contextmenu.prevent.stop
            >
              +{{ extraCount(cell) }}
            </button>
          </div>
          <button
            v-for="event in shownEvents(cell)"
            :key="`${event.href}-${event.startAt}`"
            class="event-chip"
            :class="{ allday: event.allDay, declined: event.status === 'CANCELLED' }"
            :title="`${event.summary}${event.location ? ' @ ' + event.location : ''}`"
            @click.stop="select(event)"
            @contextmenu.prevent.stop
          >
            <span class="chip-time">{{ event.allDay ? '全天' : shortTime(event.startAt) }}</span>
            {{ event.summary }}
          </button>
        </div>
      </div>

      <p v-if="account && !syncing && !events.length" class="hint">
        本月没有日程。在某天单元格上右键可新建；「刷新」会从网页版拉取最新数据。
      </p>
    </main>

    <aside v-if="selected" class="detail">
      <header class="detail-head">
        <h4>{{ selected.summary }}</h4>
        <button class="icon-btn" title="关闭" @click="selected = null" aria-label="关闭"><AppIcon name="close" /></button>
      </header>
      <div class="detail-body">
        <p class="when">{{ fullRange(selected) }}</p>
        <p v-if="selected.location" class="line">📍 {{ selected.location }}</p>
        <p v-if="selected.organizer" class="line">组织者：{{ selected.organizer }}</p>
        <p v-if="selected.rrule" class="line warn">循环日程 · 编辑会应用到整个系列</p>
        <p v-if="selected.status === 'CANCELLED'" class="line warn">该日程已被组织者取消</p>
        <p v-if="selected.description" class="desc">{{ selected.description }}</p>
        <div v-if="selected.attendees.length" class="attendees">
          <div v-for="person in selected.attendees" :key="person.email" class="attendee">
            <span class="who">{{ person.name || person.email }}</span>
            <span class="state">{{ partstatLabel(person.partstat) }}</span>
          </div>
        </div>

        <p v-if="!isOrganizer" class="forward-hint">
          这是别人发来的日程。接受或拒绝会用邮件回复组织者（下方按钮）；需要把会议转给别人时用「转发」。
        </p>
      </div>
      <footer class="detail-foot">
        <p v-if="canCancel" class="foot-hint">撤销会通知 {{ cancelTargets }} 位参会人</p>
        <p
          v-else-if="isOrganizer && selected.status !== 'CANCELLED' && selected.attendees.length"
          class="foot-hint"
        >
          删除不会通知参会人，取消会议请用「撤销会议」
        </p>
        <button class="ghost" @click="openForward">转发</button>
        <button
          v-if="isOrganizer && selected.status !== 'CANCELLED'"
          class="ghost"
          @click="openEdit(selected)"
        >
          编辑
        </button>
        <template v-if="canRespond">
          <button class="ghost" :disabled="Boolean(responding)" @click="respond('ACCEPTED')">
            {{ responding === 'ACCEPTED' ? '回复中…' : '接受' }}
          </button>
          <button class="danger outline" :disabled="Boolean(responding)" @click="respond('DECLINED')">
            {{ responding === 'DECLINED' ? '回复中…' : '拒绝' }}
          </button>
        </template>
        <button v-if="canCancel" class="danger outline" :disabled="cancelling" @click="cancelSelected">
          {{ cancelling ? '撤销中…' : cancelArmed ? '确认撤销会议' : '撤销会议' }}
        </button>
        <button class="danger" @click="removeSelected">
          {{ deleteArmed ? '确认删除' : '删除' }}
        </button>
      </footer>
    </aside>

    <div v-if="form.open" class="mask" @click.self="closeForm">
      <form class="dialog" @submit.prevent="save">
        <h3>{{ form.editingHref ? '编辑日程' : '新建日程' }}</h3>
        <label>主题</label>
        <input v-model="form.summary" autofocus placeholder="会议主题" />
        <label class="check">
          <input v-model="form.allDay" type="checkbox" />
          全天
        </label>
        <div class="grid-2">
          <div>
            <label>日期</label>
            <input v-model="form.date" type="date" />
          </div>
          <div v-if="!form.allDay" class="times">
            <div>
              <label>开始</label>
              <input v-model="form.startTime" type="time" />
            </div>
            <div>
              <label>结束</label>
              <input v-model="form.endTime" type="time" />
            </div>
          </div>
        </div>
        <label>地点</label>
        <input v-model="form.location" placeholder="会议室 / 线上" />
        <label>说明</label>
        <textarea v-model="form.description" rows="3"></textarea>
        <label>参会人</label>
        <RecipientField v-model="form.attendees" placeholder="输入姓名或邮箱联想" :limit="6" />
        <p v-if="form.error" class="banner error">{{ form.error }}</p>
        <div class="dialog-actions">
          <button type="button" class="ghost" @click="closeForm">取消</button>
          <button type="submit" class="primary" :disabled="form.saving">
            {{ form.saving ? (formHasAttendees ? '发送中…' : '保存中…') : formHasAttendees ? '发送邀请' : '保存' }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="forward.open" class="mask" @click.self="closeForward">
      <form class="dialog" @submit.prevent="submitForward">
        <h3>转发日程</h3>
        <p class="forward-subject">{{ selected?.summary || '日程' }}</p>
        <label>收件人</label>
        <RecipientField v-model="forward.to" placeholder="输入姓名或邮箱联想" :limit="6" />
        <label>附言</label>
        <input v-model="forward.message" placeholder="可选" />
        <p v-if="forward.error" class="banner error">{{ forward.error }}</p>
        <div class="dialog-actions">
          <button type="button" class="ghost" @click="closeForward">取消</button>
          <button type="submit" class="primary" :disabled="forward.sending">
            {{ forward.sending ? '发送中…' : '转发' }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="dayList.open" class="menu-mask" @click="closeDayList" @contextmenu.prevent="closeDayList"></div>
    <div
      v-if="dayList.open"
      class="day-popover"
      :style="{ left: `${dayList.x}px`, top: `${dayList.y}px` }"
      role="dialog"
      aria-label="当日日程"
    >
      <header class="day-popover-head">{{ dayListLabel }}</header>
      <div class="day-popover-list">
        <button
          v-for="event in dayList.events"
          :key="`${event.href}-${event.startAt}`"
          class="day-popover-item"
          :class="{ declined: event.status === 'CANCELLED' }"
          :title="`${event.summary}${event.location ? ' @ ' + event.location : ''}`"
          @click="pickDayEvent(event)"
        >
          <span class="time">{{ event.allDay ? '全天' : shortTime(event.startAt) }}</span>
          <span class="title">{{ event.summary }}</span>
        </button>
      </div>
    </div>

    <div v-if="menu.open" class="menu-mask" @click="closeMenu" @contextmenu.prevent="closeMenu"></div>
    <div v-if="menu.open" class="context-menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }">
      <button type="button" @click="createFromMenu">新建日程</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import SideNav from '../components/SideNav.vue'
import RecipientField from '../components/RecipientField.vue'
import { loadAccount, type MailAccount } from '../services/mail'
import {
  calendarCancel,
  calendarCreate,
  calendarDelete,
  calendarEvents,
  calendarForward,
  calendarRespond,
  calendarSendInvite,
  calendarSync,
  calendarUpdate,
  calendarVerify,
  type CalendarCollection,
  type CalendarDraft,
  type CalendarEvent,
} from '../services/calendar'

const weekLabels = ['一', '二', '三', '四', '五', '六', '日']
const route = useRoute()
const router = useRouter()
const account = ref<MailAccount | null>(loadAccount())
const collections = ref<CalendarCollection[]>([])
const collection = ref('')
const events = ref<CalendarEvent[]>([])
const selected = ref<CalendarEvent | null>(null)
const viewYear = ref(new Date().getFullYear())
const viewMonth = ref(new Date().getMonth())
const mode = ref<'month' | 'week'>('month')
const weekAnchor = ref(new Date())
const error = ref('')
const notice = ref('')
const syncing = ref(false)
const lastSync = ref('')
/** 正在接受的会议回复（'ACCEPTED' / 'DECLINED'），空串表示空闲。 */
const responding = ref('')
const forward = reactive({
  open: false,
  to: '',
  message: '',
  sending: false,
  error: '',
})
const deleteArmed = ref(false)
let deleteTimer: ReturnType<typeof setTimeout> | null = null
const cancelArmed = ref(false)
const cancelling = ref(false)
let cancelTimer: ReturnType<typeof setTimeout> | null = null

const form = reactive({
  open: false,
  editingHref: '',
  summary: '',
  date: '',
  startTime: '09:00',
  endTime: '10:00',
  allDay: false,
  location: '',
  description: '',
  attendees: '',
  canInvite: true,
  saving: false,
  error: '',
})

/** 日期单元格右键菜单：带上该单元格的日期，菜单位置按鼠标 client 坐标。 */
const menu = reactive({ open: false, x: 0, y: 0, date: new Date() })

/** 「+N」打开的当日日程浮层：一次看全当天所有日程，点条目直接选中。 */
const dayList = reactive({
  open: false,
  x: 0,
  y: 0,
  date: new Date(),
  events: [] as CalendarEvent[],
})
const dayListLabel = computed(() => dayLabel(dayList.date))

/** 填了参会人，主按钮就是「发送邀请」（保存 + iMIP）；否则只是「保存」。 */
const formHasAttendees = computed(() => splitAddresses(form.attendees).length > 0)

/** 组织者才是自己能发邀请的人；别人发来的日程不显示「发送邀请」。 */
const isOrganizer = computed(() => {
  const email = account.value?.email.trim().toLowerCase()
  const event = selected.value
  if (!email || !event) return false
  const organizer = organizerEmail(event)
  // 老数据可能没有 ORGANIZER，按自己组织处理（与 Rust 侧撤销判断一致）。
  if (!organizer) return true
  return organizer === email
})

function organizerEmail(event: CalendarEvent): string {
  if (event.organizer.includes('@')) return event.organizer.trim().toLowerCase()
  const match = event.rawIcs.match(/^ORGANIZER[^:\r\n]*:\s*mailto:([^\r\n]+)/im)
  if (match) return match[1].trim().toLowerCase()
  return event.organizer.trim().toLowerCase()
}

function dayLabel(date: Date): string {
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

const weekCells = computed(() => {
  const anchor = weekAnchor.value
  const base = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate())
  const monday = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() - ((base.getDay() + 6) % 7),
  )
  const list = []
  const today = new Date()
  for (let index = 0; index < 7; index += 1) {
    const date = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + index)
    const dayStart = date.getTime()
    const dayEnd = dayStart + 86_400_000
    list.push({
      key: `w-${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`,
      date,
      day: date.getDate(),
      label: formatDay(date),
      inMonth: true,
      isToday:
        date.getFullYear() === today.getFullYear() &&
        date.getMonth() === today.getMonth() &&
        date.getDate() === today.getDate(),
      weekend: date.getDay() === 0 || date.getDay() === 6,
      events: events.value.filter((event) => {
        const end = event.endAt ?? event.startAt + 1
        return event.startAt < dayEnd && end > dayStart
      }),
    })
  }
  return list
})

const monthLabel = computed(() => {
  if (mode.value === 'week') {
    const list = weekCells.value
    return `${dayLabel(list[0].date)} - ${dayLabel(list[6].date)}`
  }
  return `${viewYear.value} 年 ${viewMonth.value + 1} 月`
})

const monthCells = computed(() => {
  const first = new Date(viewYear.value, viewMonth.value, 1)
  const offset = (first.getDay() + 6) % 7
  const start = new Date(viewYear.value, viewMonth.value, 1 - offset)
  const list = []
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index)
    const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
    const dayEnd = dayStart + 86_400_000
    const dayEvents = events.value.filter((event) => {
      const end = event.endAt ?? event.startAt + 1
      return event.startAt < dayEnd && end > dayStart
    })
    const today = new Date()
    list.push({
      key: `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`,
      date,
      day: date.getDate(),
      label: formatDay(date),
      inMonth: date.getMonth() === viewMonth.value,
      isToday:
        date.getFullYear() === today.getFullYear() &&
        date.getMonth() === today.getMonth() &&
        date.getDate() === today.getDate(),
      weekend: date.getDay() === 0 || date.getDay() === 6,
      events: dayEvents,
    })
  }
  return list
})

/** 当月实际需要的周数（4–6）：5 周就能放下时不必留第 6 行，单元格更高、能多放日程。 */
const monthRows = computed(() => {
  const list = monthCells.value
  const lastInMonth = [...list].reverse().find((cell) => cell.inMonth)
  if (!lastInMonth) return 6
  return Math.floor(list.indexOf(lastInMonth) / 7) + 1
})

const cells = computed(() =>
  mode.value === 'week'
    ? weekCells.value
    : monthCells.value.slice(0, monthRows.value * 7),
)

/** 月视图单元格实际能放下几条日程：按高度动态算，避免 4 条就被折叠成「+1」。 */
const monthChipCapacity = ref(3)
const gridRef = ref<HTMLElement | null>(null)
let gridObserver: ResizeObserver | null = null

function measureChipCapacity(): void {
  if (mode.value !== 'month') return
  const day = gridRef.value?.querySelector('.day') as HTMLElement | null
  if (!day) return
  // 单元格：上下 padding 5px + 日号行 20px + 行间距 1px；每条日程 17px + 间距 1px。
  const usable = day.clientHeight - 5 - 20 - 1
  monthChipCapacity.value = Math.max(2, Math.floor((usable + 1) / 18))
}

function shownEvents(cell: { events: CalendarEvent[] }): CalendarEvent[] {
  if (mode.value === 'week') return cell.events.slice(0, 8)
  return cell.events.slice(0, monthChipCapacity.value)
}

function extraCount(cell: { events: CalendarEvent[] }): number {
  return Math.max(0, cell.events.length - shownEvents(cell).length)
}

// 换月/切视图会改变周数（单元格高度），DOM 更新后重新量一次容量。
watch(monthRows, () => {
  void nextTick(measureChipCapacity)
})

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function formatDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function dateValue(ms: number): string {
  return formatDay(new Date(ms))
}

function timeValue(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function localMs(date: string, time: string): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year, (month || 1) - 1, day || 1, hour || 0, minute || 0, 0, 0).getTime()
}

function shortTime(ms: number): string {
  return timeValue(ms)
}

function fullRange(event: CalendarEvent): string {
  const start = new Date(event.startAt)
  const head = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} 周${
    weekLabels[(start.getDay() + 6) % 7]
  }`
  if (event.allDay) return `${head} 全天`
  const end = event.endAt ? timeValue(event.endAt) : ''
  return `${head} ${timeValue(event.startAt)}${end ? ` - ${end}` : ''}`
}

function partstatLabel(value: string): string {
  const map: Record<string, string> = {
    ACCEPTED: '已接受',
    DECLINED: '已拒绝',
    TENTATIVE: '暂定',
    'NEEDS-ACTION': '待回复',
    DELEGATED: '已委派',
  }
  return map[value] || value || '待回复'
}

function collectionKey(): string {
  return `yx.calendar.collection.${account.value?.email || 'default'}`
}

/** 日历列表缓存：首屏先用上次的列表画下拉框，联网的发现/校验放后台。 */
function collectionCacheKey(): string {
  return `yx.calendar.collections.${(account.value?.email || 'default').toLowerCase()}`
}

function loadCollectionCache(): CalendarCollection[] {
  try {
    const raw = localStorage.getItem(collectionCacheKey())
    const list = raw ? (JSON.parse(raw) as CalendarCollection[]) : []
    return Array.isArray(list) ? list.filter((item) => Boolean(item?.href)) : []
  } catch {
    return []
  }
}

function saveCollectionCache(list: CalendarCollection[]): void {
  if (!list.length) return
  try {
    localStorage.setItem(collectionCacheKey(), JSON.stringify(list))
  } catch {
    // 本地存储配额满时忽略：下次连接仍会从 CalDAV 取
  }
}

async function load(): Promise<void> {
  if (!account.value) return
  const start = cells.value.length
    ? Math.min(...cells.value.map((cell) => cell.date.getTime()))
    : new Date(viewYear.value, viewMonth.value, 1).getTime()
  const end = start + 42 * 86_400_000
  try {
    events.value = await calendarEvents(
      account.value.email,
      start,
      end,
      collection.value || undefined,
    )
    if (selected.value) {
      const current = selected.value
      selected.value =
        events.value.find(
          (item) => item.href === current.href && item.startAt === current.startAt,
        ) ||
        events.value.find((item) => item.href === current.href) ||
        null
    }
  } catch (e) {
    error.value = messageOf(e)
  }
}

async function doSync(force: boolean): Promise<void> {
  if (!account.value) return
  syncing.value = true
  error.value = ''
  notice.value = ''
  try {
    await calendarSync(account.value, collection.value, force)
    await load()
    lastSync.value = timeValue(Date.now())
  } catch (e) {
    error.value = messageOf(e)
    await load()
  } finally {
    syncing.value = false
  }
}

/** 首屏：先用本地缓存与本地库把日历画出来，不等网络（深链要立刻选中事件）。 */
async function loadLocalCalendar(preferredCollection?: string): Promise<void> {
  if (!account.value) return
  const saved = preferredCollection || localStorage.getItem(collectionKey()) || ''
  const cached = loadCollectionCache()
  const cachedCollection =
    cached.find((item) => item.href === saved)?.href || cached[0]?.href || ''

  // `calendar_verify`（发现 + 每个日历统计）和 `calendar_sync`（ctag 校验 +
  // 增量拉取）都要联网，慢的时候要等一两秒；先把本地已有数据画出来。
  if (cached.length) {
    collections.value = cached
    collection.value = cachedCollection
  }
  syncing.value = true
  await load()
}

/**
 * 联网校验日历集合再增量同步。
 *
 * 返回校验失败的原因（空串表示成功）：失败时保留已画出的本地数据，由调用方决定
 * 是提示还是报错——网络抖动不该把整页打成错误。
 */
async function syncFromServer(preferredCollection?: string): Promise<string> {
  if (!account.value) return ''
  const saved = preferredCollection || localStorage.getItem(collectionKey()) || ''
  try {
    const verify = await calendarVerify(account.value)
    collections.value = verify.collections
    saveCollectionCache(verify.collections)
    collection.value =
      verify.collections.find((item) => item.href === saved)?.href ||
      verify.defaultCollection ||
      verify.collections[0]?.href ||
      ''
  } catch (e) {
    syncing.value = false
    return messageOf(e)
  }
  syncing.value = false
  await doSync(false)
  return ''
}

function onCollectionChange(): void {
  if (account.value && collection.value) {
    localStorage.setItem(collectionKey(), collection.value)
  }
  selected.value = null
  void doSync(true)
}

function shiftMonth(delta: number): void {
  if (mode.value === 'week') {
    const next = new Date(weekAnchor.value)
    next.setDate(next.getDate() + delta * 7)
    weekAnchor.value = next
    viewYear.value = next.getFullYear()
    viewMonth.value = next.getMonth()
    void load()
    return
  }
  const next = new Date(viewYear.value, viewMonth.value + delta, 1)
  viewYear.value = next.getFullYear()
  viewMonth.value = next.getMonth()
  void load()
}

function goToday(): void {
  const today = new Date()
  viewYear.value = today.getFullYear()
  viewMonth.value = today.getMonth()
  weekAnchor.value = today
  void load()
}

function setMode(next: 'month' | 'week'): void {
  if (mode.value === next) return
  mode.value = next
  if (next === 'week') {
    const now = new Date()
    weekAnchor.value =
      viewYear.value === now.getFullYear() && viewMonth.value === now.getMonth()
        ? now
        : new Date(viewYear.value, viewMonth.value, 1)
  }
  void nextTick(measureChipCapacity)
  void load()
}

function refresh(force: boolean): void {
  void doSync(force)
}

function select(event: CalendarEvent): void {
  selected.value = event
  deleteArmed.value = false
  forward.open = false
  forward.error = ''
  notice.value = ''
}

/** 展开某天被折叠的日程：浮层里列全，点哪条就选中哪条。 */
function openDayList(event: MouseEvent, cell: { date: Date; events: CalendarEvent[] }): void {
  menu.open = false
  dayList.open = true
  dayList.date = cell.date
  dayList.events = cell.events
  const width = 280
  const height = Math.min(360, 48 + cell.events.length * 32)
  dayList.x = Math.min(event.clientX, window.innerWidth - width - 12)
  dayList.y = Math.min(event.clientY + 8, window.innerHeight - height - 12)
}

function closeDayList(): void {
  dayList.open = false
}

function pickDayEvent(event: CalendarEvent): void {
  dayList.open = false
  select(event)
}

function openDayMenu(event: MouseEvent, date: Date): void {
  if (!account.value) return
  dayList.open = false
  menu.open = true
  menu.date = date
  // 靠近右/下边缘时往回收，避免菜单被窗口裁掉。
  menu.x = Math.min(event.clientX, window.innerWidth - 160)
  menu.y = Math.min(event.clientY, window.innerHeight - 56)
}

function closeMenu(): void {
  menu.open = false
}

function createFromMenu(): void {
  const date = menu.date
  menu.open = false
  openCreate(date)
}

function openCreate(date: Date): void {
  if (!account.value) return
  form.open = true
  form.editingHref = ''
  form.summary = ''
  form.date = formatDay(date)
  form.startTime = '09:00'
  form.endTime = '10:00'
  form.allDay = false
  form.location = ''
  form.description = ''
  form.attendees = ''
  form.canInvite = true
  form.error = ''
}

function openEdit(event: CalendarEvent): void {
  form.open = true
  form.editingHref = event.href
  form.summary = event.summary
  form.date = dateValue(event.startAt)
  form.startTime = timeValue(event.startAt)
  form.endTime = event.endAt ? timeValue(event.endAt) : '10:00'
  form.allDay = event.allDay
  form.location = event.location
  form.description = event.description
  form.attendees = event.attendees.map((person) => person.email).join(', ')
  // 与 `isOrganizer` 一致：老数据没有 ORGANIZER 时按自己组织处理。
  const organizer = organizerEmail(event)
  const self = account.value?.email.trim().toLowerCase() || ''
  form.canInvite = Boolean(self) && (!organizer || organizer === self)
  form.error = ''
}

function closeForm(): void {
  form.open = false
}

function splitAddresses(value: string): string[] {
  return value
    .split(/[,;，；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

async function save(): Promise<void> {
  if (!account.value) return
  if (!form.summary.trim()) {
    form.error = '主题不能为空'
    return
  }
  if (!form.date) {
    form.error = '请选择日期'
    return
  }
  const attendees = splitAddresses(form.attendees)
  let startAt: number
  let endAt: number
  if (form.allDay) {
    startAt = localMs(form.date, '00:00')
    endAt = startAt + 86_400_000
  } else {
    startAt = localMs(form.date, form.startTime)
    endAt = localMs(form.date, form.endTime)
    if (endAt <= startAt) {
      if (endAt === startAt) endAt = startAt + 3_600_000
      else form.error = '结束时间必须晚于开始时间'
      if (form.error) return
    }
  }
  const draft: CalendarDraft = {
    summary: form.summary.trim(),
    location: form.location.trim(),
    description: form.description.trim(),
    startAt,
    endAt,
    allDay: form.allDay,
    attendees,
  }
  form.saving = true
  form.error = ''
  try {
    const created = !form.editingHref
    const saved = created
      ? await calendarCreate(account.value, collection.value, draft)
      : await calendarUpdate(account.value, form.editingHref, draft)
    // 有参会人时主按钮就是「发送邀请」：先落库，再用同一份参会人名单发 iMIP。
    if (form.canInvite && attendees.length) {
      try {
        await calendarSendInvite(account.value, saved.href, attendees)
        notice.value = created ? '日程已保存，会议邀请已发送' : '日程已更新，会议邀请已发送'
      } catch (e) {
        notice.value = `${created ? '日程已保存' : '日程已更新'}，但邀请发送失败：${messageOf(e)}`
      }
    } else {
      notice.value = created ? '日程已创建' : '日程已更新'
    }
    form.open = false
    selected.value = saved
    await load()
  } catch (e) {
    form.error = messageOf(e)
  } finally {
    form.saving = false
  }
}

/** 接受 / 拒绝收到别人的邀请：给组织者发 iMIP REPLY，成功后刷新本地状态。 */
async function respond(partstat: 'ACCEPTED' | 'DECLINED'): Promise<void> {
  const current = selected.value
  if (!account.value || !current || responding.value) return
  const href = current.href
  const accepted = partstat === 'ACCEPTED'
  responding.value = partstat
  error.value = ''
  notice.value = ''
  try {
    const updated = await calendarRespond(account.value, href, partstat)
    if (updated && selected.value?.href === href) selected.value = updated
    notice.value = accepted ? '已接受，并已邮件回复组织者' : '已拒绝，并已邮件回复组织者'
    await load()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    responding.value = ''
  }
}

function openForward(): void {
  forward.open = true
  forward.to = ''
  forward.message = ''
  forward.error = ''
  notice.value = ''
}

function closeForward(): void {
  if (!forward.sending) forward.open = false
}

async function submitForward(): Promise<void> {
  if (!account.value || !selected.value) return
  const to = splitAddresses(forward.to)
  if (!to.length) {
    forward.error = '请填写收件人'
    return
  }
  forward.sending = true
  forward.error = ''
  try {
    await calendarForward(account.value, selected.value.href, to, forward.message)
    forward.open = false
    notice.value = '日程已转发'
  } catch (e) {
    forward.error = messageOf(e)
  } finally {
    forward.sending = false
  }
}

/** 能撤销的只有：自己是组织者、还没取消过、且确实有别的参会人。 */
const cancelTargets = computed(() => {
  const event = selected.value
  if (!event) return 0
  // 与 Rust 侧 `cancel_recipients` 一致：去掉自己和空地址，按邮箱去重
  const me = (account.value?.email || event.organizer || '').toLowerCase()
  return new Set(
    event.attendees
      .map((person) => person.email.trim().toLowerCase())
      .filter((email) => email && email !== me),
  ).size
})

const canCancel = computed(() => {
  const event = selected.value
  if (!event) return false
  return isOrganizer.value && event.status !== 'CANCELLED' && cancelTargets.value > 0
})

const canRespond = computed(() => {
  const event = selected.value
  if (!event || isOrganizer.value) return false
  return event.status !== 'CANCELLED'
})

/** 撤销会议：两段式确认（和删除一致，macOS WebView 没有原生 confirm）。 */
function cancelSelected(): void {
  if (!account.value || !selected.value || cancelling.value) return
  if (!cancelArmed.value) {
    cancelArmed.value = true
    if (cancelTimer) clearTimeout(cancelTimer)
    cancelTimer = setTimeout(() => {
      cancelArmed.value = false
    }, 3000)
    return
  }
  const href = selected.value.href
  cancelArmed.value = false
  cancelling.value = true
  error.value = ''
  notice.value = ''
  void (async () => {
    try {
      const result = await calendarCancel(account.value as MailAccount, href)
      if (result.event) selected.value = result.event
      if (result.warning) notice.value = `会议已撤销，但${result.warning}`
      else
        notice.value = result.notified
          ? `会议已撤销，已通知 ${result.notified} 位参会人`
          : '会议已撤销'
      await load()
    } catch (e) {
      error.value = messageOf(e)
    } finally {
      cancelling.value = false
    }
  })()
}

function removeSelected(): void {
  if (!account.value || !selected.value) return
  if (!deleteArmed.value) {
    deleteArmed.value = true
    if (deleteTimer) clearTimeout(deleteTimer)
    deleteTimer = setTimeout(() => {
      deleteArmed.value = false
    }, 3000)
    return
  }
  const href = selected.value.href
  deleteArmed.value = false
  void (async () => {
    try {
      await calendarDelete(account.value as MailAccount, href)
      notice.value = '日程已删除'
      selected.value = null
      await load()
    } catch (e) {
      error.value = messageOf(e)
    }
  })()
}

/** 深链目标：href 精确匹配优先（能区分循环日程实例），旧缓存只有 uid 时按 uid 兜底。 */
function findDeepLinkEvent(href: string, uid: string, start: number): CalendarEvent | null {
  const atStart = (item: CalendarEvent) => !start || item.startAt === start
  return (
    (href ? events.value.find((item) => item.href === href && atStart(item)) : undefined) ||
    (href ? events.value.find((item) => item.href === href) : undefined) ||
    (uid ? events.value.find((item) => item.uid === uid && atStart(item)) : undefined) ||
    (uid ? events.value.find((item) => item.uid === uid) : undefined) ||
    null
  )
}

/** 深链：/calendar?event=<href>&uid=<uid>&start=<ts>&collection=<href>（全局搜索、邮件详情共用） */
function applyEventDeepLink(): boolean {
  const href = String(route.query.event || '')
  const uid = String(route.query.uid || '')
  if (!href && !uid) return false
  const found = findDeepLinkEvent(href, uid, Number(route.query.start || 0))
  if (!found) return false
  select(found)
  void router.replace({ path: '/calendar' })
  return true
}

function goToDeepLinkMonth(): void {
  const start = Number(route.query.start || 0)
  if (!Number.isFinite(start) || start <= 0) return
  const date = new Date(start)
  if (Number.isNaN(date.getTime())) return
  viewYear.value = date.getFullYear()
  viewMonth.value = date.getMonth()
  weekAnchor.value = date
}

onMounted(async () => {
  // 单元格高度随窗口与模式变化：量出实际能放几条，避免固定 3 条造成过早折叠。
  gridObserver = new ResizeObserver(() => measureChipCapacity())
  if (gridRef.value) gridObserver.observe(gridRef.value)

  const href = String(route.query.event || '')
  const uid = String(route.query.uid || '')
  const wantedCollection = String(route.query.collection || '')
  const start = Number(route.query.start || 0)
  const hasTarget = Boolean(href || uid)
  goToDeepLinkMonth()
  error.value = ''
  if (!account.value) {
    if (hasTarget) error.value = '本地日程里没有找到该事件，可能还没同步到本机'
    return
  }

  // 深链要「点开就能看到」：先用本地缓存画出日历并选中目标，再联网校验/同步。
  // 网络慢或失败时详情也不会被卡住。
  await loadLocalCalendar(wantedCollection || undefined)
  if (hasTarget) {
    const found = findDeepLinkEvent(href, uid, start)
    if (found) {
      select(found)
      void router.replace({ path: '/calendar' })
    }
  }

  const verifyError = await syncFromServer(wantedCollection || undefined)
  if (hasTarget && !selected.value) {
    const found = findDeepLinkEvent(href, uid, start)
    if (found) {
      select(found)
      void router.replace({ path: '/calendar' })
    } else {
      error.value = '本地日程里没有找到该事件，可能还没同步到本机'
    }
  }
  // 本地已有数据时只提示「没刷新成功」，不把整页打成错误。
  if (verifyError) {
    if (events.value.length || collections.value.length) {
      notice.value = `联网刷新失败，已显示本地数据：${verifyError}`
    } else {
      error.value = verifyError
    }
  }
})

onUnmounted(() => {
  gridObserver?.disconnect()
  gridObserver = null
})

watch(
  () => [route.query.event, route.query.uid],
  async () => {
    const href = String(route.query.event || '')
    const uid = String(route.query.uid || '')
    if ((!href && !uid) || !account.value) return
    const wantedCollection = String(route.query.collection || '')
    if (wantedCollection && wantedCollection !== collection.value) {
      collection.value = wantedCollection
      localStorage.setItem(collectionKey(), wantedCollection)
    }
    goToDeepLinkMonth()
    await load()
    if (!applyEventDeepLink()) error.value = '本地日程里没有找到该事件，可能还没同步到本机'
  },
)
</script>

<style scoped>
.calendar-layout {
  display: grid;
  grid-template-columns: 56px 1fr;
  height: 100%;
  min-height: 0;
  position: relative;
  overflow: hidden;
}
.calendar-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
}
.cal-header {
  height: var(--titlebar-height);
  padding: 0 14px 0 20px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.cal-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.cal-title h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.sync {
  font-size: 11px;
  color: var(--text-dim);
}
.cal-select {
  max-width: 180px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
}
.spacer {
  flex: 1;
}
.mode-switch {
  display: flex;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
}
.mode-switch button {
  border: none;
  background: var(--surface);
  color: var(--text-dim);
  font-size: 12px;
  height: 26px;
  padding: 0 9px;
}
.mode-switch button.on {
  background: var(--primary);
  color: #fff;
}
button.ghost,
button.primary {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: 12px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
}
button.primary {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
button.ghost:hover {
  background: var(--hover);
}
button:disabled {
  opacity: 0.55;
}
.banner {
  margin: 10px 18px 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 12px;
}
.banner.error {
  color: var(--danger);
  border-color: var(--danger);
}
.banner.notice {
  color: var(--primary);
  border-color: var(--primary);
}
.week-head {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  padding: 8px 14px 4px;
  font-size: 11px;
  color: var(--text-dim);
  text-align: center;
}
.month-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  grid-template-rows: repeat(6, minmax(0, 1fr));
  gap: 1px;
  margin: 0 14px 12px;
  background: var(--border);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.month-grid.week {
  grid-template-rows: 1fr;
}
.month-grid.week .day {
  padding: 8px 8px 6px;
}
.month-grid.week .event-chip {
  font-size: 12px;
  line-height: 20px;
  margin-bottom: 2px;
}
.day {
  background: var(--surface);
  padding: 3px 5px 2px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-height: 0;
  overflow: hidden;
}
.day.dim {
  background: var(--panel);
}
.day.dim .day-num {
  color: var(--text-dim);
}
.day.weekend .day-num {
  color: var(--danger);
}
.day.today {
  box-shadow: inset 0 0 0 1px var(--primary);
}
.day-num {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  border-radius: 50%;
  padding: 0 3px;
}
.day-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-height: 20px;
}
.day.today .day-num {
  background: var(--primary);
  color: #fff;
}
.event-chip {
  display: block;
  width: 100%;
  text-align: left;
  border: none;
  border-radius: 4px;
  padding: 1px 4px;
  font-size: 11px;
  line-height: 15px;
  background: var(--sidebar-active-bg);
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.event-chip.allday {
  background: var(--primary);
  color: #fff;
}
.event-chip.declined {
  opacity: 0.6;
  text-decoration: line-through;
}
.chip-time {
  color: var(--text-dim);
  margin-right: 4px;
}
.event-chip.allday .chip-time {
  color: rgba(255, 255, 255, 0.85);
}
.more {
  border: none;
  background: var(--chip-bg);
  color: var(--chip-text);
  font-size: 10px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 8px;
  flex-shrink: 0;
}
.more:hover {
  background: var(--primary-soft);
  color: var(--primary-soft-text);
}
.hint {
  margin: 0 18px 12px;
  font-size: 12px;
  color: var(--text-dim);
}
.detail {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 320px;
  background: var(--panel);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  z-index: 20;
}
.detail-head {
  height: var(--titlebar-height);
  padding: 0 10px 0 16px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--border);
}
.detail-head h4 {
  margin: 0;
  flex: 1;
  font-size: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.icon-btn {
  border: none;
  background: transparent;
  color: var(--text-dim);
  font-size: 13px;
  padding: 4px 6px;
  border-radius: 4px;
}
.icon-btn:hover {
  background: var(--hover);
}
.detail-body {
  flex: 1;
  overflow: auto;
  padding: 14px 16px;
  font-size: 12px;
}
.when {
  margin: 0 0 10px;
  color: var(--primary);
  font-weight: 600;
}
.line {
  margin: 0 0 6px;
}
.line.warn {
  color: var(--danger);
}
.desc {
  margin: 10px 0;
  white-space: pre-wrap;
  line-height: 1.6;
  color: var(--text-dim);
}
.attendees {
  border-top: 1px solid var(--border);
  padding-top: 8px;
  margin-top: 8px;
}
.attendee {
  display: flex;
  justify-content: space-between;
  padding: 2px 0;
}
.who {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.state {
  color: var(--text-dim);
  margin-left: 8px;
  flex-shrink: 0;
}
.forward-hint {
  margin: 12px 0 0;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-dim);
}
.forward-subject {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--text-dim);
}
.dialog input,
.dialog textarea {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  padding: 5px 8px;
  font-size: 12px;
}
.detail-foot {
  border-top: 1px solid var(--border);
  padding: 10px 16px;
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  align-items: center;
}
.foot-hint {
  margin-right: auto;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.4;
}
.detail-foot button.outline {
  background: transparent;
  color: var(--danger);
  border: 1px solid var(--danger);
}
.detail-foot button.outline:hover { background: var(--danger-soft); }
button.danger {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: 12px;
  border: 1px solid var(--danger);
  background: transparent;
  color: var(--danger);
}
.mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
}
.menu-mask {
  position: fixed;
  inset: 0;
  z-index: 110;
}
.context-menu {
  position: fixed;
  z-index: 111;
  min-width: 132px;
  padding: 4px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow-2);
}
.context-menu button {
  display: block;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--text);
  text-align: left;
  font-size: 12px;
  padding: 7px 10px;
  border-radius: 5px;
}
.context-menu button:hover {
  background: var(--hover);
}
.day-popover {
  position: fixed;
  z-index: 111;
  width: 280px;
  max-height: 360px;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow-2);
  overflow: hidden;
}
.day-popover-head {
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  border-bottom: 1px solid var(--divider);
}
.day-popover-list {
  overflow-y: auto;
  padding: 4px;
}
.day-popover-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  text-align: left;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--text);
}
.day-popover-item:hover {
  background: var(--hover);
}
.day-popover-item .time {
  flex-shrink: 0;
  width: 40px;
  color: var(--text-muted);
  font-size: 11px;
}
.day-popover-item .title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.day-popover-item.declined .title {
  opacity: 0.6;
  text-decoration: line-through;
}
.dialog {
  width: 420px;
  max-height: 86vh;
  overflow: auto;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: var(--shadow-2);
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dialog h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.dialog label {
  font-size: 11px;
  color: var(--text-dim);
  margin-top: 4px;
}
.dialog label.check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text);
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.times {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
}
</style>
