<template>
  <div v-if="open" class="quota-mask" @click.self="close">
    <section
      class="quota-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="dialogTitle"
    >
      <header>
        <div class="header-title">
          <h3>{{ dialogTitle }}</h3>
          <span v-if="rootLabel" class="root-label" :title="rootLabel">
            {{ rootLabel }}
          </span>
        </div>
        <button
          class="secondary small"
          :disabled="busy"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <!-- 配额用量 -->
      <section class="quota-section">
        <div class="section-head">
          <h4>配额用量</h4>
          <div class="section-actions">
            <button
              class="secondary small"
              :disabled="controlsLocked"
              title="刷新配额与申请记录"
              @click="refreshAll"
            >
              刷新
            </button>
            <button
              class="secondary small"
              :disabled="controlsLocked || !quota"
              title="校准配额"
              @click="startCalibrate"
            >
              校准
            </button>
          </div>
        </div>

        <div v-if="loadingQuota" class="state">加载中…</div>
        <div v-else-if="quotaError" class="quota-error" role="alert">
          <span>{{ quotaError }}</span>
          <button
            class="secondary small"
            :disabled="busy"
            @click="loadQuota"
          >
            重试
          </button>
        </div>
        <template v-else-if="quota">
          <div v-if="quota.alert?.show" class="quota-alert" role="status">
            <strong>
              {{ quota.alert.level === 1 ? '存储空间将满' : '存储空间已满' }}
            </strong>
            <span v-if="quota.alert.left !== undefined">
              剩余约 {{ quota.alert.left }} MB，请及时清理文件或申请扩容。
            </span>
            <span v-else>请及时清理文件或申请扩容。</span>
          </div>

          <div class="usage-row">
            <span class="usage-label">已用 / 总容量</span>
            <span class="usage-value">
              {{ fmtUsed(quota) }} / {{ fmtGb(quota.total) }} GB
            </span>
          </div>
          <div
            class="progress"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="Math.round(quota.percent)"
            :aria-valuetext="fmtPercentText(quota.percent)"
          >
            <div
              class="progress-bar"
              :class="progressClass"
              :style="{ width: progressWidth }"
            ></div>
          </div>
          <div class="usage-meta">
            <span>使用率 {{ fmtPercentText(quota.percent) }}</span>
            <span>剩余 {{ fmtRemaining(quota) }}</span>
          </div>

          <dl class="quota-detail">
            <div>
              <dt>总容量</dt>
              <dd>{{ fmtGb(quota.total) }} GB</dd>
            </div>
            <div>
              <dt>已用容量</dt>
              <dd>{{ fmtUsed(quota) }}</dd>
            </div>
            <div>
              <dt>剩余容量</dt>
              <dd>{{ fmtRemaining(quota) }}</dd>
            </div>
            <div>
              <dt>使用率</dt>
              <dd>{{ fmtPercentText(quota.percent) }}</dd>
            </div>
          </dl>
          <p v-if="calibrating" class="hint">正在校准配额，请稍候…</p>
        </template>
        <div v-else class="state">暂无配额信息</div>

        <!-- 校准确认：应用内二次确认 -->
        <div
          v-if="pendingCalibrate"
          class="action-confirm"
          role="alertdialog"
          aria-label="确认校准配额"
        >
          <p class="confirm-text">确定校准当前空间的配额数据？</p>
          <p class="hint">容量校准：您的配额数据无需更新，请勿频繁操作。</p>
          <div class="confirm-actions">
            <button
              class="secondary small"
              :disabled="calibrating"
              @click="cancelCalibrate"
            >
              取消
            </button>
            <button
              class="small"
              :disabled="calibrating"
              @click="confirmCalibrate"
            >
              {{ calibrating ? '校准中…' : '确认校准' }}
            </button>
          </div>
        </div>
      </section>

      <!-- 扩容申请 -->
      <section class="quota-section">
        <div class="section-head">
          <h4>申请扩容</h4>
          <span class="hint">提交后由管理员审核，单次最多申请 99 GB</span>
        </div>

        <div class="apply-form">
          <label class="form-field">
            <span>名称</span>
            <input
              v-model="applyName"
              type="text"
              maxlength="40"
              :disabled="formLocked"
              placeholder="请输入申请名称"
            />
          </label>
          <label class="form-field">
            <span>扩容容量（GB）</span>
            <input
              v-model="applyValueInput"
              type="text"
              inputmode="numeric"
              maxlength="2"
              :disabled="formLocked"
              placeholder="1-99"
              aria-label="扩容容量（GB）"
              @keydown.enter.prevent="submitApply"
            />
          </label>
          <label class="form-field form-field-wide">
            <span>备注</span>
            <input
              v-model="remarkInput"
              type="text"
              maxlength="20"
              :disabled="formLocked"
              placeholder="请输入申请理由（最多 20 字）"
              @keydown.enter.prevent="submitApply"
            />
            <span class="field-counter">{{ remarkInput.length }}/20</span>
          </label>
        </div>
        <p v-if="applyValueError" class="field-error" role="alert">
          {{ applyValueError }}
        </p>
        <p v-if="applyError" class="quota-error" role="alert">
          {{ applyError }}
        </p>
        <div class="apply-actions">
          <button
            class="small"
            :disabled="!canSubmitApply"
            @click="submitApply"
          >
            {{ applying ? '提交中…' : '提交申请' }}
          </button>
        </div>

        <!-- 存在待审核申请时的重新申请确认 -->
        <div
          v-if="pendingOverride"
          class="action-confirm"
          role="alertdialog"
          aria-label="确认重新申请扩容"
        >
          <p class="confirm-text">存在待审核的扩容申请，是否重新申请？</p>
          <p class="hint">
            重新申请会覆盖当前待审核的申请（{{ pendingOverride.applyValue }} GB{{
              pendingOverride.remark
                ? '，备注：' + pendingOverride.remark
                : ''
            }}）。
          </p>
          <div class="confirm-actions">
            <button
              class="secondary small"
              :disabled="applying"
              @click="cancelOverride"
            >
              取消
            </button>
            <button
              class="small"
              :disabled="applying"
              @click="confirmOverride"
            >
              {{ applying ? '提交中…' : '确认重新申请' }}
            </button>
          </div>
        </div>
      </section>

      <!-- 申请记录 -->
      <section class="quota-section">
        <div class="section-head">
          <h4>扩容申请记录</h4>
          <button
            class="secondary small"
            :disabled="recordsLocked"
            @click="refreshRecords"
          >
            刷新记录
          </button>
        </div>

        <div v-if="recordsLoading && !records.length" class="state">
          加载中…
        </div>
        <div v-else-if="recordsError" class="quota-error" role="alert">
          <span>{{ recordsError }}</span>
          <button
            class="secondary small"
            :disabled="recordsLocked"
            @click="loadRecords"
          >
            重试
          </button>
        </div>
        <template v-else>
          <div v-if="records.length" class="records-wrap">
            <div class="records-table">
              <div class="records-row head">
                <div class="col-name">申请名称</div>
                <div class="col-value">扩容容量</div>
                <div class="col-remark">备注</div>
                <div class="col-status">状态</div>
                <div class="col-time">申请时间</div>
                <div class="col-auditor">审核人</div>
              </div>
              <div
                v-for="record in records"
                :key="record.id"
                class="records-row"
              >
                <div class="col-name" :title="record.applyName">
                  {{ record.applyName }}
                </div>
                <div class="col-value">
                  {{
                    record.applyValue !== undefined
                      ? record.applyValue + ' GB'
                      : '-'
                  }}
                </div>
                <div class="col-remark" :title="record.remark || ''">
                  {{ record.remark || '-' }}
                </div>
                <div class="col-status">{{ recordStatusLabel(record) }}</div>
                <div class="col-time" :title="fmtDateTime(record.applyTime)">
                  {{ fmtDateTime(record.applyTime) }}
                </div>
                <div class="col-auditor" :title="record.auditor || ''">
                  {{ record.auditor || '-' }}
                </div>
              </div>
            </div>
          </div>
          <div v-else class="state">暂无扩容申请记录</div>

          <div v-if="recordsTotal > 0" class="pager">
            <span class="pager-info">
              共 {{ recordsTotal }} 条 · 第 {{ recordsPage }} /
              {{ recordsPageCount }} 页
            </span>
            <div class="pager-actions">
              <button
                class="secondary small"
                :disabled="recordsLocked || recordsPage <= 1"
                @click="gotoRecordsPage(recordsPage - 1)"
              >
                上一页
              </button>
              <button
                class="secondary small"
                :disabled="recordsLocked || recordsPage >= recordsPageCount"
                @click="gotoRecordsPage(recordsPage + 1)"
              >
                下一页
              </button>
            </div>
          </div>
        </template>
      </section>

      <p v-if="actionError" class="quota-error" role="alert">
        {{ actionError }}
      </p>
      <p v-if="notice" class="quota-notice" role="status">{{ notice }}</p>

      <footer>
        <button class="secondary small" :disabled="busy" @click="close">
          关闭
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { authService } from '../services/auth'
import {
  applyQuota,
  calibrateQuota,
  listQuotaApplies,
  queryQuota,
  type QuotaApplyRecord,
  type QuotaInfo,
} from '../services/disk-space'

