<template>
  <section class="mini-calendar" aria-label="迷你月历">
    <header class="mini-head">
      <strong>{{ month.getFullYear() }} 年 {{ month.getMonth() + 1 }} 月</strong>
      <div class="mini-actions">
        <button type="button" title="上个月" aria-label="上个月" @click="shift(-1)">‹</button>
        <button type="button" class="mini-today" title="回到今天" @click="pickToday">今天</button>
        <button type="button" title="下个月" aria-label="下个月" @click="shift(1)">›</button>
      </div>
    </header>
    <div class="mini-weekdays">
      <span v-for="label in weekLabels" :key="label">{{ label }}</span>
    </div>
    <div class="mini-grid">
      <button
        v-for="cell in cells"
        :key="cell.key"
        type="button"
        class="mini-day"
        :class="{
          dim: !cell.inMonth,
          weekend: cell.weekend,
          anchored: isAnchored(cell.date),
        }"
        :title="cell.label"
        @click="emit('pick', cell.date)"
      >
        <span class="mini-number" :class="{ today: cell.isToday }">{{ cell.day }}</span>
        <span v-if="cell.events.length" class="event-dot" aria-label="有日程"></span>
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { CalendarEvent } from '../../services/calendar'
import {
  buildMonthDays,
  mondayOf,
  sameDay,
  type CalendarViewMode,
} from '../../services/calendarView'

const props = defineProps<{
  month: Date
  anchor: Date
  mode: CalendarViewMode
  events: CalendarEvent[]
}>()

const emit = defineEmits<{
  (event: 'pick', date: Date): void
  (event: 'browse', date: Date): void
}>()

const weekLabels = ['一', '二', '三', '四', '五', '六', '日']
const month = ref(new Date(props.month.getFullYear(), props.month.getMonth(), 1))
const cells = computed(() => buildMonthDays(month.value, props.events))

watch(
  () => props.month,
  (value) => {
    month.value = new Date(value.getFullYear(), value.getMonth(), 1)
  },
)

function shift(delta: number): void {
  month.value = new Date(month.value.getFullYear(), month.value.getMonth() + delta, 1)
  emit('browse', month.value)
}

function pickToday(): void {
  const today = new Date()
  month.value = new Date(today.getFullYear(), today.getMonth(), 1)
  emit('browse', month.value)
  emit('pick', today)
}

function isAnchored(date: Date): boolean {
  if (props.mode === 'week') return sameDay(mondayOf(date), mondayOf(props.anchor))
  return sameDay(date, props.anchor)
}
</script>

<style scoped>
.mini-calendar {
  padding: 12px 12px 14px;
  border-bottom: 1px solid var(--border);
}
.mini-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  margin-bottom: 10px;
}
.mini-head strong {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.mini-actions {
  display: flex;
  align-items: center;
  gap: 1px;
}
.mini-actions button {
  min-width: 22px;
  height: 22px;
  padding: 0 4px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 22px;
}
.mini-actions button.mini-today {
  font-size: 10px;
}
.mini-actions button:hover {
  background: var(--hover);
  color: var(--text);
}
.mini-weekdays,
.mini-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  text-align: center;
}
.mini-weekdays {
  margin-bottom: 3px;
  color: var(--text-muted);
  font-size: 10px;
}
.mini-day {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  height: 27px;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  font-size: 11px;
}
.mini-day:hover {
  background: var(--hover);
}
.mini-day.dim {
  color: var(--text-muted);
  opacity: 0.55;
}
.mini-day.weekend:not(.dim) {
  color: var(--text-muted);
}
.mini-day.anchored {
  background: var(--primary-soft);
}
.mini-number {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  border-radius: 50%;
}
.mini-number.today {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.event-dot {
  position: absolute;
  bottom: 1px;
  left: 50%;
  width: 3px;
  height: 3px;
  transform: translateX(-50%);
  border-radius: 50%;
  background: var(--primary);
}
.mini-day.anchored .event-dot,
.mini-number.today + .event-dot {
  background: var(--primary-soft-text);
}
@media (prefers-reduced-motion: no-preference) {
  .mini-day,
  .mini-actions button {
    transition: background-color 120ms ease;
  }
}
</style>
