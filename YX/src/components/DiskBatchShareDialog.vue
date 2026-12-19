<template>
  <div v-if="open" class="batch-mask" @click.self="close">
    <section class="batch-dialog" role="dialog" aria-modal="true" aria-label="批量共享">
      <header>
        <h3>批量共享</h3>
        <button
          class="secondary small"
          :disabled="submitting"
          title="关闭"
          aria-label="关闭"
          @click="close"
        >
          <AppIcon name="close" />
        </button>
      </header>

      <div class="share-target">
        <div class="target-name">
          共享内容（{{ shareItems.length }} 项）
        </div>
        <div class="target-items">
          <div
            v-for="it in shareItems"
            :key="it.id"
            class="target-item"
            :title="it.name"
          >
            <span class="target-icon">{{ it.type === 'D' ? '📁' : '📄' }}</span>
            <span class="target-item-name">{{ it.name || it.id }}</span>
            <span class="target-item-type">{{ it.type === 'D' ? '目录' : '文件' }}</span>
          </div>
        </div>
        <div class="hint">共享内容将自动更新为最新版本</div>
      </div>

      <template v-if="!results.length">
        <div class="field">
          <label class="field-label">共享形式</label>
          <div class="seg-row">
            <label :class="{ active: form.type === 'P' }">
              <input
                v-model="form.type"
                type="radio"
                value="P"
                :disabled="submitting"
              />
              <span>外链共享</span>
            </label>
            <label :class="{ active: form.type === 'S' }">
              <input
                v-model="form.type"
                type="radio"
                value="S"
                :disabled="submitting"
              />
              <span>内部共享</span>
            </label>
          </div>
        </div>

        <!-- 内部共享：选人/团队/部门 -->
        <div v-if="form.type === 'S'" class="field">
          <label class="field-label">共享对象</label>
          <div class="member-picker">
            <div v-if="selected.length" class="chips">
              <span v-for="m in selected" :key="m.code + m.id" class="chip">
                {{ kindLabel(m.code) }} · {{ m.name || m.id }}
                <button
                  class="chip-x"
                  :disabled="submitting"
                  @click="removeMember(m)"
                >
                  ×
                </button>
              </span>
            </div>
            <input
              v-model="memberKeyword"
              :disabled="submitting"
              placeholder="输入姓名、部门/群组名称快速添加"
              @input="onMemberInput"
            />
            <div v-if="memberResults.length" class="member-results">
              <button
                v-for="m in memberResults"
                :key="m.code + m.id"
                class="member-row"
                :disabled="submitting"
                @click="addMember(m)"
              >
                <span class="member-kind">{{ kindLabel(m.code) }}</span>
                <span>{{ m.name || m.id }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="field">
          <label class="field-label">权限</label>
          <div class="perm-list">
            <div class="perm-row">
              <label>
                <input
                  v-model="form.previewable"
                  type="checkbox"
                  :disabled="submitting"
                />
                可预览
              </label>
              <input
                v-model="form.previewLimit"
                class="limit-input"
                :disabled="!form.previewable || submitting"
                placeholder="不限次数"
                inputmode="numeric"
              />
            </div>
            <div class="perm-row">
              <label>
                <input
                  v-model="form.downloadable"
                  type="checkbox"
                  :disabled="submitting"
                />
                可下载
              </label>
              <input
                v-model="form.downloadLimit"
                class="limit-input"
                :disabled="!form.downloadable || submitting"
                placeholder="不限次数"
                inputmode="numeric"
              />
            </div>
            <div v-if="showEditPerm" class="perm-row">
              <label>
                <input
                  v-model="form.editable"
                  type="checkbox"
                  :disabled="submitting"
                />
                可编辑
              </label>
            </div>
            <div v-if="showUploadPerm" class="perm-row">
              <label>
                <input
                  v-model="form.uploadable"
                  type="checkbox"
                  :disabled="submitting"
                />
                可上传
              </label>
            </div>
          </div>
          <p class="hint">次数留空表示不限；取消勾选表示不允许。</p>
        </div>

        <div v-if="form.type === 'P'" class="field">
          <label class="field-label">提取码</label>
          <div class="check-row">
            <label>
              <input
                v-model="form.passwordOn"
                type="checkbox"
                :disabled="submitting"
              />
              需要提取码
            </label>
          </div>
          <input
            v-if="form.passwordOn"
            v-model="form.password"
            maxlength="8"
            :disabled="submitting"
            placeholder="4-8 位字母或数字"
          />
        </div>

        <div class="field">
          <label class="field-label">有效期</label>
          <select v-model="form.validity" :disabled="submitting">
            <option value="7">7 天内</option>
            <option value="30">30 天内</option>
            <option value="forever">永久有效</option>
            <option value="custom">指定日期</option>
          </select>
          <input
            v-if="form.validity === 'custom'"
            v-model="form.expireDate"
            type="date"
            :disabled="submitting"
          />
        </div>

        <p v-if="error" class="batch-error" role="alert">{{ error }}</p>

        <footer>
          <button class="secondary small" :disabled="submitting" @click="close">
            取消
          </button>
          <button class="small" :disabled="submitting" @click="submit">
            {{ submitting ? '提交中…' : '创建共享' }}
          </button>
        </footer>
      </template>

      <template v-else>
        <div class="share-result">
          <p class="result-title">
            {{ resultIsInternal ? '共享成功！' : '成功创建共享链接' }}
          </p>
          <p v-if="resultIsInternal" class="hint">
            已共享给 {{ selectedNames || '所选成员' }}（共 {{ results.length }} 项）。
          </p>

          <div class="result-list">
            <div
              v-for="(r, idx) in results"
              :key="r.id || r.resourceId || idx"
              class="result-card"
            >
              <div class="card-name">{{ resultName(r, idx) }}</div>
              <template v-if="isExternalResult(r)">
                <div class="result-row">
                  <label>链接</label>
                  <div class="link-text">{{ r.href || '-' }}</div>
                </div>
                <div v-if="r.password" class="result-row">
                  <label>提取码</label>
                  <span>{{ r.password }}</span>
                </div>
                <div class="result-row">
                  <label>有效期</label>
                  <span>{{ resultExpireText(r) }}</span>
                </div>
                <div class="result-actions">
                  <button
                    class="secondary small"
                    :disabled="!r.href"
                    @click="copyResult(r)"
                  >
                    {{ r.password ? '复制链接及提取码' : '复制链接' }}
                  </button>
                </div>
              </template>
              <div v-else class="hint">内部共享已创建</div>
            </div>
          </div>

          <div
            v-if="results.some((r) => isExternalResult(r) && !!r.href)"
            class="result-actions all-actions"
          >
            <button class="small" @click="copyAllResults">
              复制全部链接{{ resultHasAnyPassword ? '及提取码' : '' }}
            </button>
          </div>
          <p v-if="notice" class="batch-notice" role="status">{{ notice }}</p>
        </div>
        <footer>
          <button class="small" @click="close">完成</button>
        </footer>
      </template>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import type { DiskFile } from '../services/disk-client'
import {
  searchSharePrincipals,
  type PanShareInput,
  type PanSharePrincipal,
} from '../services/disk-pan'
import {
  createShareBatch,
  type DiskShareBatchResultItem,
} from '../services/disk-share-extra'

const props = defineProps<{
  open: boolean
  /** 批量分享的条目（至少一项） */
  items: DiskFile[]
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 批量分享成功，返回每个资源对应的分享结果 */
  (e: 'saved', results: DiskShareBatchResultItem[]): void
}>()

const form = reactive({
  type: 'P' as 'P' | 'S',
  validity: '7' as '7' | '30' | 'forever' | 'custom',
  expireDate: '',
  passwordOn: false,
  password: '',
  previewable: true,
  downloadable: true,
  editable: false,
  uploadable: false,
  previewLimit: '',
  downloadLimit: '',
})

const selected = ref<PanSharePrincipal[]>([])
const memberKeyword = ref('')
const memberResults = ref<PanSharePrincipal[]>([])
const submitting = ref(false)
const error = ref('')
const notice = ref('')
const results = ref<DiskShareBatchResultItem[]>([])
let searchSeq = 0

const shareItems = computed(() =>
  (props.items || []).filter((it) => !!it && !!it.id),
)
const selectedNames = computed(() =>
  selected.value.map((m) => m.name || m.id).join('、'),
)
const showUploadPerm = computed(() =>
  shareItems.value.some((it) => it.type === 'D'),
)
const showEditPerm = computed(() =>
  shareItems.value.some((it) => it.type === 'F'),
)
const resultIsInternal = computed(
  () => form.type === 'S' && results.value.every((r) => r.type === 'S'),
)
const resultHasAnyPassword = computed(() =>
  results.value.some((r) => isExternalResult(r) && !!r.password),
)

function isoDate(offsetDays: number): string {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function kindLabel(code: PanSharePrincipal['code']): string {
  if (code === 'team') return '团队'
  if (code === 'department') return '部门'
  return '用户'
}

function resetForm() {
  form.type = 'P'
  form.validity = '7'
  form.expireDate = ''
  form.passwordOn = false
  form.password = ''
  form.previewable = true
  form.downloadable = true
  form.editable = false
  form.uploadable = false
  form.previewLimit = ''
  form.downloadLimit = ''
  selected.value = []
  memberKeyword.value = ''
  memberResults.value = []
  submitting.value = false
  error.value = ''
  notice.value = ''
  results.value = []
  searchSeq++
}

watch(
  () => props.open,
  (open) => {
    if (!open) return
    resetForm()
  },
  { immediate: true },
)

function close() {
  if (submitting.value) return
  emit('update:open', false)
}

function addMember(m: PanSharePrincipal) {
  if (selected.value.some((x) => x.code === m.code && x.id === m.id)) return
  selected.value.push({ ...m })
  memberKeyword.value = ''
  memberResults.value = []
}

function removeMember(m: PanSharePrincipal) {
  selected.value = selected.value.filter(
    (x) => !(x.code === m.code && x.id === m.id),
  )
}

async function onMemberInput() {
  const kw = memberKeyword.value.trim()
  if (!kw) {
    memberResults.value = []
    return
  }
  const seq = ++searchSeq
  try {
    const list = await searchSharePrincipals(kw)
    if (seq === searchSeq) memberResults.value = list
  } catch {
    if (seq === searchSeq) memberResults.value = []
  }
}

/** 输入框留空表示不限，否则按正整数次数 */
function limitValue(raw: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return -1
  return Math.floor(n)
}

function buildInput(): PanShareInput {
  const days = form.validity === 'forever' ? 0 : -1
  const expireDate =
    form.validity === '7'
      ? isoDate(7)
      : form.validity === '30'
        ? isoDate(30)
        : form.validity === 'custom'
          ? form.expireDate
          : undefined
  return {
    type: form.type,
    resources: shareItems.value.map((it) => ({
      resourceId: it.id,
      resourceType: it.type,
    })),
    principals:
      form.type === 'S'
        ? selected.value.map((m) => ({ id: m.id, code: m.code }))
        : undefined,
    previewLimit: form.previewable ? limitValue(form.previewLimit) : 0,
    downloadLimit: form.downloadable ? limitValue(form.downloadLimit) : 0,
    operationPerm: {
      previewable: form.previewable,
      downloadable: form.downloadable,
      editable: form.editable && showEditPerm.value,
      uploadable: form.uploadable && showUploadPerm.value,
    },
    days,
    expireDate,
    password:
      form.type === 'P' && form.passwordOn
        ? form.password.trim()
        : undefined,
  }
}

async function submit() {
  if (submitting.value) return
  error.value = ''
  notice.value = ''
  if (!shareItems.value.length) {
    error.value = '请选择要分享的文件或目录'
    return
  }
  if (form.type === 'S' && selected.value.length === 0) {
    error.value = '请选择共享对象'
    return
  }
  if (
    form.passwordOn &&
    form.type === 'P' &&
    !/^[\da-zA-Z]{4,8}$/.test(form.password)
  ) {
    error.value = '提取码需为 4-8 位字母或数字'
    return
  }
  if (form.validity === 'custom' && !form.expireDate) {
    error.value = '请选择到期日期'
    return
  }
  submitting.value = true
  try {
    const list = await createShareBatch(buildInput())
    if (!list.length) throw new Error('服务端未返回共享结果')
    results.value = list
    emit('saved', list)
  } catch (e: any) {
    error.value = e?.message || String(e)
  } finally {
    submitting.value = false
  }
}

function isExternalResult(r: DiskShareBatchResultItem): boolean {
  return r.type !== 'S'
}

function resultName(r: DiskShareBatchResultItem, idx: number): string {
  if (r.title) return r.title
  if (r.name) return r.name
  const matched = shareItems.value.find(
    (it) => it.id === r.resourceId,
  )
  if (matched) return matched.name
  if (shareItems.value.length === 1) return shareItems.value[0]!.name
  return `条目 ${idx + 1}`
}

function resultExpireText(r: DiskShareBatchResultItem): string {
  if (r.validity !== undefined && r.validity !== -1) return '永久有效'
  if (r.expireDate === undefined || r.expireDate === null || r.expireDate === '') {
    return form.validity === 'forever' ? '永久有效' : '-'
  }
  if (typeof r.expireDate === 'number') {
    const d = new Date(r.expireDate < 1e12 ? r.expireDate * 1000 : r.expireDate)
    return Number.isNaN(d.getTime()) ? String(r.expireDate) : d.toLocaleDateString('zh-CN')
  }
  return String(r.expireDate).split(' ')[0] || '-'
}

function resultCopyText(r: DiskShareBatchResultItem): string {
  const href = r.href || ''
  if (!href) return ''
  return r.password ? `${href} 提取码：${r.password}` : href
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    /* 尝试 execCommand 回退 */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

async function copyResult(r: DiskShareBatchResultItem) {
  notice.value = ''
  const text = resultCopyText(r)
  if (!text) {
    notice.value = '该分享未返回链接，无法复制'
    return
  }
  const ok = await copyText(text)
  notice.value = ok
    ? r.password
      ? '链接及提取码已复制'
      : '链接已复制'
    : '复制失败，请手动选中链接复制'
}

async function copyAllResults() {
  notice.value = ''
  const lines = results.value
    .map((r) => resultCopyText(r))
    .filter(Boolean)
  if (!lines.length) {
    notice.value = '没有可复制的链接'
    return
  }
  const ok = await copyText(lines.join('\n'))
  notice.value = ok ? `已复制 ${lines.length} 条链接` : '复制失败，请手动选中链接复制'
}
</script>

<style scoped>
.batch-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.batch-dialog {
  width: min(520px, 100%); max-height: min(86vh, 780px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 18px;
  font-size: 13px;
}
.batch-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.batch-dialog h3 { font-size: 16px; font-weight: 600; }

.share-target {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.target-name { word-break: break-all; line-height: 1.5; }
.target-items {
  display: flex; flex-direction: column; gap: 4px;
  max-height: 112px; overflow-y: auto;
  padding: 4px 0;
}
.target-item {
  display: flex; align-items: center; gap: 6px;
  color: var(--text-muted); font-size: 12px;
}
.target-icon { flex: none; }
.target-item-name {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.target-item-type { flex: none; font-size: 11px; }
.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }

.field { display: flex; flex-direction: column; gap: 8px; }
.field-label { font-size: 13px; font-weight: 600; }
.batch-dialog input:not([type='checkbox']):not([type='radio']),
.batch-dialog select { font-size: 13px; }
.batch-dialog select {
  width: 100%; padding: 8px 12px;
  font-family: inherit; color: var(--text); background: var(--surface);
  border: 1px solid var(--border); border-radius: 6px;
  outline: none; transition: border-color 0.15s;
}
.batch-dialog select:focus { border-color: var(--primary); }
.batch-dialog input[type='checkbox'],
.batch-dialog input[type='radio'] {
  flex: none; width: 15px; height: 15px;
  padding: 0; margin: 0;
}
.check-row label,
.seg-row label,
.perm-row label {
  display: inline-flex; align-items: center; gap: 8px;
}

.seg-row { display: flex; gap: 8px; }
.seg-row label {
  flex: 1 1 0; justify-content: center;
  padding: 9px 12px;
  border: 1px solid var(--border); border-radius: 8px;
  color: var(--text-muted); cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.seg-row label:hover { background: var(--hover); }
.seg-row label.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-weight: 500;
}

.member-picker { display: flex; flex-direction: column; gap: 8px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 6px 4px 10px; border-radius: 999px;
  background: var(--chip-bg); color: var(--chip-text); font-size: 12px;
}
.chip-x {
  display: inline-flex; align-items: center; justify-content: center;
  width: 16px; height: 16px; padding: 0;
  background: transparent; color: inherit;
  border-radius: 50%; font-size: 13px; line-height: 1;
}
.chip-x:hover { background: var(--hover); }
.member-results {
  max-height: 176px; overflow-y: auto;
  border: 1px solid var(--divider); border-radius: 8px;
}
.member-row {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 8px 10px;
  background: none; color: var(--text); text-align: left; font-size: 13px;
  border-radius: 0;
}
.member-row + .member-row { border-top: 1px solid var(--divider); }
.member-row:hover { background: var(--hover); }
.member-kind {
  flex: none; padding: 1px 6px; border-radius: 4px; font-size: 11px;
  background: var(--chip-bg); color: var(--chip-text);
}

.perm-list {
  display: flex; flex-direction: column;
  border: 1px solid var(--divider); border-radius: 8px;
  overflow: hidden;
}
.perm-row {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 9px 12px;
}
.perm-row + .perm-row { border-top: 1px solid var(--divider); }
.perm-row label { cursor: pointer; }
.limit-input { width: 128px; }
.limit-input:disabled { opacity: 0.5; }

.batch-error {
  padding: 8px 10px; border-radius: 6px;
  background: var(--danger-soft); color: var(--danger); font-size: 12px;
  line-height: 1.5; word-break: break-word;
}
.batch-notice {
  padding: 8px 10px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary-soft-text);
  font-size: 12px; line-height: 1.5; word-break: break-word;
}
.batch-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}

.share-result { display: flex; flex-direction: column; gap: 12px; }
.result-title { font-size: 14px; font-weight: 600; }
.result-list { display: flex; flex-direction: column; gap: 10px; }
.result-card {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--divider); border-radius: 8px;
  background: var(--bg-subtle);
}
.card-name { font-weight: 600; word-break: break-all; line-height: 1.5; }
.result-row { display: flex; align-items: flex-start; gap: 10px; line-height: 1.6; }
.result-row label { flex: none; width: 52px; color: var(--text-muted); }
.result-row span { min-width: 0; word-break: break-all; }
.link-text {
  flex: 1; min-width: 0;
  padding: 6px 8px;
  background: var(--surface);
  border: 1px solid var(--divider); border-radius: 6px;
  word-break: break-all; user-select: text;
}
.result-actions { display: flex; justify-content: flex-end; }
.all-actions { padding-top: 2px; }
.batch-dialog .small { padding: 6px 14px; font-size: 12px; }
</style>