const props = defineProps<{
  open: boolean
  /** 配额根 id：个人 CurrentUserId / 团队 teamId / 部门 orgId / 公开分类 id */
  rootId: string
  /** 根名称，用于标题和扩容申请「名称」默认值 */
  rootName?: string
  /** 申请扩容使用的目录 id，不传时回退到 rootId */
  dirId?: string
  /** 可选：扩容申请记录过滤类型（/v1/quota/apply/list 的 type 参数） */
  spaceType?: string
  /** 弹窗标题，默认「空间配额」 */
  title?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'calibrated', payload: { rootId: string }): void
  (e: 'applied', payload: {
    dirId: string
    applyValue: number
    override: boolean
  }): void
}>()

interface ApplyPayload {
  dirId: string
  applyName: string
  applyValue: number
  remark: string
}

const RECORDS_PAGE_SIZE = 10

const quota = ref<QuotaInfo | null>(null)
const loadingQuota = ref(false)
const quotaError = ref('')

const calibrating = ref(false)
const pendingCalibrate = ref(false)

const applyName = ref('')
const applyValueInput = ref('')
const remarkInput = ref('')
const applying = ref(false)
const applyError = ref('')
const pendingOverride = ref<ApplyPayload | null>(null)

const records = ref<QuotaApplyRecord[]>([])
const recordsTotal = ref(0)
const recordsPage = ref(1)
const recordsLoading = ref(false)
const recordsError = ref('')

