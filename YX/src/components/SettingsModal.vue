<template>
  <div class="settings-mask" @click.self="ui.closeSettings()" @keydown.esc="ui.closeSettings()">
    <section
      ref="panel"
      class="settings-panel"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      tabindex="-1"
    >
      <header>
        <div>
          <h3>设置</h3>
          <p class="sub">配置保存在本机，重启应用后继续生效。</p>
        </div>
        <button class="secondary small" @click="ui.closeSettings()" title="关闭" aria-label="关闭"><AppIcon name="close" /></button>
      </header>

      <div class="settings-body">
        <section class="group">
          <h4>提醒</h4>
          <label class="row">
            <span class="row-text">
              <strong>@ 提醒中心</strong>
              <small>关闭后隐藏导航栏的 @ 入口，不再统计待处理提醒；历史记录会保留。</small>
            </span>
            <input
              type="checkbox"
              class="toggle"
              role="switch"
              :checked="prefs.mentionCenter"
              @change="toggleMention"
            />
          </label>
          <label v-if="caps?.message_sound !== false" class="row">
            <span class="row-text">
              <strong>消息提示音</strong>
              <small>收到新消息时播放系统提示音。</small>
            </span>
            <input
              type="checkbox"
              class="toggle"
              role="switch"
              :checked="prefs.messageSound"
              @change="toggleSound"
            />
          </label>
          <label class="row">
            <span class="row-text">
              <strong>日程提醒</strong>
              <small>日程开始前为每个日程弹出独立提醒窗口，可在窗口中取消提醒或推迟提醒（推迟分钟数不超过这里的提前时间）；全天日程不提醒。</small>
            </span>
            <input
              type="checkbox"
              class="toggle"
              role="switch"
              :checked="prefs.calendarReminder"
              @change="toggleCalendarReminder"
            />
          </label>
          <div class="row column">
            <span class="row-text">
              <strong>日程提前提醒时间</strong>
              <small>开始前多少分钟弹出提醒，默认 15 分钟；可设置 1–10080 分钟（7 天）。</small>
            </span>
            <div class="reminder-time">
              <input
                v-model="reminderMinutes"
                type="number"
                min="1"
                max="10080"
                step="1"
                :disabled="!prefs.calendarReminder || reminderSaving"
                aria-label="日程提前提醒分钟数"
                @keydown.enter.prevent="saveCalendarReminderMinutes"
              />
              <span>分钟</span>
              <button
                class="secondary small"
                :disabled="!prefs.calendarReminder || reminderSaving"
                @click="saveCalendarReminderMinutes"
              >{{ reminderSaving ? '保存中…' : '保存' }}</button>
            </div>
            <small class="muted">{{ reminderMinutesHint }}</small>
          </div>
        </section>

        <section class="group">
          <h4>导航栏</h4>
          <div class="row column">
            <span class="row-text">
              <strong>图标显示与顺序</strong>
              <small>勾选要在左侧导航栏显示的图标，用上下箭头调整展示顺序；设置保存在本机并立即生效。</small>
            </span>
            <ul class="nav-config">
              <li
                v-for="(item, index) in prefs.navItems"
                :key="item.id"
                :class="{ hidden: !item.visible }"
              >
                <label>
                  <input
                    type="checkbox"
                    :checked="item.visible"
                    :disabled="navSaving"
                    @change="onNavVisibleChange(item.id, $event)"
                  />
                  <span>{{ NAV_ITEM_LABELS[item.id] }}</span>
                </label>
                <div class="nav-order">
                  <button
                    class="secondary small"
                    title="上移"
                    aria-label="上移"
                    :disabled="navSaving || index === 0"
                    @click="moveNavItem(index, -1)"
                  >↑</button>
                  <button
                    class="secondary small"
                    title="下移"
                    aria-label="下移"
                    :disabled="navSaving || index === prefs.navItems.length - 1"
                    @click="moveNavItem(index, 1)"
                  >↓</button>
                </div>
              </li>
            </ul>
            <div class="row-actions">
              <button
                class="secondary small"
                :disabled="navSaving || !prefs.navItemsCustomized"
                @click="resetNavItems"
              >恢复默认</button>
            </div>
          </div>
        </section>

        <section class="group">
          <h4>应用</h4>
          <label class="row">
            <span class="row-text">
              <strong>用系统浏览器打开应用</strong>
              <small>
                默认在应用窗口内打开（写入登录 Cookie，免二次登录）；个别应用只兼容浏览器时可打开此开关，浏览器里可能需要单独登录一次。
              </small>
            </span>
            <input
              type="checkbox"
              class="toggle"
              role="switch"
              :checked="prefs.appOpenInBrowser"
              @change="toggleAppOpenInBrowser"
            />
          </label>
        </section>

        <section class="group">
          <h4>文件</h4>
          <div class="row column">
            <span class="row-text">
              <strong>下载目录</strong>
              <small>聊天附件和云盘文件默认保存到这里，路径不存在时会自动创建。</small>
            </span>
            <code class="path">{{ prefs.downloadDir || '读取中…' }}</code>
            <div class="row-actions">
              <button class="secondary small" @click="chooseDownloadDir">选择目录</button>
              <button
                class="secondary small"
                :disabled="!prefs.downloadDirCustomized"
                @click="resetDownloadDir"
              >恢复默认</button>
            </div>
            <small v-if="prefs.downloadDirCustomized" class="muted">
              默认位置：{{ prefs.downloadDirDefault }}
            </small>
          </div>
        </section>

        <section class="group">
          <h4>AI 助手</h4>
          <label class="row">
            <span class="row-text">
              <strong>启用 AI 助手</strong>
              <small>使用你配置的 OpenAI 兼容模型服务，配置按当前账号隔离。云盘与 IM 用户搜索会把关键词发到对应服务；邮件、聊天、日程等本地检索不出机。</small>
            </span>
            <input v-model="aiEnabled" type="checkbox" class="toggle" role="switch" :disabled="aiLoading" />
          </label>

          <div class="row column ai-form">
            <label class="field">
              <span>Provider</span>
              <select v-model="aiProviderId" :disabled="aiLoading" @change="onAiProviderChange">
                <option v-for="preset in AI_PROVIDERS" :key="preset.id" :value="preset.id">{{ preset.label }}</option>
              </select>
            </label>
            <label class="field">
              <span>Base URL</span>
              <input v-model="aiBaseUrl" type="url" placeholder="https://api.deepseek.com" :disabled="aiLoading" />
            </label>
            <label class="field">
              <span>模型</span>
              <input v-model="aiModel" list="ai-model-options" placeholder="模型 ID，可手填" :disabled="aiLoading" />
              <datalist id="ai-model-options">
                <option v-for="model in aiModelOptions" :key="model" :value="model" />
              </datalist>
            </label>
            <p v-if="savedAiProvider?.supportsTools === false" class="ai-warning">
              该模型不支持工具调用，仅可纯问答；发消息、建日程等操作不可用。可更换模型后重新测试连接。
            </p>
            <label class="field">
              <span>API Key</span>
              <input
                v-model="aiApiKey"
                type="password"
                autocomplete="new-password"
                :placeholder="aiKeyPlaceholder"
                :disabled="aiLoading"
              />
              <small>留空表示不修改已保存的 Key；Key 只保存在本机 Rust 侧。</small>
            </label>
            <div class="ai-form-grid">
              <label class="field">
                <span>Temperature（可选）</span>
                <input v-model="aiTemperature" type="number" min="0" max="2" step="0.1" placeholder="0–2" :disabled="aiLoading" />
              </label>
              <label class="field">
                <span>最大 Tokens（可选）</span>
                <input v-model="aiMaxTokens" type="number" min="1" step="1" placeholder="正整数" :disabled="aiLoading" />
              </label>
            </div>
            <div class="ai-actions">
              <button class="small" :disabled="aiBusy || !aiAccountId" @click="saveAiSettings">保存配置</button>
              <button class="secondary small" :disabled="aiBusy || !aiAccountId" @click="testAiConnection">
                {{ aiTesting ? '测试中…' : '测试连接' }}
              </button>
              <button
                class="secondary small"
                :disabled="aiBusy || !savedAiProvider?.hasKey || !aiAccountId"
                @click="clearSavedAiKey"
              >清除已保存 Key</button>
            </div>
            <div class="ai-data-row">
              <span class="muted">清除会话不会删除 Provider 配置与 API Key。</span>
              <button class="secondary small danger-text" :disabled="aiBusy || !aiAccountId" @click="clearAiConversations">
                清除本账号 AI 会话
              </button>
            </div>
          </div>
        </section>

      </div>

      <p v-if="status" :class="['status', statusKind]">{{ status }}</p>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { open } from '@tauri-apps/plugin-dialog'
