<template>
  <main class="reminder-page">
    <template v-if="seed">
      <header class="reminder-head">
        <span class="reminder-icon" aria-hidden="true">🔔</span>
        <div class="reminder-heading">
          <h1>日程提醒</h1>
          <p class="when">{{ seed.whenText }}</p>
        </div>
      </header>

      <section class="event-card">
        <h2>{{ seed.summary }}</h2>
        <p class="meta">
          {{ seed.rangeText }}<template v-if="seed.location"> · {{ seed.location }}</template>
        </p>
      </section>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <footer class="actions">
        <button type="button" class="ghost" :disabled="busy" @click="openEvent">查看日程</button>
        <button type="button" class="ghost danger" :disabled="busy" @click="cancelReminder">取消提醒</button>
        <div ref="snoozeWrap" class="snooze-wrap">
          <button
            type="button"
            class="primary"
            :disabled="busy || !seed.snoozeOptions.length"
            aria-haspopup="menu"
            :aria-expanded="menuOpen"
            @click="toggleMenu"
          >
            推迟提醒 <span class="caret" aria-hidden="true">▾</span>
          </button>
          <div v-if="menuOpen" class="snooze-menu" role="menu" aria-label="推迟提醒">
            <button
              v-for="minutes in seed.snoozeOptions"
              :key="minutes"
              type="button"
              role="menuitem"
              @click="snooze(minutes)"
            >{{ formatMinutes(minutes) }}后提醒</button>
          </div>
        </div>
      </footer>
    </template>

    <p v-else-if="loading" class="empty">正在准备提醒…</p>
    <div v-else class="empty">
      <p>{{ error || '提醒信息已失效' }}</p>
      <button type="button" class="ghost" @click="closeWindow">关闭窗口</button>
    </div>
  </main>
</template>

<script setup lang="ts">
/**
 * 独立日程提醒窗口（每个日程一个独立窗口）。
 *
 * 窗口内容由 Rust 按窗口标签暂存后取回；「取消提醒 / 推迟提醒 / 查看日程」
 * 通过事件通知主窗口更新提醒记录并关闭本窗口。
 */
import { onMounted, onUnmounted, ref } from 'vue'
import {
  closeCalendarReminderWindow,
  loadCalendarReminderSeed,
  notifyCalendarReminderAction,
  type CalendarReminderAction,
  type CalendarReminderSeed,
} from '../services/calendarReminderWindow'

const seed = ref<CalendarReminderSeed | null>(null)
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const menuOpen = ref(false)
const snoozeWrap = ref<HTMLElement | null>(null)

function formatMinutes(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时`
  if (minutes > 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  return `${minutes} 分钟`
}

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function toggleMenu(): void {
  if (busy.value || !seed.value?.snoozeOptions.length) return
  menuOpen.value = !menuOpen.value
}

function onDocumentClick(event: MouseEvent): void {
  if (!menuOpen.value) return
  const target = event.target as Node | null
  if (snoozeWrap.value && target && snoozeWrap.value.contains(target)) return
  menuOpen.value = false
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && menuOpen.value) {
    event.preventDefault()
    menuOpen.value = false
  }
}

async function sendAction(action: CalendarReminderAction, minutes?: number): Promise<void> {
  const item = seed.value
  if (!item || busy.value) return
  busy.value = true
  error.value = ''
  menuOpen.value = false
  try {
    await notifyCalendarReminderAction({
      id: item.id,
      action,
      ...(minutes === undefined ? {} : { minutes }),
      href: item.href,
      startAt: item.startAt,
      collection: item.collection,
    })
  } catch (e) {
    error.value = `操作失败：${messageOf(e)}`
    busy.value = false
    return
  }
  await closeCalendarReminderWindow().catch(() => {})
}

function cancelReminder(): void {
  void sendAction('cancel')
}

function snooze(minutes: number): void {
  void sendAction('snooze', minutes)
}

function openEvent(): void {
  void sendAction('open')
}

function closeWindow(): void {
  void closeCalendarReminderWindow().catch(() => {})
}

onMounted(async () => {
  document.addEventListener('click', onDocumentClick)
  window.addEventListener('keydown', onKeydown)
  try {
    seed.value = await loadCalendarReminderSeed()
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    loading.value = false
  }
})

onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<style scoped>
.reminder-page {
  min-height: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  background: var(--bg);
  color: var(--text);
}
.reminder-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.reminder-icon {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  flex-shrink: 0;
  border-radius: 50%;
  background: var(--primary-soft);
  font-size: 18px;
}
.reminder-heading h1 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.when {
  margin: 2px 0 0;
  color: var(--primary-soft-text);
  font-size: 12px;
  font-weight: 600;
}
.event-card {
  flex: 1;
  min-height: 0;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  overflow-y: auto;
}
.event-card h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.meta {
  margin: 8px 0 0;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
  line-height: 1.4;
}
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
button {
  padding: 7px 12px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.2;
  cursor: pointer;
}
button:hover:not(:disabled) {
  background: var(--hover);
}
button:disabled {
  opacity: 0.55;
  cursor: default;
}
button.primary {
  border-color: var(--primary);
  background: var(--primary);
  color: #fff;
}
button.primary:hover:not(:disabled) {
  background: var(--primary-hover);
}
button.ghost {
  background: var(--surface);
}
button.danger {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 35%, var(--border));
}
.snooze-wrap {
  position: relative;
  margin-left: auto;
}
.caret {
  margin-left: 2px;
  font-size: 10px;
}
.snooze-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 10;
  min-width: 150px;
  max-height: 210px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  box-shadow: var(--shadow-2);
}
.snooze-menu button {
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  text-align: left;
  white-space: nowrap;
}
.snooze-menu button:hover {
  background: var(--hover);
}
.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin: 0;
  color: var(--text-muted);
  font-size: 13px;
  text-align: center;
}
</style>