const actionError = ref('')
const notice = ref('')

let sessionSeq = 0
let quotaSeq = 0
let recordsSeq = 0

const quotaRootId = computed(() => String(props.rootId || '').trim())
const quotaDirId = computed(() =>
  String(props.dirId || props.rootId || '').trim(),
)
const dialogTitle = computed(() => props.title || '空间配额')
const rootLabel = computed(() => {
  const name = String(props.rootName || '').trim()
  const root = quotaRootId.value
  if (name && root) return `${name}（${root}）`
  return name || root
})
const busy = computed(() => calibrating.value || applying.value)
const controlsLocked = computed(
  () =>
    busy.value ||
    loadingQuota.value ||
    recordsLoading.value ||
    pendingCalibrate.value ||
    !!pendingOverride.value,
)
const formLocked = computed(() => controlsLocked.value)
const recordsLocked = computed(
  () =>
    busy.value ||
    loadingQuota.value ||
    recordsLoading.value ||
    pendingCalibrate.value ||
    !!pendingOverride.value,
)
const progressWidth = computed(() => {
  const p = quota.value?.percent ?? 0
  return Math.max(0, Math.min(100, p)).toFixed(1) + '%'
})
const progressClass = computed(() => {
  const p = quota.value?.percent ?? 0
  if (p >= 90) return 'is-danger'
  if (p >= 80) return 'is-warn'
  return ''
})

const applyValueError = computed(() => {
  const raw = applyValueInput.value.trim()
  if (!raw) return ''
  if (!/^\d{1,2}$/.test(raw)) return '扩容容量请输入 1-99 的整数（GB）'
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return '扩容容量需大于 0'
  return ''
})
const canSubmitApply = computed(() => {
  if (formLocked.value) return false
  if (!quotaDirId.value) return false
  if (!applyName.value.trim()) return false
  const raw = applyValueInput.value.trim()
  if (!/^\d{1,2}$/.test(raw)) return false
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return false
  return remarkInput.value.length <= 20
})
const recordsPageCount = computed(() =>
  Math.max(1, Math.ceil(recordsTotal.value / RECORDS_PAGE_SIZE)),
)

function defaultApplyName(): string {
  const named = String(props.rootName || '').trim()
  if (named) return named
  try {
    const user = authService.getCurrentUserName()
    if (user) return user
  } catch {
    /* localStorage 不可用时回退 rootId */
  }
  return quotaRootId.value
}

