<template>
  <div class="calendar-layout">
    <SideNav active="calendar" />

    <aside class="calendar-sidebar">
      <div class="sidebar-create">
        <button class="primary create-button" :disabled="!account" @click="openCreate(createDate)">
          <span>＋</span> 新建日程
        </button>
      </div>
      <MiniCalendar
        :month="miniMonth"
        :anchor="anchorDate"
        :mode="mode"
        :events="events"
        @pick="pickMiniDate"
        @browse="browseMiniMonth"
      />
      <section class="collection-section">
        <header class="sidebar-section-head">
          <h4>我的日历</h4>
          <button
            class="side-icon"
            title="刷新日历列表与日程"
            aria-label="刷新日历列表与日程"
            :disabled="syncing || !account"
            @click="refresh(true)"
          >
            ↻
          </button>
        </header>
        <div v-if="collections.length" class="collection-list">
          <button
            v-for="item in collections"
            :key="item.href"
            class="collection-item"
            :class="{ active: collection === item.href }"
            @click="selectCollection(item.href)"
          >
            <span class="collection-dot" :style="collectionColor(item.href)"></span>
            <span class="collection-name">{{ item.display }}</span>
            <span class="collection-count">{{ item.events }}</span>
          </button>
        </div>
        <p v-else class="collection-empty">{{ account ? '暂无可用日历' : '绑定邮箱后显示日历' }}</p>
      </section>
      <div class="sidebar-spacer"></div>
      <section class="sync-card" :class="{ failed: error && !syncing }">
        <div>
          <span class="sync-indicator" :class="{ active: syncing }"></span>
          <strong>{{ syncStatusText }}</strong>
        </div>
        <button class="ghost" :disabled="syncing || !account" @click="refresh(true)">
          {{ syncing ? '请稍候' : '立即同步' }}
        </button>
      </section>
    </aside>

    <main class="calendar-main">
      <header class="cal-header" data-tauri-drag-region="deep">
        <div class="cal-title">
          <h3>{{ monthLabel }}</h3>
          <span v-if="mode === 'week'" class="week-number">第 {{ weekNumber }} 周</span>
        </div>
        <span class="spacer"></span>
        <div class="period-nav">
          <button class="ghost" :title="previousTitle" aria-label="上一段" @click="shiftMonth(-1)">‹</button>
          <button class="ghost today-button" @click="goToday">今天</button>
          <button class="ghost" :title="nextTitle" aria-label="下一段" @click="shiftMonth(1)">›</button>
        </div>
        <span class="mode-switch" aria-label="视图模式">
          <button :class="{ on: mode === 'week' }" @click="setMode('week')">周</button>
          <button :class="{ on: mode === 'month' }" @click="setMode('month')">月</button>
          <button :class="{ on: mode === 'agenda' }" @click="setMode('agenda')">日程</button>
        </span>
      </header>

      <p v-if="error" class="banner error">{{ error }}</p>
      <p v-else-if="notice" class="banner notice">{{ notice }}</p>
      <p v-else-if="!account" class="banner">
        请先在「邮件 → 设置」里绑定邮箱账号；日历复用同一账号与本地邮箱凭据。
      </p>

      <WeekGrid v-if="mode === 'week'" :days="weekCells" @select="select" @create="openCreateAt" />

      <template v-else-if="mode === 'month'">
        <div class="week-head">
          <span v-for="label in weekLabels" :key="label">周{{ label }}</span>
        </div>
        <div
          ref="gridRef"
          class="month-grid"
          :style="{ gridTemplateRows: `repeat(${monthRows}, minmax(0, 1fr))` }"
        >
          <div
            v-for="cell in cells"
            :key="cell.key"
            class="day"
            :class="{
              dim: !cell.inMonth,
              today: cell.isToday,
              selected: cell.key === selectedDay,
              weekend: cell.weekend,
            }"
            @click="selectDay(cell)"
            @contextmenu.prevent="openDayMenu($event, cell.date)"
            @dblclick="createFromDoubleClick($event, cell.date)"
          >
            <div class="day-head">
              <span class="day-num" :title="`${cell.label}（双击或右键新建日程）`">{{ cell.day }}</span>
              <button
                v-if="extraCount(cell)"
                class="more"
                :title="`还有 ${extraCount(cell)} 项：${cell.events.slice(shownEvents(cell).length).map((item) => item.summary).join('、')}`"
                @click.stop="openDayList($event, cell)"
                @contextmenu.prevent.stop
              >
                +{{ extraCount(cell) }}
              </button>
              <button
                v-else
                class="day-add"
                title="新建日程"
                aria-label="新建日程"
                @click.stop="openCreate(cell.date)"
                @contextmenu.prevent.stop
              >
                ＋
              </button>
            </div>
            <button
              v-for="event in shownEvents(cell)"
              :key="`${event.href}-${event.startAt}`"
              class="event-chip calendar-event"
              :class="{ allday: event.allDay, declined: event.status === 'CANCELLED' }"
              :style="eventColorStyle(event)"
              :title="`${event.summary}${event.location ? ' @ ' + event.location : ''}`"
              @click.stop="selectCellEvent(cell, event)"
              @dblclick.stop
              @contextmenu.prevent.stop
            >
              <span class="chip-time">{{ event.allDay ? '全天' : shortTime(event.startAt) }}</span>
              {{ event.summary }}
            </button>
          </div>
        </div>
        <p v-if="account && !syncing && !monthHasEvents" class="hint">
          本月没有日程。双击日期、点击日期上的「＋」或右键可新建；「刷新」会拉取最新数据。
        </p>
      </template>

      <section v-else class="agenda-view" aria-label="日程列表">
        <div v-if="agendaGroups.length" class="agenda-groups">
          <section v-for="group in agendaGroups" :key="group.key" class="agenda-group">
            <h4>{{ agendaGroupLabel(group.date) }}</h4>
            <div class="agenda-list">
              <button
                v-for="event in group.events"
                :key="`${event.href}-${event.startAt}`"
                class="agenda-item"
                :class="{ cancelled: event.status === 'CANCELLED' }"
                :style="eventColorStyle(event)"
                @click="select(event)"
              >
                <span class="agenda-time">{{ agendaRange(event) }}</span>
                <span class="agenda-color"></span>
                <span class="agenda-content">
                  <strong>{{ event.summary }}</strong>
                  <span v-if="event.location" class="agenda-location">{{ event.location }}</span>
                </span>
                <span v-if="event.attendees.length" class="agenda-attendees">{{ event.attendees.length }} 人</span>
                <span v-if="event.status === 'CANCELLED'" class="agenda-cancelled">已取消</span>
              </button>
            </div>
          </section>
        </div>
        <div v-else class="agenda-empty">
          <strong>本月暂无日程</strong>
          <p>点击「新建日程」，或切换到月视图选择日期。</p>
          <button class="primary" :disabled="!account" @click="openCreate(anchorDate)">＋ 新建日程</button>
        </div>
      </section>
    </main>

    <div v-if="selected" class="detail-mask" @click.self="closeDetail">
      <aside class="detail" :style="eventColorStyle(selected)">
        <div class="detail-color"></div>
        <header class="detail-head">
          <h4>{{ selected.summary }}</h4>
          <button class="icon-btn" title="关闭" aria-label="关闭" @click="closeDetail"><AppIcon name="close" /></button>
        </header>
        <div class="detail-body">
          <p class="when">{{ fullRange(selected) }}</p>
          <p
            v-if="!selected.allDay && selected.status !== 'CANCELLED' && prefs.calendarReminder"
            class="line"
          >
            <span class="line-label">提醒</span>开始前 {{ reminderLabel }}
          </p>
          <p v-if="selected.location" class="line"><span class="line-label">地点</span>{{ selected.location }}</p>
          <p v-if="selected.organizer" class="line"><span class="line-label">组织者</span>{{ selected.organizer }}</p>
          <p v-if="selected.rrule" class="line warn">循环日程 · 编辑会应用到整个系列</p>
          <p v-if="selected.status === 'CANCELLED'" class="line warn">该日程已被组织者取消</p>
          <section v-if="selected.description" class="detail-section">
            <h5>说明</h5>
            <p class="desc"><template v-for="(segment, index) in descriptionSegments" :key="index"><a
              v-if="segment.href"
              class="desc-link"
              :href="segment.href"
              @click.prevent="openDescriptionLink(segment.href)"
            >{{ segment.text }}</a><template v-else>{{ segment.text }}</template></template></p>
          </section>
          <section v-if="selectedInviteHtml" class="detail-section invite-section">
            <h5>邀请正文</h5>
            <div class="invite-rich" v-html="selectedInviteHtml"></div>
          </section>
          <section v-if="selected.attendees.length" class="detail-section attendees">
            <h5>参会人（{{ selected.attendees.length }}）</h5>
            <div v-for="person in selected.attendees" :key="person.email" class="attendee">
              <span class="who">{{ person.name || person.email }}</span>
              <span class="attendee-meta">
                <span class="role-tag" :class="{ optional: isOptionalRole(person.role) }">
                  {{ roleLabel(person.role) }}
                </span>
                <span class="state">{{ partstatLabel(person.partstat) }}</span>
              </span>
            </div>
          </section>
        </div>
        <footer class="detail-foot">
          <p v-if="canCancel" class="foot-hint">撤销会通知 {{ cancelTargets }} 位参会人</p>
          <p
            v-else-if="isOrganizer && selected.status !== 'CANCELLED' && selected.attendees.length"
            class="foot-hint"
          >
            删除不会通知参会人，取消会议请用「撤销会议」
          </p>
          <div class="detail-actions">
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
          </div>
        </footer>
      </aside>
    </div>

    <div v-if="form.open" class="mask" @click.self="closeForm">
      <form class="dialog event-dialog" @submit.prevent="save">
        <header class="dialog-head">
          <h3>{{ form.editingHref ? '编辑日程' : '新建日程' }}</h3>
          <button type="button" class="icon-btn" title="关闭" aria-label="关闭" :disabled="form.saving" @click="closeForm">
            <AppIcon name="close" />
          </button>
        </header>
        <label>主题</label>
        <input v-model="form.summary" autofocus required placeholder="会议主题" />
        <label class="check all-day-check">
          <input v-model="form.allDay" type="checkbox" />
          全天
        </label>
        <div class="date-time-grid">
          <fieldset>
            <legend>开始</legend>
            <div :class="{ 'single-field': form.allDay }">
              <input v-model="form.date" type="date" required aria-label="开始日期" />
              <input v-if="!form.allDay" v-model="form.startTime" type="time" required aria-label="开始时间" />
            </div>
          </fieldset>
          <fieldset>
            <legend>结束</legend>
            <div :class="{ 'single-field': form.allDay }">
              <input v-model="form.endDate" type="date" required aria-label="结束日期" />
              <input v-if="!form.allDay" v-model="form.endTime" type="time" required aria-label="结束时间" />
            </div>
          </fieldset>
        </div>
        <p v-if="form.allDay" class="field-hint">全天日程的结束日期包含当天。</p>
        <label>地点</label>
        <input v-model="form.location" placeholder="会议室 / 线上" />
        <label>必需参会人</label>
        <RecipientField v-model="form.requiredAttendees" placeholder="输入姓名或邮箱联想" :limit="6" />
        <label>可选参会人</label>
        <RecipientField v-model="form.optionalAttendees" placeholder="可留空，输入姓名或邮箱联想" :limit="6" />
        <p v-if="duplicateAttendees.length" class="field-hint warn">
          以下邮箱同时出现在必需与可选名单，保存时将按「必需」处理并从可选移除：{{ duplicateAttendees.join('、') }}
        </p>
        <template v-if="form.canInvite">
          <label>邀请正文</label>
          <InviteBodyEditor v-model="form.inviteHtml" />
          <p class="field-hint">
            邀请正文会随日程保存；发送邀请时以富文本发出并自动附带纯文本回退。
          </p>
        </template>
        <label>说明</label>
        <textarea v-model="form.description" rows="3" placeholder="补充日程说明"></textarea>
        <p v-if="form.error" class="banner error">{{ form.error }}</p>
        <div class="dialog-actions">
          <button type="button" class="ghost" :disabled="form.saving" @click="closeForm">取消</button>
          <button type="submit" class="primary" :disabled="form.saving">
            {{ form.saving ? (formHasAttendees ? '发送中…' : '保存中…') : formHasAttendees ? '发送邀请' : '保存' }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="forward.open" class="mask" @click.self="closeForward">
      <form class="dialog forward-dialog" @submit.prevent="submitForward">
        <header class="dialog-head">
          <h3>转发日程</h3>
          <button type="button" class="icon-btn" title="关闭" aria-label="关闭" :disabled="forward.sending" @click="closeForward">
            <AppIcon name="close" />
          </button>
        </header>
        <p class="forward-subject">{{ selected?.summary || '日程' }}</p>
        <label>收件人</label>
        <RecipientField v-model="forward.to" placeholder="输入姓名或邮箱联想" :limit="6" />
        <label>附言</label>
        <InviteBodyEditor
          v-model="forward.htmlMessage"
          placeholder="可选：填写转发附言（富文本）"
          aria-label="转发附言"
        />
        <p v-if="forward.error" class="banner error">{{ forward.error }}</p>
        <div class="dialog-actions">
          <button type="button" class="ghost" :disabled="forward.sending" @click="closeForward">取消</button>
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
          :style="eventColorStyle(event)"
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
import { openUrl } from '@tauri-apps/plugin-opener'
import SideNav from '../components/SideNav.vue'
import AppIcon from '../components/AppIcon.vue'
import RecipientField from '../components/RecipientField.vue'
import MiniCalendar from '../components/calendar/MiniCalendar.vue'
import WeekGrid from '../components/calendar/WeekGrid.vue'
import InviteBodyEditor from '../components/calendar/InviteBodyEditor.vue'
import { loadAccount, type MailAccount } from '../services/mail'
import { sanitizeMailHtml } from '../services/mailHtml'
import { splitTextLinks } from '../services/im/autolink'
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
  type CalendarDraftAttendee,
  type CalendarEvent,
} from '../services/calendar'
import {
  DAY_MS,
  addDays,
  buildMonthDays,
  buildWeekDays,
  eventColorStyle,
  eventsForDay,
  formatDay,
  isoWeekNumber,
  localMs,
  pad,
  readViewMode,
  sameDay,
  saveViewMode,
  timeValue,
  visibleLoadRange,
  type CalendarDay,
  type CalendarViewMode,
} from '../services/calendarView'
import { usePreferencesStore } from '../stores/preferences'

