import type { CalendarEvent } from './calendar'

export type CalendarViewMode = 'week' | 'month' | 'agenda'

export interface CalendarDay {
  key: string
  date: Date
  day: number
  label: string
  inMonth: boolean
  isToday: boolean
  weekend: boolean
  events: CalendarEvent[]
}

export interface TimedEventLayout {
  event: CalendarEvent
  top: number
  height: number
  left: number
  width: number
  column: number
  columns: number
  segmentStart: number
  segmentEnd: number
  continuesBefore: boolean
  continuesAfter: boolean
}

export const DAY_MS = 86_400_000
export const HOUR_HEIGHT = 56
export const MIN_EVENT_HEIGHT = 20

export function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

export function formatDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function timeValue(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function localMs(date: string, time: string): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year, (month || 1) - 1, day || 1, hour || 0, minute || 0, 0, 0).getTime()
}

export function startOfDay(date: Date | number): Date {
  const value = new Date(date)
  return new Date(value.getFullYear(), value.getMonth(), value.getDate())
}

export function addDays(date: Date, amount: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + amount)
}

export function sameDay(left: Date | number, right: Date | number): boolean {
  const a = new Date(left)
  const b = new Date(right)
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function mondayOf(date: Date): Date {
  const day = startOfDay(date)
  return addDays(day, -((day.getDay() + 6) % 7))
}

export function eventEndAt(event: CalendarEvent): number {
  return event.endAt ?? event.startAt + 3_600_000
}

export function isCrossDayEvent(event: CalendarEvent): boolean {
  if (!event.endAt) return false
  return event.endAt > addDays(startOfDay(event.startAt), 1).getTime()
}

export function eventsForDay(events: CalendarEvent[], date: Date): CalendarEvent[] {
  const dayStart = startOfDay(date).getTime()
  const dayEnd = addDays(date, 1).getTime()
  return events
    .filter((event) => event.startAt < dayEnd && eventEndAt(event) > dayStart)
    .sort((left, right) => {
      if (left.allDay !== right.allDay) return left.allDay ? -1 : 1
      return left.startAt - right.startAt || left.summary.localeCompare(right.summary, 'zh-CN')
    })
}

function makeDay(date: Date, month: number, events: CalendarEvent[], today: Date): CalendarDay {
  return {
    key: formatDay(date),
    date,
    day: date.getDate(),
    label: `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`,
    inMonth: date.getMonth() === month,
    isToday: sameDay(date, today),
    weekend: date.getDay() === 0 || date.getDay() === 6,
    events: eventsForDay(events, date),
  }
}

export function monthGridDates(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1)
  const start = mondayOf(first)
  return Array.from({ length: 42 }, (_, index) => addDays(start, index))
}

export function buildMonthDays(month: Date, events: CalendarEvent[], today = new Date()): CalendarDay[] {
  return monthGridDates(month).map((date) => makeDay(date, month.getMonth(), events, today))
}

export function buildWeekDays(anchor: Date, events: CalendarEvent[], today = new Date()): CalendarDay[] {
  const monday = mondayOf(anchor)
  return Array.from({ length: 7 }, (_, index) => {
    const date = addDays(monday, index)
    return makeDay(date, date.getMonth(), events, today)
  })
}

export function visibleLoadRange(anchor: Date, mode: CalendarViewMode, miniMonth: Date): {
  start: number
  end: number
} {
  const dates = [
    ...monthGridDates(anchor),
    ...monthGridDates(miniMonth),
    ...(mode === 'week' ? buildWeekDays(anchor, []).map((day) => day.date) : []),
  ]
  const first = dates.reduce((value, date) => (date < value ? date : value), dates[0])
  const last = dates.reduce((value, date) => (date > value ? date : value), dates[0])
  return { start: startOfDay(first).getTime(), end: addDays(last, 1).getTime() }
}

/**
 * 将一天内的非全天事件切成时间段，并为相互重叠的事件聚类分栏。
 * 跨天事件在每一天都 clamp 到 00:00–24:00；没有结束时间时按一小时计算。
 */
export function layoutTimedEvents(events: CalendarEvent[], date: Date): TimedEventLayout[] {
  const dayStart = startOfDay(date).getTime()
  const dayEnd = addDays(date, 1).getTime()
  const segments = events
    .filter((event) => !event.allDay)
    .map((event) => {
      const end = eventEndAt(event)
      return {
        event,
        start: Math.max(dayStart, event.startAt),
        end: Math.min(dayEnd, Math.max(event.startAt, end)),
        originalEnd: end,
      }
    })
    .filter((segment) => segment.event.startAt < dayEnd && segment.originalEnd > dayStart)
    .map((segment) => ({
      ...segment,
      end: Math.max(segment.start, segment.end),
    }))
    .sort((left, right) => left.start - right.start || left.end - right.end)

  const clusters: (typeof segments)[] = []
  let cluster: typeof segments = []
  let clusterEnd = -1
  for (const segment of segments) {
    if (cluster.length && segment.start >= clusterEnd) {
      clusters.push(cluster)
      cluster = []
      clusterEnd = -1
    }
    cluster.push(segment)
    clusterEnd = Math.max(clusterEnd, segment.end)
  }
  if (cluster.length) clusters.push(cluster)

  return clusters.flatMap((items) => {
    const columnEnds: number[] = []
    const placed = items.map((item) => {
      let column = columnEnds.findIndex((end) => end <= item.start)
      if (column < 0) column = columnEnds.length
      columnEnds[column] = item.end
      return { item, column }
    })
    const columns = Math.max(1, columnEnds.length)
    return placed.map(({ item, column }) => {
      const top = ((item.start - dayStart) / 3_600_000) * HOUR_HEIGHT
      const durationHeight = ((item.end - item.start) / 3_600_000) * HOUR_HEIGHT
      return {
        event: item.event,
        top,
        height: Math.min(Math.max(MIN_EVENT_HEIGHT, durationHeight), 24 * HOUR_HEIGHT - top),
        left: (column / columns) * 100,
        width: 100 / columns,
        column,
        columns,
        segmentStart: item.start,
        segmentEnd: item.end,
        continuesBefore: item.event.startAt < dayStart,
        continuesAfter: item.originalEnd > dayEnd,
      }
    })
  })
}

const eventColors = ['#4f7cac', '#7b6ea8', '#4c8c78', '#b2784f', '#a86678', '#607d8b']

export function eventColorStyle(event: CalendarEvent): Record<string, string> {
  const key = event.href || event.uid || event.summary
  let hash = 2166136261
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return { '--event-color': eventColors[(hash >>> 0) % eventColors.length] }
}

export function isoWeekNumber(date: Date): number {
  const value = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const day = value.getUTCDay() || 7
  value.setUTCDate(value.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(value.getUTCFullYear(), 0, 1))
  return Math.ceil(((value.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7)
}

export function readViewMode(): CalendarViewMode {
  try {
    const value = localStorage.getItem('yx.calendar.view.mode')
    return value === 'week' || value === 'agenda' || value === 'month' ? value : 'month'
  } catch {
    return 'month'
  }
}

export function saveViewMode(mode: CalendarViewMode): void {
  try {
    localStorage.setItem('yx.calendar.view.mode', mode)
  } catch {
    // 偏好写入失败不影响视图切换。
  }
}