async function loadQuota(): Promise<void> {
  const root = quotaRootId.value
  if (!root) {
    quotaSeq += 1
    quota.value = null
    loadingQuota.value = false
    quotaError.value = '缺少配额根标识（rootId），无法查询配额'
    return
  }
  const seq = ++quotaSeq
  loadingQuota.value = true
  quotaError.value = ''
  try {
    const info = await queryQuota(root)
    if (seq !== quotaSeq) return
    quota.value = info
  } catch (e: any) {
    if (seq !== quotaSeq) return
    quota.value = null
    quotaError.value = '加载配额失败：' + (e?.message || String(e))
  } finally {
    if (seq === quotaSeq) loadingQuota.value = false
  }
}

async function loadRecords(): Promise<void> {
  const seq = ++recordsSeq
  recordsLoading.value = true
  recordsError.value = ''
  try {
    const offset = (recordsPage.value - 1) * RECORDS_PAGE_SIZE
    const result = await listQuotaApplies({
      type: props.spaceType,
      offset,
      limit: RECORDS_PAGE_SIZE,
      isCount: true,
    })
    if (seq !== recordsSeq) return
    records.value = result.items
    recordsTotal.value = result.total
    const maxPage = Math.max(
      1,
      Math.ceil(result.total / RECORDS_PAGE_SIZE),
    )
    if (result.total > 0 && recordsPage.value > maxPage) {
      recordsPage.value = maxPage
      await loadRecords()
      return
    }
  } catch (e: any) {
    if (seq !== recordsSeq) return
    records.value = []
    recordsTotal.value = 0
    recordsError.value =
      '加载扩容申请记录失败：' + (e?.message || String(e))
  } finally {
    if (seq === recordsSeq) recordsLoading.value = false
  }
}

async function init(): Promise<void> {
  applyName.value = defaultApplyName()
  if (!quotaRootId.value) {
    quotaError.value = '缺少配额根标识（rootId），无法查询配额'
    return
  }
  await Promise.all([loadQuota(), loadRecords()])
}

async function refreshAll(): Promise<void> {
  if (controlsLocked.value) return
  actionError.value = ''
  applyError.value = ''
  notice.value = ''
  pendingCalibrate.value = false
  await Promise.all([loadQuota(), loadRecords()])
}

function refreshRecords() {
  if (recordsLocked.value) return
  actionError.value = ''
  void loadRecords()
}

function gotoRecordsPage(next: number) {
  if (recordsLocked.value) return
  const target = Math.min(Math.max(1, next), recordsPageCount.value)
  if (target === recordsPage.value) return
  recordsPage.value = target
  void loadRecords()
}

function startCalibrate() {
  if (controlsLocked.value || !quota.value) return
  actionError.value = ''
  notice.value = ''
  pendingCalibrate.value = true
}

function cancelCalibrate() {
  if (calibrating.value) return
  pendingCalibrate.value = false
}

async function confirmCalibrate(): Promise<void> {
  const root = quotaRootId.value
  if (!pendingCalibrate.value || calibrating.value) return
  if (!root) {
    actionError.value = '缺少配额根标识（rootId），无法校准配额'
    return
  }
  const session = sessionSeq
  calibrating.value = true
  actionError.value = ''
  notice.value = ''
  try {
    await calibrateQuota(root)
    if (session !== sessionSeq) return
    pendingCalibrate.value = false
    notice.value = '配额校准成功'
    emit('calibrated', { rootId: root })
    await loadQuota()
  } catch (e: any) {
    if (session !== sessionSeq) return
    actionError.value = '配额校准失败：' + (e?.message || String(e))
  } finally {
    if (session === sessionSeq) calibrating.value = false
  }
}

async function submitApply(): Promise<void> {
  if (!canSubmitApply.value || applying.value) return
  applyError.value = ''
  actionError.value = ''
  notice.value = ''
  const dirId = quotaDirId.value
  if (!dirId) {
    applyError.value = '缺少申请扩容的目录 id'
    return
  }
  const name = applyName.value.trim()
  if (!name) {
    applyError.value = '请输入申请名称'
    return
  }
  const raw = applyValueInput.value.trim()
  const value = Number(raw)
  if (!/^\d{1,2}$/.test(raw) || !Number.isFinite(value) || value <= 0) {
    applyError.value = '扩容容量请输入 1-99 的整数（GB）'
    return
  }
  const remark = remarkInput.value.trim()
  if (remark.length > 20) {
    applyError.value = '备注最多 20 个字'
    return
  }
  const payload: ApplyPayload = {
    dirId,
    applyName: name,
    applyValue: value,
    remark,
  }
  const session = sessionSeq
  applying.value = true
  try {
    const result = await applyQuota({ ...payload, override: false })
    if (session !== sessionSeq) return
    if (result.exist) {
      pendingOverride.value = payload
    } else {
      applyValueInput.value = ''
      remarkInput.value = ''
      notice.value = '扩容申请已发送'
      emit('applied', { dirId, applyValue: value, override: false })
      recordsPage.value = 1
      await loadRecords()
    }
  } catch (e: any) {
    if (session !== sessionSeq) return
    applyError.value = '提交扩容申请失败：' + (e?.message || String(e))
  } finally {
    if (session === sessionSeq) applying.value = false
  }
}