const weekLabels = ['一', '二', '三', '四', '五', '六', '日']
const route = useRoute()
const router = useRouter()
const prefs = usePreferencesStore()
const account = ref<MailAccount | null>(loadAccount())
const collections = ref<CalendarCollection[]>([])
const collection = ref('')
const events = ref<CalendarEvent[]>([])
const selected = ref<CalendarEvent | null>(null)
const anchorDate = ref(new Date())
/** 月视图当前选中的日期（橙色框跟随它；侧栏「新建日程」也按它预填）。 */
const selectedDay = ref(formatDay(new Date()))
const miniMonth = ref(new Date(new Date().getFullYear(), new Date().getMonth(), 1))
const mode = ref<CalendarViewMode>(readViewMode())
const error = ref('')
const notice = ref('')
const syncing = ref(false)
const lastSync = ref('')
/** 正在接受的会议回复（'ACCEPTED' / 'DECLINED'），空串表示空闲。 */
const responding = ref('')
const forward = reactive({ open: false, to: '', htmlMessage: '', sending: false, error: '' })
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
  endDate: '',
  startTime: '09:00',
  endTime: '10:00',
  allDay: false,
  location: '',
  description: '',
  requiredAttendees: '',
  optionalAttendees: '',
  inviteHtml: '',
  canInvite: true,
  saving: false,
  error: '',
})

