<template>
  <section class="week-view" aria-label="周日程网格">
    <div class="week-calendar-head">
      <div class="time-gutter-head"></div>
      <div
        v-for="day in days"
        :key="day.key"
        class="week-day-head"
        :class="{ today: isToday(day.date), weekend: day.weekend }"
      >
        <span>周{{ weekLabels[day.date.getDay() === 0 ? 6 : day.date.getDay() - 1] }}</span>
        <strong>{{ day.day }}</strong>
      </div>
    </div>

    <div class="all-day-row">
      <div class="all-day-label">全天</div>
      <div
        v-for="day in days"
        :key="day.key"
        class="all-day-cell"
        :class="{ today: isToday(day.date) }"
        :title="`${day.label}，点击空白新建全天日程`"
        @click="emit('create', day.date, 0, true)"
      >
        <button
          v-for="event in allDayEvents(day)"
          :key="`${event.href}-${event.startAt}`"
          type="button"
          class="all-day-event calendar-event"
          :class="{ cancelled: event.status === 'CANCELLED' }"
          :style="eventColorStyle(event)"
          :title="`${event.summary}${event.location ? ' @ ' + event.location : ''}`"
          @click.stop="emit('select', event)"
        >
          <span v-if="isCrossDayEvent(event)" class="continue-mark">↔</span>
          {{ event.summary }}
        </button>
      </div>
    </div>

    <div ref="scrollRef" class="week-scroll">
      <div class="week-time-body" :style="{ height: `${24 * hourHeight}px` }">
        <div class="time-gutter">
          <span
            v-for="hour in 24"
            :key="hour"
            class="hour-label"
            :class="{ first: hour === 1 }"
            :style="{ top: `${(hour - 1) * hourHeight}px` }"
          >
            {{ String(hour - 1).padStart(2, '0') }}:00
          </span>
        </div>
        <div
          v-for="day in days"
          :key="day.key"
          class="time-day-column"
          :class="{ today: isToday(day.date), weekend: day.weekend }"
          @click="createTimed($event, day.date)"
        >
          <span
            v-for="line in 48"
            :key="line"
            class="time-line"
            :class="{ half: line % 2 === 0 }"
            :style="{ top: `${(line - 1) * hourHeight / 2}px` }"
          ></span>
          <button
            v-for="layout in layouts(day)"
            :key="`${layout.event.href}-${layout.event.startAt}`"
            type="button"
            class="timed-event calendar-event"
            :class="{ cancelled: layout.event.status === 'CANCELLED' }"
            :style="eventStyle(layout)"
            :title="`${layout.event.summary}${layout.event.location ? ' @ ' + layout.event.location : ''}`"
            @click.stop="emit('select', layout.event)"
          >
            <span class="timed-time">
              {{ layout.continuesBefore ? '‹ ' : '' }}{{ shortRange(layout) }}{{ layout.continuesAfter ? ' ›' : '' }}
            </span>
            <strong>{{ layout.event.summary }}</strong>
            <span v-if="layout.height >= 44 && layout.event.location" class="timed-location">
              {{ layout.event.location }}
            </span>
          </button>
          <div
            v-if="isToday(day.date)"
            class="now-line"
            :style="{ top: `${nowMinutes / 60 * hourHeight}px` }"
            aria-label="当前时间"
          >
            <span></span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CalendarEvent } from '../../services/calendar'
import {
  HOUR_HEIGHT,
  eventColorStyle,
  isCrossDayEvent,
  layoutTimedEvents,
  sameDay,
  timeValue,
  type CalendarDay,
  type TimedEventLayout,
} from '../../services/calendarView'

const props = defineProps<{ days: CalendarDay[] }>()
const emit = defineEmits<{
  (event: 'select', value: CalendarEvent): void
  (event: 'create', date: Date, minutes: number, allDay: boolean): void
}>()

const weekLabels = ['一', '二', '三', '四', '五', '六', '日']
const hourHeight = HOUR_HEIGHT
const scrollRef = ref<HTMLElement | null>(null)
const now = ref(Date.now())
let nowTimer: ReturnType<typeof setInterval> | null = null

const nowMinutes = computed(() => {
  const date = new Date(now.value)
  return date.getHours() * 60 + date.getMinutes()
})

function isToday(date: Date): boolean {
  return sameDay(date, now.value)
}

function allDayEvents(day: CalendarDay): CalendarEvent[] {
  // 只有全天事件进全天行；跨午夜的定时事件在时间网格中按天截断显示，避免重复出现两次。
  return day.events.filter((event) => event.allDay)
}

function layouts(day: CalendarDay): TimedEventLayout[] {
  return layoutTimedEvents(day.events, day.date)
}

function eventStyle(layout: TimedEventLayout): Record<string, string> {
  return {
    ...eventColorStyle(layout.event),
    top: `${layout.top}px`,
    height: `${layout.height}px`,
    left: `calc(${layout.left}% + 2px)`,
    width: `calc(${layout.width}% - 4px)`,
  }
}

function shortRange(layout: TimedEventLayout): string {
  return `${timeValue(layout.segmentStart)}–${timeValue(layout.segmentEnd)}`
}