function cancelOverride() {
  if (applying.value) return
  pendingOverride.value = null
}

async function confirmOverride(): Promise<void> {
  const pending = pendingOverride.value
  if (!pending || applying.value) return
  const session = sessionSeq
  applying.value = true
  actionError.value = ''
  applyError.value = ''
  notice.value = ''
  try {
    await applyQuota({ ...pending, override: true })
    if (session !== sessionSeq) return
    pendingOverride.value = null
    applyValueInput.value = ''
    remarkInput.value = ''
    notice.value = '扩容申请已发送（已覆盖原申请）'
    emit('applied', {
      dirId: pending.dirId,
      applyValue: pending.applyValue,
      override: true,
    })
    recordsPage.value = 1
    await loadRecords()
  } catch (e: any) {
    if (session !== sessionSeq) return
    actionError.value =
      '重新提交扩容申请失败：' + (e?.message || String(e))
  } finally {
    if (session === sessionSeq) applying.value = false
  }
}

function fmtBytes(bytes: number): string {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '-'
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB'
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(2) + ' MB'
  if (n >= 1024) return (n / 1024).toFixed(2) + ' KB'
  return n.toFixed(0) + ' B'
}

function fmtUsed(info: QuotaInfo): string {
  return fmtBytes(info.usedBytes)
}

function fmtNumber(value: number): string {
  if (!Number.isFinite(value)) return '-'
  return Number(value.toFixed(2)).toString()
}

function fmtGb(value: number): string {
  return fmtNumber(value)
}

function fmtRemaining(info: QuotaInfo): string {
  return fmtBytes(info.remaining * 1024 ** 3)
}

function fmtPercentText(percent: number): string {
  if (!Number.isFinite(percent)) return '-'
  return `${percent.toFixed(1)}%`
}

function recordStatusLabel(record: QuotaApplyRecord): string {
  if (record.statusText) return record.statusText
  if (record.status === undefined || record.status === null || record.status === '') {
    return '-'
  }
  // 待联调：状态码映射按常见约定容错，服务端若返回其他文案会原样展示
  const s = String(record.status).trim().toLowerCase()
  const map: Record<string, string> = {
    '0': '待审核',
    '1': '已通过',
    '2': '已拒绝',
    '3': '已撤销',
    '4': '已取消',
    pending: '待审核',
    pending_audit: '待审核',
    wait: '待审核',
    waiting: '待审核',
    approve: '已通过',
    approved: '已通过',
    pass: '已通过',
    passed: '已通过',
    success: '已通过',
    reject: '已拒绝',
    rejected: '已拒绝',
    refuse: '已拒绝',
    refused: '已拒绝',
    cancel: '已取消',
    canceled: '已取消',
    cancelled: '已取消',
  }
  return map[s] || String(record.status)
}

function fmtDateTime(value?: number | string | null): string {
  if (value === null || value === undefined || value === '') return '-'
  let date: Date | null = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 1e12 ? value * 1000 : value)
  } else {
    const raw = String(value).trim()
    if (!raw) return '-'
    if (/^\d+$/.test(raw)) {
      const n = Number(raw)
      date = new Date(n < 1e12 ? n * 1000 : n)
    } else {
      const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T')
      const parsed = Date.parse(normalized)
      if (Number.isFinite(parsed)) {
        date = new Date(parsed)
      } else {
        const fallback = Date.parse(raw)
        if (Number.isFinite(fallback)) date = new Date(fallback)
      }
    }
    if (!date) return raw
  }
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