/** 日期单元格右键菜单：带上该单元格的日期，菜单位置按鼠标 client 坐标。 */
const menu = reactive({ open: false, x: 0, y: 0, date: new Date() })
/** 「+N」打开的当日日程浮层：一次看全当天所有日程，点条目直接选中。 */
const dayList = reactive({ open: false, x: 0, y: 0, date: new Date(), events: [] as CalendarEvent[] })
const dayListLabel = computed(() => dayLabel(dayList.date))
const requiredAttendeeEmails = computed(() => splitAddresses(form.requiredAttendees))
const optionalAttendeeEmails = computed(() => splitAddresses(form.optionalAttendees))
/** 跨栏重复的邮箱：显示提示并在保存时按必需优先去重。 */
const duplicateAttendees = computed(() => {
  const required = new Set(requiredAttendeeEmails.value.map((email) => email.toLowerCase()))
  const seen = new Set<string>()
  return optionalAttendeeEmails.value
    .filter((email) => required.has(email.toLowerCase()))
    .filter((email) => {
      const key = email.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
})
/** 填了参会人，主按钮就是「发送邀请」（保存 + iMIP）；否则只是「保存」。 */
const formHasAttendees = computed(
  () => requiredAttendeeEmails.value.length + optionalAttendeeEmails.value.length > 0,
)
const reminderLabel = computed(() => {
  const minutes = prefs.calendarReminderMinutes
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时`
  if (minutes > 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  return `${minutes} 分钟`
})

const weekCells = computed(() => buildWeekDays(anchorDate.value, events.value))
const monthCells = computed(() => buildMonthDays(anchorDate.value, events.value))
/** 详情「说明」里的裸链接也渲染成可点击锚点。 */
const descriptionSegments = computed(() => splitTextLinks(selected.value?.description || ''))
/** 详情里的邀请正文来自 ICS/本地库，渲染前必须再净化一次。 */
const selectedInviteHtml = computed(() => sanitizeMailHtml(selected.value?.inviteHtml || ''))
/** 月视图「新建日程」用选中单元格的日期，其它视图沿用当前锚点日期。 */
const createDate = computed(() => {
  if (mode.value !== 'month') return anchorDate.value
  return dayFromKey(selectedDay.value) ?? anchorDate.value
})

function dayFromKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!match) return null
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}
/** 当月实际需要的周数（4–6）：5 周就能放下时不必留第 6 行。 */
const monthRows = computed(() => {
  const list = monthCells.value
  const lastInMonth = [...list].reverse().find((cell) => cell.inMonth)
  if (!lastInMonth) return 6
  return Math.floor(list.indexOf(lastInMonth) / 7) + 1
})
const cells = computed(() => monthCells.value.slice(0, monthRows.value * 7))
const monthHasEvents = computed(() => monthCells.value.some((cell) => cell.inMonth && cell.events.length))

const monthLabel = computed(() => {
  if (mode.value === 'week') {
    const first = weekCells.value[0].date
    const last = weekCells.value[6].date
    const left = `${first.getFullYear()} 年 ${first.getMonth() + 1} 月 ${first.getDate()} 日`
    const right = first.getFullYear() === last.getFullYear()
      ? `${last.getMonth() + 1} 月 ${last.getDate()} 日`
      : `${last.getFullYear()} 年 ${last.getMonth() + 1} 月 ${last.getDate()} 日`
    return `${left} – ${right}`
  }
  const base = `${anchorDate.value.getFullYear()} 年 ${anchorDate.value.getMonth() + 1} 月`
  return mode.value === 'agenda' ? `${base} · 日程` : base
})
const weekNumber = computed(() => isoWeekNumber(weekCells.value[0].date))
const previousTitle = computed(() => mode.value === 'week' ? '上一周' : '上个月')
const nextTitle = computed(() => mode.value === 'week' ? '下一周' : '下个月')
const syncStatusText = computed(() => {
  if (syncing.value) return '同步中…'
  if (error.value) return '离线或同步失败'
  return lastSync.value ? `已同步 ${lastSync.value}` : '尚未同步'
})

const agendaGroups = computed(() => {
  const year = anchorDate.value.getFullYear()
  const month = anchorDate.value.getMonth()
  const count = new Date(year, month + 1, 0).getDate()
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(year, month, index + 1)
    return { key: formatDay(date), date, events: eventsForDay(events.value, date) }
  }).filter((group) => group.events.length)
})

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

/** 能撤销的只有：自己是组织者、还没取消过、且确实有别的参会人。 */
const cancelTargets = computed(() => {
  const event = selected.value
  if (!event) return 0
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

/** 月视图单元格实际能放下几条日程：按高度动态算，避免过早折叠成「+N」。 */
const monthChipCapacity = ref(3)
const gridRef = ref<HTMLElement | null>(null)
let gridObserver: ResizeObserver | null = null

function measureChipCapacity(): void {
  if (mode.value !== 'month') return
  const day = gridRef.value?.querySelector('.day') as HTMLElement | null
  if (!day) return
  const usable = day.clientHeight - 8 - 24 - 2
  monthChipCapacity.value = Math.max(2, Math.floor((usable + 2) / 20))
}

function shownEvents(cell: { events: CalendarEvent[] }): CalendarEvent[] {
  return cell.events.slice(0, monthChipCapacity.value)
}

function extraCount(cell: { events: CalendarEvent[] }): number {
  return Math.max(0, cell.events.length - shownEvents(cell).length)
}

function organizerEmail(event: CalendarEvent): string {
  if (event.organizer.includes('@')) return event.organizer.trim().toLowerCase()
  const match = event.rawIcs.match(/^ORGANIZER[^:\r\n]*:\s*mailto:([^\r\n]+)/im)
  if (match) return match[1].trim().toLowerCase()
  return event.organizer.trim().toLowerCase()
}

function dayLabel(date: Date): string {
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function dateValue(ms: number): string {
  return formatDay(new Date(ms))
}

function shortTime(ms: number): string {
  return timeValue(ms)
}

function fullRange(event: CalendarEvent): string {
  const start = new Date(event.startAt)
  const head = `${formatDay(start)} 周${weekLabels[(start.getDay() + 6) % 7]}`
  if (event.allDay) {
    if (!event.endAt) return `${head} 全天`
    const inclusiveEnd = new Date(event.endAt - DAY_MS)
    return sameDay(start, inclusiveEnd)
      ? `${head} 全天`
      : `${head} – ${formatDay(inclusiveEnd)} 全天`
  }
  if (!event.endAt) return `${head} ${timeValue(event.startAt)}`
  const end = new Date(event.endAt)
  return sameDay(start, end)
    ? `${head} ${timeValue(event.startAt)} - ${timeValue(event.endAt)}`
    : `${head} ${timeValue(event.startAt)} - ${formatDay(end)} ${timeValue(event.endAt)}`
}

function agendaRange(event: CalendarEvent): string {
  return event.allDay
    ? '全天'
    : `${timeValue(event.startAt)}–${event.endAt ? timeValue(event.endAt) : timeValue(event.startAt + 3_600_000)}`
}

function agendaGroupLabel(date: Date): string {
  const today = new Date()
  if (sameDay(date, today)) return '今天'
  if (sameDay(date, addDays(today, 1))) return '明天'
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 周${weekLabels[(date.getDay() + 6) % 7]}`
}

function isOptionalRole(role: string): boolean {
  return role.trim().toUpperCase() === 'OPT-PARTICIPANT'
}

function roleLabel(role: string): string {
  const value = role.trim().toUpperCase()
  if (value === 'OPT-PARTICIPANT') return '可选'
  if (value === 'CHAIR') return '主持人'
  if (value === 'NON-PARTICIPANT') return '非参会'
  return '必需'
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

/** 日历列表缓存：首屏先用上次的列表画侧栏，联网的发现/校验放后台。 */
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

function collectionColor(href: string): Record<string, string> {
  return eventColorStyle({ href, uid: '' } as CalendarEvent)
}

async function load(): Promise<void> {
  if (!account.value) return
  const range = visibleLoadRange(anchorDate.value, mode.value, miniMonth.value)
  try {
    events.value = await calendarEvents(
      account.value.email,
      range.start,
      range.end,
      collection.value || undefined,
    )
    if (selected.value) {
      const current = selected.value
      selected.value =
        events.value.find((item) => item.href === current.href && item.startAt === current.startAt) ||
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
  const cachedCollection = cached.find((item) => item.href === saved)?.href || cached[0]?.href || ''
  if (cached.length) {
    collections.value = cached
    collection.value = cachedCollection
  }
  syncing.value = true
  await load()
}

/** 联网校验日历集合再增量同步；失败时保留已画出的本地数据。 */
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
  if (account.value && collection.value) localStorage.setItem(collectionKey(), collection.value)
  selected.value = null
  void doSync(true)
}

function selectCollection(href: string): void {
  if (collection.value === href) return
  collection.value = href
  onCollectionChange()
}

function shiftMonth(delta: number): void {
  if (mode.value === 'week') {
    anchorDate.value = addDays(anchorDate.value, delta * 7)
    selectedDay.value = formatDay(anchorDate.value)
  } else {
    const next = new Date(anchorDate.value.getFullYear(), anchorDate.value.getMonth() + delta, 1)
    anchorDate.value = next
    const today = new Date()
    selectedDay.value = formatDay(
      today.getFullYear() === next.getFullYear() && today.getMonth() === next.getMonth() ? today : next,
    )
  }
  miniMonth.value = new Date(anchorDate.value.getFullYear(), anchorDate.value.getMonth(), 1)
  void load()
}

function goToday(): void {
  const today = new Date()
  anchorDate.value = today
  selectedDay.value = formatDay(today)
  miniMonth.value = new Date(today.getFullYear(), today.getMonth(), 1)
  void load()
}

function setMode(next: CalendarViewMode): void {
  if (mode.value === next) return
  mode.value = next
  saveViewMode(next)
  if (next === 'month') {
    const current = dayFromKey(selectedDay.value)
    const anchor = anchorDate.value
    if (
      !current ||
      current.getFullYear() !== anchor.getFullYear() ||
      current.getMonth() !== anchor.getMonth()
    ) {
      selectedDay.value = formatDay(anchor)
    }
  }
  void nextTick(measureChipCapacity)
  void load()
}

function pickMiniDate(date: Date): void {
  anchorDate.value = date
  selectedDay.value = formatDay(date)
  miniMonth.value = new Date(date.getFullYear(), date.getMonth(), 1)
  void load()
}

function browseMiniMonth(date: Date): void {
  miniMonth.value = new Date(date.getFullYear(), date.getMonth(), 1)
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

function closeDetail(): void {
  selected.value = null
}

/** 月视图点选日期单元格：橙色选中状态跟随它，而不是固定「今天」。 */
function selectDay(cell: CalendarDay): void {
  selectedDay.value = cell.key
}

function selectCellEvent(cell: CalendarDay, event: CalendarEvent): void {
  selectedDay.value = cell.key
  select(event)
}

function openDescriptionLink(href: string | null): void {
  if (!href) return
  void openUrl(href).catch(() => {
    error.value = '打开链接失败，请重试'
  })
}

/** 展开某天被折叠的日程：浮层里列全，点哪条就选中哪条。 */
function openDayList(event: MouseEvent, cell: CalendarDay): void {
  menu.open = false
  dayList.open = true
  dayList.date = cell.date
  dayList.events = cell.events
  selectedDay.value = cell.key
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
  selectedDay.value = formatDay(dayList.date)
  select(event)
}

function openDayMenu(event: MouseEvent, date: Date): void {
  if (!account.value) return
  selectedDay.value = formatDay(date)
  dayList.open = false
  menu.open = true
  menu.date = date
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

function createFromDoubleClick(event: MouseEvent, date: Date): void {
  if ((event.target as HTMLElement).closest('button')) return
  selectedDay.value = formatDay(date)
  openCreate(date)
}

function openCreate(date: Date): void {
  if (mode.value === 'month') selectedDay.value = formatDay(date)
  openCreateAt(date, 9 * 60, false)
}

function openCreateAt(date: Date, minutes: number, allDay: boolean): void {
  if (!account.value) return
  form.open = true
  form.editingHref = ''
  form.summary = ''
  form.date = formatDay(date)
  form.endDate = formatDay(date)
  form.startTime = `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
  const endMinutes = Math.min(24 * 60, minutes + 60)
  if (endMinutes === 24 * 60) {
    form.endDate = formatDay(addDays(date, 1))
    form.endTime = '00:00'
  } else {
    form.endTime = `${pad(Math.floor(endMinutes / 60))}:${pad(endMinutes % 60)}`
  }
  form.allDay = allDay
  form.location = ''
  form.description = ''
  form.requiredAttendees = ''
  form.optionalAttendees = ''
  form.inviteHtml = ''
  form.canInvite = true
  form.error = ''
}

function openEdit(event: CalendarEvent): void {
  form.open = true
  form.editingHref = event.href
  form.summary = event.summary
  form.date = dateValue(event.startAt)
  form.startTime = timeValue(event.startAt)
  form.endTime = event.endAt ? timeValue(event.endAt) : timeValue(event.startAt + 3_600_000)
  form.allDay = event.allDay
  if (event.allDay && event.endAt) form.endDate = dateValue(event.endAt - DAY_MS)
  else form.endDate = event.endAt ? dateValue(event.endAt) : formatDay(new Date(event.startAt))
  form.location = event.location
  form.description = event.description
  form.requiredAttendees = event.attendees
    .filter((person) => !isOptionalRole(person.role))
    .map((person) => person.email)
    .join(', ')
  form.optionalAttendees = event.attendees
    .filter((person) => isOptionalRole(person.role))
    .map((person) => person.email)
    .join(', ')
  form.inviteHtml = event.inviteHtml || ''
  // 与 `isOrganizer` 一致：老数据没有 ORGANIZER 时按自己组织处理。
  const organizer = organizerEmail(event)
  const self = account.value?.email.trim().toLowerCase() || ''
  form.canInvite = Boolean(self) && (!organizer || organizer === self)
  form.error = ''
}

function closeForm(): void {
  if (!form.saving) form.open = false
}

function splitAddresses(value: string): string[] {
  return value.split(/[,;，；\s]+/).map((item) => item.trim()).filter(Boolean)
}

/** 合并两组参会人：必需在前，可选里与必需重复的自动移除（并回写输入框）。 */
function collectFormAttendees(): CalendarDraftAttendee[] {
  const required = splitAddresses(form.requiredAttendees)
  const optional = splitAddresses(form.optionalAttendees)
  const seen = new Set<string>()
  const out: CalendarDraftAttendee[] = []
  for (const email of required) {
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ email, role: 'REQ-PARTICIPANT' })
  }
  const keptOptional: string[] = []
  for (const email of optional) {
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    keptOptional.push(email)
    out.push({ email, role: 'OPT-PARTICIPANT' })
  }
  if (keptOptional.length !== optional.length) form.optionalAttendees = keptOptional.join(', ')
  return out
}

async function save(): Promise<void> {
  if (!account.value) return
  if (!form.summary.trim()) {
    form.error = '主题不能为空'
    return
  }
  if (!form.date || !form.endDate) {
    form.error = '请选择开始和结束日期'
    return
  }
  const attendees = collectFormAttendees()
  let startAt: number
  let endAt: number
  if (form.allDay) {
    startAt = localMs(form.date, '00:00')
    endAt = localMs(form.endDate, '00:00') + DAY_MS
    if (endAt <= startAt) {
      form.error = '结束日期不能早于开始日期'
      return
    }
  } else {
    if (!form.startTime || !form.endTime) {
      form.error = '请选择开始和结束时间'
      return
    }
    startAt = localMs(form.date, form.startTime)
    endAt = localMs(form.endDate, form.endTime)
    if (endAt <= startAt) {
      form.error = '结束时间必须晚于开始时间'
      return
    }
  }
  const inviteHtmlValue = form.canInvite ? sanitizeMailHtml(form.inviteHtml) : undefined
  const draft: CalendarDraft = {
    summary: form.summary.trim(),
    location: form.location.trim(),
    description: form.description.trim(),
    startAt,
    endAt,
    allDay: form.allDay,
    attendees,
    inviteHtml: inviteHtmlValue,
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
        await calendarSendInvite(account.value, saved.href, attendees, undefined, inviteHtmlValue || undefined)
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
  forward.htmlMessage = ''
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
    const html = sanitizeMailHtml(forward.htmlMessage)
    await calendarForward(account.value, selected.value.href, to, undefined, html || undefined)
    forward.open = false
    notice.value = '日程已转发'
  } catch (e) {
    forward.error = messageOf(e)
  } finally {
    forward.sending = false
  }
}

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
      else notice.value = result.notified ? `会议已撤销，已通知 ${result.notified} 位参会人` : '会议已撤销'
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
  selectedDay.value = formatDay(new Date(found.startAt))
  void router.replace({ path: '/calendar' })
  return true
}

function goToDeepLinkMonth(): void {
  const start = Number(route.query.start || 0)
  if (!Number.isFinite(start) || start <= 0) return
  const date = new Date(start)
  if (Number.isNaN(date.getTime())) return
  anchorDate.value = date
  selectedDay.value = formatDay(date)
  miniMonth.value = new Date(date.getFullYear(), date.getMonth(), 1)
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element) return false
  return element.isContentEditable || Boolean(element.closest('input, textarea, select, [contenteditable]'))
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (form.open) closeForm()
    else if (forward.open) closeForward()
    else if (dayList.open) closeDayList()
    else if (menu.open) closeMenu()
    else if (selected.value) closeDetail()
    return
  }
  if (event.isComposing || isEditableTarget(event.target)) return
  if (form.open || forward.open || dayList.open || menu.open) return
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    shiftMonth(-1)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    shiftMonth(1)
  } else if (event.key.toLowerCase() === 't') {
    goToday()
  } else if (event.key === '1') {
    setMode('week')
  } else if (event.key === '2') {
    setMode('month')
  } else if (event.key === '3') {
    setMode('agenda')
  }
}

watch(monthRows, () => void nextTick(measureChipCapacity))
watch(gridRef, (element, previous) => {
  if (previous) gridObserver?.unobserve(previous)
  if (element) gridObserver?.observe(element)
  void nextTick(measureChipCapacity)
})
watch(selected, () => {
  deleteArmed.value = false
  cancelArmed.value = false
  if (deleteTimer) clearTimeout(deleteTimer)
  if (cancelTimer) clearTimeout(cancelTimer)
})

onMounted(async () => {
  gridObserver = new ResizeObserver(() => measureChipCapacity())
  if (gridRef.value) gridObserver.observe(gridRef.value)
  window.addEventListener('keydown', onWindowKeydown)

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
  window.removeEventListener('keydown', onWindowKeydown)
  if (deleteTimer) clearTimeout(deleteTimer)
  if (cancelTimer) clearTimeout(cancelTimer)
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
  --event-bg: color-mix(in srgb, var(--event-color) 14%, var(--surface));
  display: grid;
  grid-template-columns: 56px 210px minmax(0, 1fr);
  height: 100%;
  min-height: 0;
  position: relative;
  overflow: hidden;
}
.calendar-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  border-right: 1px solid var(--border);
  background: var(--panel);
}
.sidebar-create {
  padding: calc(var(--titlebar-height) + 12px) 14px 12px;
}
button.primary,
button.ghost,
button.danger {
  min-height: 28px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
}
button.primary {
  border-color: var(--primary);
  background: var(--primary);
  color: #fff;
}
button.primary:hover:not(:disabled) {
  background: var(--primary-hover);
}
button.ghost:hover:not(:disabled) {
  background: var(--hover);
}
button:disabled {
  opacity: 0.55;
  cursor: default;
}
.create-button {
  width: 100%;
  height: 34px;
  font-weight: 600;
}
.create-button span {
  margin-right: 5px;
  font-size: 16px;
}
.sidebar-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 14px 7px;
}
.sidebar-section-head h4 {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
}
.side-icon {
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font-size: 16px;
}
.side-icon:hover {
  background: var(--hover);
  color: var(--text);
}
.collection-list {
  padding: 0 8px 10px;
}
.collection-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 5px 8px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
}
.collection-item:hover {
  background: var(--hover);
}
.collection-item.active {
  background: var(--primary-soft);
  color: var(--primary-soft-text);
}
.collection-dot {
  flex-shrink: 0;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--event-color);
}
.collection-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.collection-count {
  color: var(--text-muted);
  font-size: 10px;
}
.collection-empty {
  margin: 0;
  padding: 4px 16px 16px;
  color: var(--text-muted);
  font-size: 11px;
}
.sidebar-spacer {
  flex: 1;
  min-height: 12px;
}
.sync-card {
  margin: 10px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}
.sync-card > div {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 9px;
}
.sync-card strong {
  overflow: hidden;
  font-size: 11px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sync-card.failed strong {
  color: var(--danger);
}
.sync-indicator {
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--success);
}
.sync-card.failed .sync-indicator {
  background: var(--danger);
}
.sync-indicator.active {
  background: var(--primary);
}
.sync-card button {
  width: 100%;
}
.calendar-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
}
.cal-header {
  flex-shrink: 0;
  min-height: var(--titlebar-height);
  padding: 0 14px 0 20px;
  display: flex;
  align-items: center;
  gap: 9px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.cal-title {
  display: flex;
  align-items: baseline;
  gap: 9px;
  min-width: 0;
}
.cal-title h3 {
  margin: 0;
  overflow: hidden;
  font-size: 15px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.week-number {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: 10px;
}
.spacer {
  flex: 1;
  min-width: 4px;
}
.period-nav {
  display: flex;
  gap: 3px;
}
.period-nav button {
  min-width: 28px;
  padding: 0 8px;
}
.period-nav .today-button {
  padding: 0 10px;
}
.mode-switch {
  display: flex;
  flex-shrink: 0;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
}
.mode-switch button {
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
}
.mode-switch button.on {
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-weight: 600;
}
.banner {
  flex-shrink: 0;
  margin: 10px 18px 0;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  font-size: 12px;
}
.banner.error {
  border-color: var(--danger);
  color: var(--danger);
}
.banner.notice {
  border-color: var(--primary);
  color: var(--primary-soft-text);
}
.week-head {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  padding: 12px 14px 6px;
  color: var(--text-muted);
  font-size: 11px;
  text-align: center;
}
.month-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 1px;
  margin: 0 14px 12px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--border);
}
.day {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  min-height: 0;
  padding: 4px 5px;
  overflow: hidden;
  background: var(--surface);
  cursor: pointer;
}
.day.dim {
  background: color-mix(in srgb, var(--panel) 72%, var(--surface));
}
.day.dim .day-num {
  color: var(--text-muted);
  opacity: 0.58;
}
.day.weekend:not(.today):not(.selected) .day-num {
  color: var(--text-muted);
}
.day.selected {
  box-shadow: inset 0 0 0 2px var(--primary);
}
.day-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-height: 24px;
}
.day-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 23px;
  height: 23px;
  padding: 0 3px;
  border-radius: 50%;
  color: var(--text);
  font-size: 12px;
}
.day.today:not(.selected) .day-num {
  color: var(--primary);
  font-weight: 600;
}
.day.selected .day-num {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.calendar-event {
  border: none;
  background: var(--event-bg);
  color: var(--text);
}
.event-chip {
  display: block;
  width: 100%;
  flex-shrink: 0;
  padding: 2px 4px;
  overflow: hidden;
  border-left: 3px solid var(--event-color) !important;
  border-radius: 5px;
  font-size: 11px;
  line-height: 14px;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.event-chip:hover {
  box-shadow: inset 0 0 0 1px var(--event-color);
}
.event-chip.allday {
  background: color-mix(in srgb, var(--event-color) 22%, var(--surface));
}
.event-chip.declined {
  opacity: 0.55;
  text-decoration: line-through;
}
.chip-time {
  margin-right: 3px;
  color: var(--text-muted);
}
.more,
.day-add {
  flex-shrink: 0;
  height: 19px;
  padding: 0 5px;
  border: none;
  border-radius: 6px;
  background: var(--chip-bg);
  color: var(--chip-text);
  font-size: 10px;
  line-height: 18px;
}
.more:hover {
  background: var(--primary-soft);
  color: var(--primary-soft-text);
}
.day-add {
  width: 20px;
  padding: 0;
  background: transparent;
  opacity: 0;
}
.day:hover .day-add,
.day-add:focus-visible {
  opacity: 1;
}
.day-add:hover {
  background: var(--hover);
  color: var(--primary);
}
.hint {
  margin: 0 18px 12px;
  color: var(--text-muted);
  font-size: 12px;
}
.agenda-view {
  flex: 1;
  min-height: 0;
  margin: 12px 18px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}
.agenda-groups {
  max-width: 900px;
  margin: 0 auto;
  padding: 8px 22px 28px;
}
.agenda-group h4 {
  position: sticky;
  top: 0;
  z-index: 1;
  margin: 0;
  padding: 17px 4px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  color: var(--primary-soft-text);
  font-size: 13px;
  font-weight: 600;
}
.agenda-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 54px;
  padding: 8px 6px;
  border: none;
  border-bottom: 1px solid var(--divider);
  background: transparent;
  color: var(--text);
  text-align: left;
}
.agenda-item:hover {
  background: var(--hover);
}
.agenda-time {
  flex-shrink: 0;
  width: 105px;
  color: var(--text-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.agenda-color {
  align-self: stretch;
  flex-shrink: 0;
  width: 4px;
  border-radius: 3px;
  background: var(--event-color);
}
.agenda-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.agenda-content strong,
.agenda-location {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agenda-content strong {
  font-size: 13px;
  font-weight: 500;
}
.agenda-location,
.agenda-attendees {
  color: var(--text-muted);
  font-size: 11px;
}
.agenda-attendees,
.agenda-cancelled {
  flex-shrink: 0;
}
.agenda-cancelled {
  color: var(--danger);
  font-size: 11px;
}
.agenda-item.cancelled .agenda-content {
  opacity: 0.55;
  text-decoration: line-through;
}
.agenda-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  height: 100%;
  min-height: 260px;
  color: var(--text-muted);
}
.agenda-empty strong {
  color: var(--text);
  font-size: 15px;
}
.agenda-empty p {
  margin: 8px 0 18px;
  font-size: 12px;
}
.detail-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: color-mix(in srgb, var(--overlay) 45%, transparent);
}
.detail {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  width: 360px;
  max-width: calc(100vw - 40px);
  border-left: 1px solid var(--border);
  background: var(--panel);
  box-shadow: var(--shadow-2);
}
.detail-color {
  flex-shrink: 0;
  height: 4px;
  background: var(--event-color);
}
.detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: var(--titlebar-height);
  padding: 0 10px 0 18px;
  border-bottom: 1px solid var(--border);
}
.detail-head h4 {
  flex: 1;
  margin: 0;
  overflow: hidden;
  font-size: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.icon-btn {
  padding: 5px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
}
.icon-btn:hover {
  background: var(--hover);
  color: var(--text);
}
.detail-body {
  flex: 1;
  padding: 18px;
  overflow: auto;
  font-size: 12px;
}
.when {
  margin: 0 0 18px;
  color: var(--primary-soft-text);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
}
.line {
  display: flex;
  gap: 10px;
  margin: 0 0 12px;
  line-height: 1.5;
}
.line-label {
  flex-shrink: 0;
  width: 48px;
  color: var(--text-muted);
}
.line.warn {
  display: block;
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--warning-soft);
  color: var(--warning-text);
}
.detail-section {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.detail-section h5 {
  margin: 0 0 9px;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 500;
}
.desc {
  margin: 0;
  color: var(--text);
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.desc-link {
  color: var(--link);
  text-decoration: underline;
  text-underline-offset: 2px;
  word-break: break-all;
  cursor: pointer;
}
.desc-link:hover {
  color: var(--primary-hover);
}
.invite-rich {
  color: var(--text);
  font-size: 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.invite-rich :deep(p) {
  margin: 0 0 6px;
}
.invite-rich :deep(ul),
.invite-rich :deep(ol) {
  margin: 0 0 6px;
  padding-left: 20px;
}
.invite-rich :deep(a) {
  color: var(--link);
  text-decoration: underline;
  word-break: break-all;
}
.attendee {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
}
.who {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.attendee-meta {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
}
.role-tag {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-subtle);
  color: var(--text-muted);
  font-size: 10px;
}
.role-tag.optional {
  background: var(--warning-soft);
  color: var(--warning-text);
}
.state {
  flex-shrink: 0;
  color: var(--text-muted);
}
.detail-foot {
  flex-shrink: 0;
  padding: 12px 16px 16px;
  border-top: 1px solid var(--border);
}
.foot-hint {
  margin: 0 0 10px;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.4;
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 7px;
}
button.danger,
.detail-actions button.outline {
  border-color: var(--danger);
  background: transparent;
  color: var(--danger);
}
.detail-actions button.outline:hover {
  background: var(--danger-soft);
}
.mask {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay);
}
.dialog {
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 520px;
  max-width: calc(100vw - 32px);
  max-height: 90vh;
  padding: 20px 22px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: var(--shadow-2);
}
.forward-dialog {
  width: 460px;
}
.dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 7px;
}
.dialog h3 {
  margin: 0;
  font-size: 17px;
}
.dialog label {
  margin-top: 5px;
  color: var(--text-muted);
  font-size: 11px;
}
.dialog input,
.dialog textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
}
.dialog input:focus,
.dialog textarea:focus {
  border-color: var(--primary);
  outline: 2px solid var(--primary-soft);
}
.dialog label.check {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--text);
  font-size: 12px;
}
.dialog label.check input {
  width: auto;
  margin: 0;
}
.all-day-check {
  align-self: flex-start;
}
.date-time-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.date-time-grid fieldset {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: none;
}
.date-time-grid legend {
  margin-bottom: 6px;
  color: var(--text-muted);
  font-size: 11px;
}
.date-time-grid fieldset > div {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: 7px;
}
.date-time-grid fieldset > div.single-field {
  grid-template-columns: 1fr;
}
.field-hint {
  margin: -1px 0 2px;
  color: var(--text-muted);
  font-size: 10px;
}
.field-hint.warn {
  color: var(--warning-text);
}
.dialog .banner {
  margin: 6px 0 0;
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}
.forward-subject {
  margin: 0 0 5px;
  color: var(--text-muted);
  font-size: 12px;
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
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel);
  box-shadow: var(--shadow-2);
}
.context-menu button {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
}
.context-menu button:hover {
  background: var(--hover);
}
.day-popover {
  position: fixed;
  z-index: 111;
  display: flex;
  flex-direction: column;
  width: 280px;
  max-height: 360px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  box-shadow: var(--shadow-2);
}
.day-popover-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--divider);
  font-size: 12px;
  font-weight: 600;
}
.day-popover-list {
  padding: 4px;
  overflow-y: auto;
}
.day-popover-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-left: 3px solid var(--event-color);
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
}
.day-popover-item:hover {
  background: var(--hover);
}
.day-popover-item .time {
  flex-shrink: 0;
  width: 42px;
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
@media (prefers-color-scheme: dark) {
  .calendar-layout {
    --event-bg: color-mix(in srgb, var(--event-color) 24%, var(--surface));
  }
}
@media (max-width: 980px) {
  .calendar-layout {
    grid-template-columns: 56px 184px minmax(0, 1fr);
  }
  .cal-header {
    gap: 5px;
    padding-left: 12px;
  }
  .mode-switch button {
    padding: 0 7px;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .collection-item,
  .calendar-event,
  .agenda-item,
  .mode-switch button,
  .dialog {
    transition: background-color 120ms ease, box-shadow 120ms ease;
  }
}
</style>