function createTimed(event: MouseEvent, date: Date): void {
  const column = event.currentTarget as HTMLElement
  const offsetY = Math.max(0, Math.min(event.clientY - column.getBoundingClientRect().top, 24 * hourHeight - 1))
  const minutes = Math.min(23 * 60 + 30, Math.floor(offsetY / (hourHeight / 2)) * 30)
  emit('create', date, minutes, false)
}

function scrollToWorkingHours(): void {
  if (scrollRef.value) scrollRef.value.scrollTop = 8 * hourHeight - 18
}

watch(
  () => props.days[0]?.key,
  () => void nextTick(scrollToWorkingHours),
)

onMounted(() => {
  scrollToWorkingHours()
  nowTimer = setInterval(() => {
    now.value = Date.now()
  }, 30_000)
})

onUnmounted(() => {
  if (nowTimer) clearInterval(nowTimer)
  nowTimer = null
})
</script>

<style scoped>
.week-view {
  --event-bg: color-mix(in srgb, var(--event-color) 14%, var(--surface));
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  margin: 10px 14px 12px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}
.week-calendar-head,
.all-day-row,
.week-time-body {
  display: grid;
  grid-template-columns: 58px repeat(7, minmax(0, 1fr));
}
.week-calendar-head {
  flex-shrink: 0;
  min-height: 56px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.time-gutter-head {
  border-right: 1px solid var(--border);
}
.week-day-head {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 0;
  color: var(--text-muted);
  font-size: 11px;
}
.week-day-head strong {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  color: var(--text);
  font-size: 16px;
  font-weight: 500;
}
.week-day-head.today strong {
  background: var(--primary);
  color: #fff;
}
.week-day-head.today span {
  color: var(--primary-soft-text);
}
.all-day-row {
  flex-shrink: 0;
  min-height: 34px;
  max-height: 86px;
  overflow-y: auto;
  border-bottom: 1px solid var(--border);
}
.all-day-label {
  padding: 9px 8px;
  border-right: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 10px;
  text-align: right;
}
.all-day-cell {
  min-width: 0;
  min-height: 34px;
  padding: 3px;
  border-right: 1px solid var(--divider);
}
.all-day-cell:last-child,
.time-day-column:last-child {
  border-right: none;
}
.all-day-cell.today {
  background: var(--primary-soft);
}
.calendar-event {
  border: none;
  background: var(--event-bg);
  color: var(--text);
}
.calendar-event.cancelled {
  opacity: 0.52;
  text-decoration: line-through;
}
.all-day-event {
  display: block;
  width: 100%;
  margin-bottom: 2px;
  padding: 3px 5px;
  overflow: hidden;
  border-left: 3px solid var(--event-color);
  border-radius: 5px;
  font-size: 11px;
  line-height: 15px;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.all-day-event:hover,
.timed-event:hover {
  filter: brightness(0.98);
  box-shadow: inset 0 0 0 1px var(--event-color);
}
.continue-mark {
  margin-right: 3px;
  color: var(--event-color);
}
.week-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-color: var(--scrollbar) transparent;
}
.week-time-body {
  position: relative;
}
.time-gutter {
  position: relative;
  border-right: 1px solid var(--border);
  background: var(--panel);
}
.hour-label {
  position: absolute;
  right: 7px;
  transform: translateY(-50%);
  color: var(--text-muted);
  font-size: 10px;
  line-height: 12px;
}
.hour-label.first {
  transform: translateY(2px);
}
.time-day-column {
  position: relative;
  min-width: 0;
  border-right: 1px solid var(--border);
  background: var(--surface);
  cursor: crosshair;
}
.time-day-column.weekend {
  background: color-mix(in srgb, var(--panel) 42%, var(--surface));
}
.time-day-column.today {
  background: color-mix(in srgb, var(--primary-soft) 38%, var(--surface));
}
.time-line {
  position: absolute;
  right: 0;
  left: 0;
  height: 1px;
  background: var(--border);
  pointer-events: none;
}
.time-line.half {
  background: var(--divider);
}
.timed-event {
  position: absolute;
  z-index: 2;
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 3px 5px 3px 7px;
  overflow: hidden;
  border-left: 3px solid var(--event-color);
  border-radius: 6px;
  cursor: pointer;
  font-size: 10px;
  line-height: 13px;
  text-align: left;
}
.timed-event strong {
  overflow: hidden;
  font-size: 11px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.timed-time,
.timed-location {
  overflow: hidden;
  color: var(--text-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.timed-location {
  margin-top: 1px;
}
.now-line {
  position: absolute;
  right: 0;
  left: 0;
  z-index: 4;
  height: 2px;
  background: var(--danger);
  pointer-events: none;
}
.now-line span {
  position: absolute;
  top: -3px;
  left: -4px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--danger);
}
@media (prefers-color-scheme: dark) {
  .week-view {
    --event-bg: color-mix(in srgb, var(--event-color) 24%, var(--surface));
  }
}
@media (prefers-reduced-motion: no-preference) {
  .calendar-event {
    transition: filter 120ms ease, box-shadow 120ms ease;
  }
}
</style>
