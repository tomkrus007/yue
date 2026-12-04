<template>
  <span ref="rootEl" class="mail-addresses" :class="{ expanded, inline }">
    <span class="address-list">
      <button
        v-for="item in visible"
        :key="item.email"
        type="button"
        class="address-chip"
        :class="{ 'show-email': showEmail(item.email) }"
        :title="item.name ? `${item.name} <${item.email}>` : item.email"
        @click="toggleEmail(item.email)"
      >
        {{ showEmail(item.email) || !item.name ? item.email : item.name }}
      </button>
    </span>
    <button v-if="!expanded && hiddenCount" type="button" class="address-more" @click="expanded = true">
      还有 {{ hiddenCount }} 个
    </button>
    <button v-else-if="expanded && hiddenCount" type="button" class="address-more" @click="expanded = false">
      收起
    </button>

    <!-- 隐藏的量具：用同样的样式把全部地址排一遍，按宽度算折叠时能放几个 -->
    <span ref="measureEl" class="measure" aria-hidden="true">
      <button
        v-for="item in items"
        :key="item.email"
        type="button"
        class="address-chip"
        :class="{ 'show-email': showEmail(item.email) }"
        tabindex="-1"
      >
        {{ showEmail(item.email) || !item.name ? item.email : item.name }}
      </button>
      <button type="button" class="address-more" tabindex="-1">还有 {{ items.length }} 个</button>
    </span>
  </span>
</template>

<script setup lang="ts">
/**
 * 邮件头里的地址列表（收件人 / 抄送 / 发件人）。
 *
 * 默认只占一行、只显示联系人姓名：用隐藏量具按当前宽度算出能放几个，多出来的在行末
 * 显示「还有 N 个」，点开才铺满；窗口或分栏变宽变窄时自动重算。点某个姓名再展开成
 * 邮箱地址。姓名来自本地企业通讯录（`resolveAddressNames`），查不到的人继续显示邮箱。
 *
 * `inline` 用于发件人这种「跟着内容走、不占满一行」的位置。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { resolveAddressNames, splitAddressList } from '../services/mailAddressBook'

const props = defineProps<{
  /** 邮件头里的原始地址串，逗号/分号分隔 */
  value: string
  /** 通讯录账号（邮箱）；拿不到时交给 Rust 取最近同步的账号 */
  accountId?: string
  /** 宽度由内容决定（发件人），默认占满父容器剩余宽度 */
  inline?: boolean
}>()

/** 与 `.address-list` 的 `gap` 保持一致。 */
const CHIP_GAP = 8
/** 与 `.mail-addresses` 的 `gap` 保持一致。 */
const ROOT_GAP = 6

const rootEl = ref<HTMLElement | null>(null)
const measureEl = ref<HTMLElement | null>(null)
const addresses = computed(() => splitAddressList(props.value))
const names = ref<Record<string, string>>({})
const expanded = ref(false)
const emailShown = ref<Set<string>>(new Set())
/** 折叠时能显示的条数；量具测出来之前先按 1 个画，避免整行铺开后跳动。 */
const fitCount = ref(0)

const items = computed(() =>
  addresses.value.map((item) => ({
    email: item.email,
    name: names.value[item.email.toLowerCase()] || item.name,
  })),
)

const collapsedCount = computed(() =>
  Math.max(1, Math.min(fitCount.value, items.value.length)),
)

const hiddenCount = computed(() => Math.max(0, items.value.length - collapsedCount.value))

const visible = computed(() =>
  expanded.value ? items.value : items.value.slice(0, collapsedCount.value),
)

function showEmail(email: string): boolean {
  return emailShown.value.has(email.toLowerCase())
}

function toggleEmail(email: string) {
  const next = new Set(emailShown.value)
  const lower = email.toLowerCase()
  if (next.has(lower)) next.delete(lower)
  else next.add(lower)
  emailShown.value = next
  // 看邮箱地址时展开整行：地址比姓名宽，留在折叠行里可能被挤出可视区
  if (next.has(lower)) expanded.value = true
}

/** 按当前可用宽度决定折叠时放几个：放不下第 N 个时要给「还有 N 个」留位置。 */
function recompute() {
  const root = rootEl.value
  const measure = measureEl.value
  if (!root || !measure) return
  const available = root.clientWidth
  const chips = Array.from(measure.querySelectorAll<HTMLElement>('.address-chip'))
  if (!available || !chips.length) return
  if (items.value.length <= 1) {
    fitCount.value = items.value.length
    return
  }
  const moreWidth = measure.querySelector<HTMLElement>('.address-more')?.offsetWidth ?? 0
  let used = 0
  let count = 0
  for (let index = 0; index < chips.length; index += 1) {
    const nextUsed = used + (count ? CHIP_GAP : 0) + chips[index].offsetWidth
    const remaining = items.value.length - (index + 1)
    const tail = remaining > 0 ? ROOT_GAP + moreWidth : 0
    if (nextUsed + tail > available) break
    used = nextUsed
    count += 1
  }
  fitCount.value = Math.max(1, count)
}

async function loadNames() {
  const list = addresses.value.map((item) => item.email)
  if (!list.length) return
  const resolved = await resolveAddressNames(list, props.accountId ?? null)
  if (Object.keys(resolved).length) names.value = { ...names.value, ...resolved }
}

let observer: ResizeObserver | undefined

onMounted(() => {
  observer = new ResizeObserver(() => recompute())
  if (rootEl.value) observer.observe(rootEl.value)
  void nextTick(recompute)
})

onUnmounted(() => {
  observer?.disconnect()
  observer = undefined
})

watch(
  () => props.value,
  () => {
    expanded.value = false
    emailShown.value = new Set()
    void loadNames().then(() => nextTick(recompute))
  },
  { immediate: true },
)
watch(() => props.accountId, () => void loadNames())
watch(items, () => void nextTick(recompute))
watch(emailShown, () => void nextTick(recompute))
</script>

<style scoped>
.mail-addresses {
  position: relative;
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  /* 占满父容器剩余宽度：宽度由父级决定，按宽度折叠才不会被自己的内容反复撑缩 */
  flex: 1 1 0;
  font-size: 12px;
  color: var(--text);
}
.mail-addresses.inline { flex: 0 1 auto; }
.address-list {
  display: flex;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.mail-addresses.expanded .address-list {
  flex-wrap: wrap;
  overflow: visible;
  white-space: normal;
  row-gap: 3px;
}
.address-chip {
  max-width: 12em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: transparent;
  border: 0;
  padding: 0;
  font-size: 12px;
  color: inherit;
  cursor: pointer;
}
.address-chip.show-email { max-width: 24em; color: var(--text-muted); }
.address-chip:hover { background: transparent; color: var(--link); text-decoration: underline; }
.address-more {
  flex-shrink: 0;
  background: transparent;
  border: 0;
  padding: 0;
  font-size: 12px;
  color: var(--link);
  cursor: pointer;
}
.address-more:hover { background: transparent; text-decoration: underline; }
/* 量具：不参与布局、不可见，只用来拿每个姓名/「还有 N 个」的真实宽度 */
.measure {
  position: absolute;
  left: 0;
  top: 0;
  display: flex;
  gap: 8px;
  width: 0;
  overflow: hidden;
  white-space: nowrap;
  visibility: hidden;
  pointer-events: none;
}
.measure > button { flex-shrink: 0; }
</style>
