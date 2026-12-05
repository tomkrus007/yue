<template>
  <div class="update-mask" @click.self="ui.closeUpdate()" @keydown.esc="ui.closeUpdate()">
    <section
      ref="panel"
      class="update-panel"
      role="dialog"
      aria-modal="true"
      aria-label="检查更新"
      tabindex="-1"
    >
      <header>
        <div>
          <h3>检查更新</h3>
          <p class="sub">当前版本 {{ appVersion || '读取中…' }}</p>
        </div>
        <button class="secondary small" @click="ui.closeUpdate()" title="关闭" aria-label="关闭"><AppIcon name="close" /></button>
      </header>

      <div class="update-body">
        <label class="row">
          <span class="row-text">
            <strong>自动检查更新</strong>
            <small>启动后自动检查一次，之后按间隔定时检查。</small>
          </span>
          <input
            type="checkbox"
            class="toggle"
            role="switch"
            :checked="prefs.autoCheckUpdates"
            @change="toggleAutoCheck"
          />
        </label>

        <label v-if="prefs.autoCheckUpdates" class="row">
          <span class="row-text">
            <strong>检查间隔（小时）</strong>
            <small>支持小数，如 0.25 = 15 分钟、0.5 = 半小时；范围 0.1–24。</small>
          </span>
          <input
            type="number"
            class="update-interval"
            min="0.1"
            max="24"
            step="0.05"
            :value="prefs.updateCheckIntervalHours"
            @change="changeUpdateInterval"
          />
        </label>

        <label v-if="prefs.autoCheckUpdates" class="row">
          <strong>发现新版本时</strong>
          <select class="update-action" :value="prefs.updateAction" @change="changeUpdateAction">
            <option value="prompt">弹出窗口确认更新</option>
            <option value="silent">后台静默更新</option>
            <option value="badge">仅红点提醒</option>
          </select>
        </label>

        <div class="row column">
          <div class="row-actions">
            <button
              class="primary"
              :disabled="updates.busy || updates.state === 'restart-required'"
              @click="checkUpdates"
            >检查更新</button>
          </div>

          <p v-if="updates.state === 'checking'" class="muted">正在检查更新…</p>
          <p v-else-if="updates.state === 'up-to-date'" class="muted">已是最新版本。</p>
          <div v-else-if="updates.canInstall" class="update-available">
            <p>
              发现新版本 <strong>{{ updates.info?.version }}</strong>
              <template v-if="updates.info?.date">（{{ updates.info?.date?.slice(0, 10) }}）</template>
            </p>
            <p v-if="updates.info?.body" class="update-notes">{{ updates.info.body }}</p>
            <button class="primary" @click="installUpdate">{{ updates.state === 'error' ? '重试下载并安装' : '下载并安装' }}</button>
          </div>
          <div v-else-if="updates.state === 'downloading'" class="muted">
            正在下载… {{ formatBytes(updates.downloaded) }}<template v-if="updates.total"> / {{ formatBytes(updates.total) }}</template>
          </div>
          <p v-else-if="updates.state === 'installing'" class="muted">正在安装，完成后将重启应用…</p>
          <div v-else-if="updates.state === 'restart-required'" class="update-available">
            <p>更新已安装，请重启应用。</p>
            <button class="primary" @click="updates.restart()">重启应用</button>
          </div>
          <p v-if="updates.error" class="status error">{{ updates.error }}</p>
        </div>
      </div>

      <p class="about">
        YX 是云上越秀桌面端的复刻客户端。提醒记录随账号保存在本机数据库，
        退出登录会清除当前账号的数据。
      </p>

      <p v-if="note" :class="['status', noteKind]">{{ note }}</p>
    </section>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { getVersion } from '@tauri-apps/api/app'
import { usePreferencesStore, type UpdateAction } from '../stores/preferences'
import { useUiStore } from '../stores/ui'
import { useUpdatesStore } from '../stores/updates'

const prefs = usePreferencesStore()
const ui = useUiStore()
const updates = useUpdatesStore()
const panel = ref<HTMLElement | null>(null)
const appVersion = ref('')
const note = ref('')
const noteKind = ref<'ok' | 'error'>('ok')

