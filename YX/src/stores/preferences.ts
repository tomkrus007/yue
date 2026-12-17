/**
 * 应用级本地配置（SQLite，不按账号隔离）。
 *
 * 提醒中心开关在接收 IM 消息时就要同步判断，所以启动时先加载一次并缓存在这里；
 * 页面只读这里的计算值，不要各自再查库。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { SETTING_KEYS, settingsGetAll, settingsSet, type SettingView } from '../services/settings'

export type UpdateAction = 'badge' | 'prompt' | 'silent'

/** 日程提前提醒分钟数：默认 15，范围 1–10080（7 天）。 */
export const CALENDAR_REMINDER_MINUTES_DEFAULT = 15
export const CALENDAR_REMINDER_MINUTES_MIN = 1
export const CALENDAR_REMINDER_MINUTES_MAX = 10080

/** 左侧导航栏可配置的图标（内置顺序即默认顺序）。 */
export const NAV_ITEM_IDS = [
  'search',
  'ai',
  'chat',
  'mentions',
  'mail',
  'calendar',
  'contacts',
  'disk',
  'apps',
  'wemeet',
  'zt',
] as const
export type NavItemId = typeof NAV_ITEM_IDS[number]
export interface NavItemSetting {
  id: NavItemId
  visible: boolean
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const usePreferencesStore = defineStore('preferences', () => {
  const items = ref<Record<string, SettingView>>({})
  const loaded = ref(false)
  const error = ref('')
  let loading: Promise<void> | null = null

  function apply(rows: SettingView[]) {
    const next: Record<string, SettingView> = {}
    for (const row of rows) next[row.key] = row
    items.value = next
  }

  function effective(key: string): string | null {
    return items.value[key]?.effective ?? null
  }

  /** 加载一次；失败后允许下次重试。 */
  function load(): Promise<void> {
    if (loaded.value) return Promise.resolve()
    loading ??= settingsGetAll()
      .then((rows) => {
        apply(rows)
        loaded.value = true
        error.value = ''
      })
      .catch((reason) => {
        error.value = errorText(reason)
      })
      .finally(() => {
        loading = null
      })
    return loading
  }

  /** 写入后同步缓存，避免重新查库；传 null 表示恢复默认。 */
  async function update(key: string, value: string | null): Promise<void> {
    await settingsSet(key, value)
    const previous = items.value[key]
    items.value = {
      ...items.value,
      [key]: {
        key,
        value,
        default: previous?.default ?? null,
        effective: value ?? previous?.default ?? null,
      },
    }
  }

  const mentionCenter = computed(() => effective(SETTING_KEYS.mentionCenter) !== '0')
  const messageSound = computed(() => effective(SETTING_KEYS.messageSound) !== '0')
  const downloadDir = computed(() => effective(SETTING_KEYS.downloadDir) || '')
  const downloadDirDefault = computed(() => items.value[SETTING_KEYS.downloadDir]?.default || '')
  const downloadDirCustomized = computed(() => Boolean(items.value[SETTING_KEYS.downloadDir]?.value))
  const appOpenInBrowser = computed(() => effective(SETTING_KEYS.appOpenInBrowser) === '1')
  const autoCheckUpdates = computed(() => effective(SETTING_KEYS.autoCheckUpdates) !== '0')
  const calendarReminder = computed(() => effective(SETTING_KEYS.calendarReminder) !== '0')
  const calendarReminderMinutes = computed(() => {
    const value = effective(SETTING_KEYS.calendarReminderMinutes)
    if (value === null || value.trim() === '') return CALENDAR_REMINDER_MINUTES_DEFAULT
    const raw = Number(value)
    if (!Number.isFinite(raw)) return CALENDAR_REMINDER_MINUTES_DEFAULT
    return Math.min(
      CALENDAR_REMINDER_MINUTES_MAX,
      Math.max(CALENDAR_REMINDER_MINUTES_MIN, Math.round(raw)),
    )
  })

  /** 归一化：忽略未知/重复 id，缺失的新图标按默认顺序追加并默认显示。 */
  function normalizeNavItems(raw: string | null): NavItemSetting[] {
    const seen = new Set<string>()
    const result: NavItemSetting[] = []
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!entry || typeof entry !== 'object') continue
            const id = (entry as { id?: unknown }).id
            if (typeof id !== 'string' || !(NAV_ITEM_IDS as readonly string[]).includes(id) || seen.has(id)) continue
            seen.add(id)
            result.push({ id: id as NavItemId, visible: (entry as { visible?: unknown }).visible !== false })
          }
        }
      } catch {
        /* 损坏的配置按默认处理 */
      }
    }
    for (const id of NAV_ITEM_IDS) {
      if (!seen.has(id)) result.push({ id, visible: true })
    }
    return result
  }

  const navItems = computed<NavItemSetting[]>(() => normalizeNavItems(effective(SETTING_KEYS.navItems)))
  const navItemsCustomized = computed(() => Boolean(items.value[SETTING_KEYS.navItems]?.value))

  function setNavItems(next: NavItemSetting[]): Promise<void> {
    return update(SETTING_KEYS.navItems, JSON.stringify(next))
  }

  function resetNavItems(): Promise<void> {
    return update(SETTING_KEYS.navItems, null)
  }

  const updateAction = computed<UpdateAction>(() => {
    const action = effective(SETTING_KEYS.updateAction)
    return action === 'badge' || action === 'silent' ? action : 'prompt'
  })

  /** 自动检查间隔（小时）：缺省 1，支持小数（0.25 = 15 分钟），范围 0.1–24。 */
  const updateCheckIntervalHours = computed(() => {
    const raw = Number(effective(SETTING_KEYS.updateCheckInterval))
    if (!Number.isFinite(raw) || raw <= 0) return 1
    return Math.min(24, Math.max(0.1, raw))
  })

  function setUpdateAction(action: UpdateAction): Promise<void> {
    return update(SETTING_KEYS.updateAction, action)
  }

  function setUpdateCheckInterval(hours: number): Promise<void> {
    const next = Number.isFinite(hours) && hours > 0 ? Math.min(24, Math.max(0.1, hours)) : 1
    return update(SETTING_KEYS.updateCheckInterval, String(next))
  }

  function setMentionCenter(enabled: boolean): Promise<void> {
    return update(SETTING_KEYS.mentionCenter, enabled ? '1' : '0')
  }

  function setMessageSound(enabled: boolean): Promise<void> {
    return update(SETTING_KEYS.messageSound, enabled ? '1' : '0')
  }

  function setDownloadDir(directory: string | null): Promise<void> {
    return update(SETTING_KEYS.downloadDir, directory?.trim() || null)
  }

  function setAppOpenInBrowser(enabled: boolean): Promise<void> {
    return update(SETTING_KEYS.appOpenInBrowser, enabled ? '1' : '0')
  }

  function setAutoCheckUpdates(enabled: boolean): Promise<void> {
    return update(SETTING_KEYS.autoCheckUpdates, enabled ? '1' : '0')
  }

  function setCalendarReminder(enabled: boolean): Promise<void> {
    return update(SETTING_KEYS.calendarReminder, enabled ? '1' : '0')
  }

  function setCalendarReminderMinutes(minutes: number): Promise<void> {
    const next = Number.isFinite(minutes)
      ? Math.min(CALENDAR_REMINDER_MINUTES_MAX, Math.max(CALENDAR_REMINDER_MINUTES_MIN, Math.round(minutes)))
      : CALENDAR_REMINDER_MINUTES_DEFAULT
    return update(SETTING_KEYS.calendarReminderMinutes, String(next))
  }

  return {
    items,
    loaded,
    error,
    load,
    mentionCenter,
    messageSound,
    downloadDir,
    downloadDirDefault,
    downloadDirCustomized,
    appOpenInBrowser,
    autoCheckUpdates,
    navItems,
    navItemsCustomized,
    setNavItems,
    resetNavItems,
    updateAction,
    updateCheckIntervalHours,
    setUpdateAction,
    setUpdateCheckInterval,
    setMentionCenter,
    setMessageSound,
    setDownloadDir,
    setAppOpenInBrowser,
    setAutoCheckUpdates,
    calendarReminder,
    calendarReminderMinutes,
    setCalendarReminder,
    setCalendarReminderMinutes,
  }
})