import {
  CALENDAR_REMINDER_MINUTES_MAX,
  CALENDAR_REMINDER_MINUTES_MIN,
  usePreferencesStore,
  type NavItemId,
  type NavItemSetting,
} from '../stores/preferences'
import { useUiStore } from '../stores/ui'
import { useAiStore } from '../stores/ai'
import { useCapabilities } from '../services/platform'
import { authService } from '../services/auth'
import {
  clearAiAccountData,
  getAiProvider,
  saveAiProvider,
  testAiProvider,
} from '../services/ai/provider'
import {
  AI_PROVIDERS,
  type AiProviderInput,
  type AiProviderView,
} from '../services/ai/types'

const prefs = usePreferencesStore()
const ui = useUiStore()
const ai = useAiStore()
const { caps, loadCapabilities } = useCapabilities()
const panel = ref<HTMLElement | null>(null)
const status = ref('')
const statusKind = ref<'ok' | 'error'>('ok')
const navSaving = ref(false)
const reminderMinutes = ref('15')
const reminderSaving = ref(false)
const reminderMinutesHint = computed(() => {
  const minutes = prefs.calendarReminderMinutes
  if (minutes >= 60 && minutes % 60 === 0) return `当前：提前 ${minutes / 60} 小时`
  if (minutes > 60) return `当前：提前 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  return `当前：提前 ${minutes} 分钟`
})
const NAV_ITEM_LABELS: Record<NavItemId, string> = {
  search: '全局搜索',
  ai: 'AI 助手',
  chat: '消息',
  mentions: '@ 提醒中心',
  mail: '邮件',
  calendar: '日程',
  contacts: '通讯录',
  disk: '云盘',
  apps: '我的应用',
  wemeet: '会议',
  zt: '零信任分流',
}

const AI_PRIVACY_KEY = 'yx.ai.privacyAck'
const DEFAULT_AI_PROVIDER = AI_PROVIDERS.find(preset => preset.id === 'deepseek')!
const aiAccountId = authService.getCurrentUserId()
const savedAiProvider = ref<AiProviderView | null>(null)
const aiSavedEnabled = ref(false)
const aiLoading = ref(false)
const aiSaving = ref(false)
const aiTesting = ref(false)
const aiClearing = ref(false)
const aiEnabled = ref(false)
const aiProviderId = ref(DEFAULT_AI_PROVIDER.id)
const aiBaseUrl = ref(DEFAULT_AI_PROVIDER.baseUrl)
const aiModel = ref(DEFAULT_AI_PROVIDER.models[0] || '')
const aiApiKey = ref('')
const aiTemperature = ref('')
const aiMaxTokens = ref('')
const aiFetchedModels = ref<string[]>([])
const currentAiPreset = computed(() => AI_PROVIDERS.find(preset => preset.id === aiProviderId.value))
/** 预设模型 + 测试连接时从 /v1/models 拉到的模型，都允许手填。 */
const aiModelOptions = computed(() => [...new Set([
  ...(currentAiPreset.value?.models || []),
  ...aiFetchedModels.value,
])])
const aiBusy = computed(() => aiLoading.value || aiSaving.value || aiTesting.value || aiClearing.value)
const aiKeyPlaceholder = computed(() => {
  const saved = savedAiProvider.value
  return saved?.hasKey ? `已保存（尾号 ${saved.keyTail}）` : '未设置'
})

onMounted(async () => {
  void loadCapabilities()
  await Promise.all([prefs.load(), loadAiProvider()])
  reminderMinutes.value = String(prefs.calendarReminderMinutes)
  if (prefs.error) note(`读取配置失败：${prefs.error}`, 'error')
  panel.value?.focus()
})

function note(message: string, kind: 'ok' | 'error' = 'ok') {
  status.value = message
  statusKind.value = kind
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** AI 相关异常再脱敏一次，避免任意上游错误把当前输入的 Key 回显到状态栏。 */
function aiErrorText(error: unknown): string {
  let text = errorText(error)
  const candidates = new Set([aiApiKey.value, aiApiKey.value.trim()])
  for (const key of candidates) {
    if (key) text = text.split(key).join('******')
  }
  return text
}

function applyAiProvider(config: AiProviderView): void {
  savedAiProvider.value = config
  aiSavedEnabled.value = config.enabled
  aiApiKey.value = ''
  if (config.updatedAt === 0) {
    aiEnabled.value = false
    aiProviderId.value = DEFAULT_AI_PROVIDER.id
    aiBaseUrl.value = DEFAULT_AI_PROVIDER.baseUrl
    aiModel.value = DEFAULT_AI_PROVIDER.models[0] || ''
    aiTemperature.value = ''
    aiMaxTokens.value = ''
    return
  }
  aiEnabled.value = config.enabled
  aiProviderId.value = config.provider
  aiBaseUrl.value = config.baseUrl
  aiModel.value = config.model
  aiTemperature.value = config.temperature === null ? '' : String(config.temperature)
  aiMaxTokens.value = config.maxTokens === null ? '' : String(config.maxTokens)
}

async function loadAiProvider(): Promise<void> {
  aiLoading.value = true
  try {
    if (!aiAccountId) {
      note('未获取到当前账号，暂时无法配置 AI 助手', 'error')
      return
    }
    applyAiProvider(await getAiProvider(aiAccountId))
  } catch (error) {
    note(`读取 AI 配置失败：${aiErrorText(error)}`, 'error')
  } finally {
    aiLoading.value = false
  }
}

function onAiProviderChange(): void {
  const preset = currentAiPreset.value
  if (!preset) return
  aiBaseUrl.value = preset.baseUrl
  aiModel.value = preset.models[0] || ''
}

function validateAiInput(): AiProviderInput | null {
  const baseUrl = aiBaseUrl.value.trim()
  const model = aiModel.value.trim()
  let parsedUrl: URL
  try {
    parsedUrl = new URL(baseUrl)
  } catch {
    note('Base URL 必须是合法的 HTTP(S) 地址', 'error')
    return null
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    note('Base URL 仅支持 HTTP(S) 协议', 'error')
    return null
  }
  if (aiProviderId.value === 'ollama' && parsedUrl.protocol === 'http:') {
    const localHosts = ['localhost', '127.0.0.1', '::1', '[::1]']
    if (!localHosts.includes(parsedUrl.hostname)) {
      note('Ollama 的 HTTP 地址仅允许 localhost', 'error')
      return null
    }
  }
  if (!model) {
    note('请填写模型 ID', 'error')
    return null
  }

  let temperature: number | null = null
  if (aiTemperature.value.trim()) {
    temperature = Number(aiTemperature.value)
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      note('Temperature 必须是 0 到 2 之间的数字', 'error')
      return null
    }
  }
  let maxTokens: number | null = null
  if (aiMaxTokens.value.trim()) {
    maxTokens = Number(aiMaxTokens.value)
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
      note('最大 Tokens 必须是正整数', 'error')
      return null
    }
  }

  return {
    provider: aiProviderId.value,
    baseUrl,
    model,
    enabled: aiEnabled.value,
    temperature,
    maxTokens,
  }
}

function hasAiPrivacyAcknowledgement(): boolean {
  try {
    return localStorage.getItem(AI_PRIVACY_KEY) === '1'
  } catch {
    return false
  }
}

function confirmAiPrivacy(input: AiProviderInput): boolean {
  if (!input.enabled || aiSavedEnabled.value || hasAiPrivacyAcknowledgement()) return true
  const confirmed = window.confirm(
    '使用云端模型会把对话与检索到的必要片段发送给你配置的模型服务商；企业环境可改用内网网关或本地 Ollama。',
  )
  if (!confirmed) {
    aiEnabled.value = aiSavedEnabled.value
    note('已取消启用 AI 助手，配置未保存')
    return false
  }
  try {
    localStorage.setItem(AI_PRIVACY_KEY, '1')
  } catch {
    /* 无法持久化时，本次确认仍然有效，下次会再次提示 */
  }
  return true
}

/** 保存与测试共用同一条链路；clearKey 时绝不携带输入框中的 Key。 */
async function persistAiSettings(clearKey = false, successMessage = 'AI 配置已保存'): Promise<boolean> {
  const input = validateAiInput()
  if (!input) return false
  if (!aiAccountId) {
    note('未获取到当前账号，无法保存 AI 配置', 'error')
    return false
  }
  if (!confirmAiPrivacy(input)) return false

  const keyInput = aiApiKey.value
  const apiKey = !clearKey && keyInput.trim() ? keyInput : undefined
  aiSaving.value = true
  try {
    let saved = await saveAiProvider(aiAccountId, input, apiKey, clearKey)
    aiApiKey.value = ''
    try {
      saved = await getAiProvider(aiAccountId)
    } catch {
      /* 保存已经成功后，重新读取失败时仍使用保存接口返回的脱敏视图 */
    }
    savedAiProvider.value = saved
    aiSavedEnabled.value = saved.enabled
    note(successMessage)
    try {
      await ai.refreshProvider()
    } catch {
      /* 设置已落库；抽屉状态刷新失败不影响本次保存结果 */
    }
    return true
  } catch (error) {
    note(`保存 AI 配置失败：${aiErrorText(error)}`, 'error')
    return false
  } finally {
    aiSaving.value = false
  }
}

async function saveAiSettings(): Promise<void> {
  await persistAiSettings()
}

async function clearSavedAiKey(): Promise<void> {
  await persistAiSettings(true, '已清除保存的 API Key，并保存当前基础配置')
}

async function testAiConnection(): Promise<void> {
  const saved = await persistAiSettings(false, '配置已保存，正在测试连接…')
  if (!saved) return
  aiTesting.value = true
  try {
    const result = await testAiProvider(aiAccountId)
    if (result.ok) aiFetchedModels.value = result.models
    // 探测结果（supportsTools）由 Rust 落库，重新读取以更新设置与抽屉状态。
    try {
      applyAiProvider(await getAiProvider(aiAccountId))
      await ai.refreshProvider()
    } catch {
      /* 测试结果仍可用；刷新失败不影响本次提示 */
    }
    if (!result.ok) {
      note(`连接测试失败：${aiErrorText(result.message)}`, 'error')
      return
    }
    const messages = ['连通成功']
    if (result.message) messages.push(aiErrorText(result.message))
    if (result.models.length) {
      const preview = result.models.slice(0, 5).join('、')
      messages.push(`检测到 ${result.models.length} 个模型：${preview}${result.models.length > 5 ? '…' : ''}`)
    } else {
      messages.push('服务未返回模型列表')
    }
    if (result.toolsSupported === false) {
      messages.push('警告：该模型不支持工具调用，仅可纯问答')
    }
    note(messages.join('；'))
  } catch (error) {
    note(`连接测试失败：${aiErrorText(error)}`, 'error')
  } finally {
    aiTesting.value = false
  }
}

async function clearAiConversations(): Promise<void> {
  if (!aiAccountId || !window.confirm('确定清除本账号的全部 AI 会话与待确认动作吗？该操作不可恢复。')) return
  aiClearing.value = true
  try {
    // 正在生成时先停止，避免清空后流式回调又往旧会话写消息。
    if (ai.accountId === aiAccountId && ai.streaming) {
      try {
        await ai.cancel()
      } catch {
        /* 取消失败也要继续清理 */
      }
    }
    await clearAiAccountData(aiAccountId)
    if (ai.accountId === aiAccountId && ai.loaded) {
      try {
        await ai.loadConversations()
      } catch {
        note('会话已清除；抽屉列表刷新失败，请重新打开 AI 助手', 'error')
        return
      }
    }
    note('已清除本账号的全部 AI 会话')
  } catch (error) {
    note(`清除 AI 会话失败：${aiErrorText(error)}`, 'error')
  } finally {
    aiClearing.value = false
  }
}

async function persistNavItems(next: NavItemSetting[], message: string) {
  navSaving.value = true
  try {
    await prefs.setNavItems(next)
    note(message)
  } catch (error) {
    note(`保存失败：${errorText(error)}`, 'error')
  } finally {
    navSaving.value = false
  }
}

function onNavVisibleChange(id: NavItemId, event: Event) {
  const visible = (event.target as HTMLInputElement).checked
  const next = prefs.navItems.map(item => (item.id === id ? { ...item, visible } : item))
  void persistNavItems(next, visible ? `已显示「${NAV_ITEM_LABELS[id]}」` : `已隐藏「${NAV_ITEM_LABELS[id]}」`)
}

function moveNavItem(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= prefs.navItems.length) return
  const next = prefs.navItems.map(item => ({ ...item }))
  ;[next[index], next[target]] = [next[target], next[index]]
  void persistNavItems(next, `已调整「${NAV_ITEM_LABELS[next[target].id]}」顺序`)
}

async function resetNavItems() {
  navSaving.value = true
  try {
    await prefs.resetNavItems()
    note('已恢复默认导航栏')
  } catch (error) {
    note(`保存失败：${errorText(error)}`, 'error')
  } finally {
    navSaving.value = false
  }
}

async function toggleMention(event: Event) {
  const input = event.target as HTMLInputElement
  try {
    await prefs.setMentionCenter(input.checked)
    note(input.checked ? '已开启 @ 提醒中心' : '已关闭 @ 提醒中心')
  } catch (error) {
    input.checked = prefs.mentionCenter
    note(`保存失败：${errorText(error)}`, 'error')
  }
}

async function toggleSound(event: Event) {
  const input = event.target as HTMLInputElement
  try {
    await prefs.setMessageSound(input.checked)
    note(input.checked ? '已开启消息提示音' : '已关闭消息提示音')
  } catch (error) {
    input.checked = prefs.messageSound
    note(`保存失败：${errorText(error)}`, 'error')
  }
}

async function toggleCalendarReminder(event: Event) {
  const input = event.target as HTMLInputElement
  try {
    await prefs.setCalendarReminder(input.checked)
    note(input.checked ? '已开启日程提醒' : '已关闭日程提醒')
  } catch (error) {
    input.checked = prefs.calendarReminder
    note(`保存失败：${errorText(error)}`, 'error')
  }
}

async function saveCalendarReminderMinutes() {
  const value = Number(reminderMinutes.value)
  if (
    !Number.isInteger(value) ||
    value < CALENDAR_REMINDER_MINUTES_MIN ||
    value > CALENDAR_REMINDER_MINUTES_MAX
  ) {
    note(
      `提前时间需为 ${CALENDAR_REMINDER_MINUTES_MIN}–${CALENDAR_REMINDER_MINUTES_MAX} 之间的整数分钟`,
      'error',
    )
    return
  }
  reminderSaving.value = true
  try {
    await prefs.setCalendarReminderMinutes(value)
    reminderMinutes.value = String(prefs.calendarReminderMinutes)
    note(`日程将提前 ${prefs.calendarReminderMinutes} 分钟提醒`)
  } catch (error) {
    note(`保存失败：${errorText(error)}`, 'error')
  } finally {
    reminderSaving.value = false
  }
}

async function toggleAppOpenInBrowser(event: Event) {
  const input = event.target as HTMLInputElement
  try {
    await prefs.setAppOpenInBrowser(input.checked)
    note(input.checked ? '应用将用系统浏览器打开' : '应用将在窗口内打开')
  } catch (error) {
    input.checked = prefs.appOpenInBrowser
    note(`保存失败：${errorText(error)}`, 'error')
  }
}

async function chooseDownloadDir() {
  try {
    const picked = await open({
      directory: true,
      multiple: false,
      defaultPath: prefs.downloadDir || undefined,
    })
    if (typeof picked !== 'string' || !picked) return
    await prefs.setDownloadDir(picked)
    note('下载目录已更新')
  } catch (error) {
    note(`保存失败：${errorText(error)}`, 'error')
  }
}

async function resetDownloadDir() {
  try {
    await prefs.setDownloadDir(null)
    note('已恢复默认下载目录')
  } catch (error) {
    note(`保存失败：${errorText(error)}`, 'error')
  }
}
</script>

<style scoped>
.settings-mask {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: var(--overlay);
  display: grid;
  place-items: center;
}
.settings-panel {
  width: min(560px, 92vw);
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
.sub, .muted { color: var(--text-muted); font-size: 12px; }
.sub { margin-top: 4px; }
.settings-body { flex: 1; overflow-y: auto; min-height: 0; padding: 16px 2px 4px; }
.group + .group { margin-top: 20px; }
h4 {
  margin-bottom: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
}
.row + .row { border-top: 1px solid var(--divider); }
.row.column { flex-direction: column; align-items: stretch; gap: 10px; }
.row-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.row-text small { color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.path {
  display: block;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.row-actions { display: flex; gap: 8px; }
.reminder-time { display: flex; align-items: center; gap: 8px; }
.reminder-time input {
  width: 110px;
  padding: 6px 9px;
  font-size: 12px;
}
.reminder-time > span { color: var(--text-muted); font-size: 12px; }
.reminder-time button { margin-left: auto; }
.nav-config {
  list-style: none;
  margin: 2px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.nav-config li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 8px;
  min-width: 0;
  border: 1px solid var(--divider);
  border-radius: 6px;
  background: var(--surface-2);
}
.nav-config li.hidden { opacity: 0.55; }
.nav-config label {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  font-size: 13px;
  line-height: 1.4;
  color: var(--text);
  cursor: pointer;
}
.nav-config input[type='checkbox'] {
  flex: 0 0 16px;
  width: 16px;
  height: 16px;
  padding: 0;
  margin: 0;
  accent-color: var(--primary);
}
.nav-config label span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.nav-order { display: flex; gap: 4px; flex-shrink: 0; }
.nav-order .small {
  flex-shrink: 0;
  min-width: 28px;
  padding: 2px 8px;
  line-height: 1.2;
  white-space: nowrap;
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
.ai-form { gap: 12px; }
.field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.field > span { color: var(--text); font-size: 12px; font-weight: 500; }
.field > small { color: var(--text-muted); font-size: 11px; line-height: 1.45; }
.field input,
.field select {
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 6px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.field input:focus,
.field select:focus { border-color: var(--primary); }
.ai-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ai-warning {
  padding: 7px 9px;
  border-radius: 6px;
  background: var(--warning-soft);
  color: var(--warning-text);
  font-size: 11px;
  line-height: 1.5;
}
.ai-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.ai-data-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--divider);
}
.ai-data-row .muted { flex: 1; line-height: 1.45; }
.danger-text { color: var(--danger); white-space: nowrap; }
@media (max-width: 520px) {
  .ai-form-grid { grid-template-columns: 1fr; }
  .ai-data-row { align-items: flex-start; flex-direction: column; }
}
</style>