onMounted(async () => {
  await prefs.load()
  getVersion().then((v) => { appVersion.value = v }).catch(() => {})
  panel.value?.focus()
})

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function toggleAutoCheck(event: Event) {
  const input = event.target as HTMLInputElement
  try {
    await prefs.setAutoCheckUpdates(input.checked)
    note.value = input.checked ? '已开启自动检查更新' : '已关闭自动检查更新'
    noteKind.value = 'ok'
  } catch (error) {
    input.checked = prefs.autoCheckUpdates
    note.value = `保存失败：${errorText(error)}`
    noteKind.value = 'error'
  }
}

async function changeUpdateAction(event: Event) {
  const select = event.target as HTMLSelectElement
  select.disabled = true
  try {
    await prefs.setUpdateAction(select.value as UpdateAction)
    note.value = '已保存更新方式'
    noteKind.value = 'ok'
  } catch (error) {
    select.value = prefs.updateAction
    note.value = `保存失败：${errorText(error)}`
    noteKind.value = 'error'
  } finally {
    select.disabled = false
  }
}

async function changeUpdateInterval(event: Event) {
  const input = event.target as HTMLInputElement
  const hours = Number(input.value)
  input.disabled = true
  try {
    if (!Number.isFinite(hours) || hours <= 0) {
      input.value = String(prefs.updateCheckIntervalHours)
      note.value = '请输入 0.1–24 之间的数字（单位：小时）'
      noteKind.value = 'error'
      return
    }
    await prefs.setUpdateCheckInterval(hours)
    input.value = String(prefs.updateCheckIntervalHours)
    note.value = `已改为每 ${formatInterval(prefs.updateCheckIntervalHours)} 检查一次`
    noteKind.value = 'ok'
  } catch (error) {
    input.value = String(prefs.updateCheckIntervalHours)
    note.value = `保存失败：${errorText(error)}`
    noteKind.value = 'error'
  } finally {
    input.disabled = false
  }
}

/** 小时数转成人话：不足 1 小时显示分钟。 */
function formatInterval(hours: number): string {
  return hours < 1 ? `${Math.round(hours * 60)} 分钟` : `${hours} 小时`
}

function checkUpdates() {
  void updates.check()
}

function installUpdate() {
  void updates.install()
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`
}
</script>

<style scoped>
.update-mask {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: var(--overlay);
  display: grid;
  place-items: center;
}
.update-panel {
  width: min(520px, 92vw);
  max-height: min(80vh, 720px);
  display: flex;
  flex-direction: column;
  padding: 20px;
  border-radius: 12px;
  background: var(--surface);
  box-shadow: var(--shadow-2);
  outline: none;
}
header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border);
}
h3 { font-size: 16px; }
.small { padding: 5px 12px; font-size: 12px; }
.sub, .about, .muted { color: var(--text-muted); font-size: 12px; }
.sub { margin-top: 4px; }
.update-body { flex: 1; overflow-y: auto; min-height: 0; padding: 16px 2px 4px; }
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
}
.row.column { flex-direction: column; align-items: stretch; gap: 10px; }
.row-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.row-text small { color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.update-action { width: auto; }
.update-interval { width: 92px; flex-shrink: 0; text-align: right; }
.row-actions { display: flex; gap: 8px; }
.update-available { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.update-notes {
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  max-height: 120px;
  overflow-y: auto;
}
.about {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--divider);
  line-height: 1.7;
}
.status { padding-top: 12px; font-size: 12px; color: var(--success); }
.status.error { color: var(--danger); }
.toggle {
  appearance: none;
  flex-shrink: 0;
  width: 38px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 11px;
  background: var(--border);
  position: relative;
  cursor: pointer;
  transition: background 0.15s;
}
.toggle::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  box-shadow: var(--shadow-1);
  transition: transform 0.15s;
}
.toggle:checked { background: var(--primary); }
.toggle:checked::after { transform: translateX(16px); }
.toggle:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
</style>