function resetState() {
  sessionSeq += 1
  quotaSeq += 1
  recordsSeq += 1
  quota.value = null
  loadingQuota.value = false
  quotaError.value = ''
  calibrating.value = false
  pendingCalibrate.value = false
  applyName.value = defaultApplyName()
  applyValueInput.value = ''
  remarkInput.value = ''
  applying.value = false
  applyError.value = ''
  pendingOverride.value = null
  records.value = []
  recordsTotal.value = 0
  recordsPage.value = 1
  recordsLoading.value = false
  recordsError.value = ''
  actionError.value = ''
  notice.value = ''
}

function close() {
  if (busy.value) return
  emit('update:open', false)
}

watch(
  [() => props.open, () => props.rootId],
  ([open]) => {
    resetState()
    if (open) void init()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  sessionSeq += 1
  quotaSeq += 1
  recordsSeq += 1
})
</script>

<style scoped>
.quota-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.quota-dialog {
  width: min(820px, 100%); max-height: min(88vh, 820px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.quota-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.quota-dialog h3 { font-size: 16px; font-weight: 600; }
.root-label {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.quota-section {
  display: flex; flex-direction: column; gap: 10px;
  padding: 14px;
  border: 1px solid var(--divider); border-radius: 10px;
  background: var(--bg-subtle);
}
.section-head {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 10px;
}
.section-head h4 { font-size: 13px; font-weight: 600; }
.section-actions { display: flex; align-items: center; gap: 8px; }
.state { padding: 6px 0; color: var(--text-muted); font-size: 13px; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }

.quota-alert {
  display: flex; flex-wrap: wrap; gap: 6px;
  padding: 8px 10px; border-radius: 6px;
  background: var(--warning-soft); color: var(--warning-text);
  font-size: 12px; line-height: 1.6;
}
.quota-alert strong { font-weight: 600; }

.usage-row {
  display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
}
.usage-label { color: var(--text-muted); font-size: 12px; }
.usage-value { font-size: 14px; font-weight: 600; }
.progress {
  height: 10px; width: 100%;
  background: var(--surface-2);
  border-radius: 999px; overflow: hidden;
}
.progress-bar {
  height: 100%; border-radius: 999px;
  background: var(--primary);
  transition: width 0.2s ease;
}
.progress-bar.is-warn { background: var(--warning-text); }
.progress-bar.is-danger { background: var(--danger); }
.usage-meta {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; color: var(--text-muted); font-size: 12px;
}

.quota-detail {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin: 0;
}
.quota-detail > div {
  padding: 8px 10px; border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--divider);
  min-width: 0;
}
.quota-detail dt { color: var(--text-muted); font-size: 11px; margin-bottom: 4px; }
.quota-detail dd {
  margin: 0; font-size: 13px; font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.apply-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
}
.form-field {
  display: flex; flex-direction: column; gap: 6px;
  position: relative; min-width: 0;
  font-size: 12px; color: var(--text-muted);
}
.form-field-wide { grid-column: 1 / -1; }
.form-field input { font-size: 13px; padding: 7px 10px; }
.form-field input:disabled { opacity: 0.6; background: var(--surface-2); }
.field-counter {
  position: absolute; right: 10px; bottom: 7px;
  font-size: 11px; color: var(--text-muted);
  pointer-events: none;
}
.form-field-wide input { padding-right: 48px; }
.field-error { color: var(--danger); font-size: 12px; line-height: 1.5; }
.apply-actions { display: flex; justify-content: flex-end; gap: 8px; }

.records-wrap {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow-x: auto; background: var(--surface);
}
.records-table { min-width: 640px; }
.records-row {
  display: grid;
  grid-template-columns: minmax(110px, 1.2fr) 84px minmax(110px, 1.3fr) 72px 142px 78px;
  align-items: center; gap: 8px;
  padding: 7px 10px;
}
.records-row + .records-row { border-top: 1px solid var(--divider); }
.records-row.head {
  color: var(--text-muted); font-size: 12px;
  background: var(--bg-subtle);
}
.records-row > div {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.pager {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; color: var(--text-muted); font-size: 12px;
}
.pager-actions { display: flex; gap: 8px; }

.quota-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger);
  font-size: 12px; line-height: 1.6;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.quota-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text); font-size: 12px;
}

.action-confirm {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface);
  line-height: 1.6;
}
.confirm-text { font-weight: 500; word-break: break-all; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

.quota-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.quota-dialog .small { padding: 4px 10px; font-size: 12px; }

@media (max-width: 680px) {
  .quota-detail { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .apply-form { grid-template-columns: minmax(0, 1fr); }
}
</style>
