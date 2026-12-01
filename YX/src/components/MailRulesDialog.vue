<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal rules">
      <h3>邮件规则</h3>
      <p class="hint">
        只对收件箱新到的邮件生效一次，按列表顺序取第一条命中的规则；自定义文件夹请先在「文件夹」里建好。
      </p>
      <p v-if="error" class="banner error">{{ error }}</p>
      <p v-else-if="notice" class="banner notice">{{ notice }}</p>

      <ul v-if="rules.length" class="rule-list">
        <li v-for="rule in rules" :key="rule.id">
          <input
            type="checkbox"
            class="enable"
            :checked="rule.enabled"
            :disabled="busy"
            :title="rule.enabled ? '停用规则' : '启用规则'"
            @change="toggle(rule)"
          />
          <div class="rule-body">
            <div class="rule-name">{{ rule.name || '(未命名规则)' }}</div>
            <div class="rule-desc">{{ describe(rule) }}</div>
          </div>
          <button class="ghost" :disabled="busy" @click="edit(rule)">编辑</button>
          <button class="ghost danger" :disabled="busy" @click="askRemove(rule)">
            {{ removing === rule.id ? '确认删除' : '删除' }}
          </button>
        </li>
      </ul>
      <p v-else class="empty">还没有规则：新邮件会全部留在收件箱。</p>

      <form class="rule-form" @submit.prevent="save">
        <h4>{{ form.id ? '编辑规则' : '新建规则' }}</h4>
        <label>
          名称
          <input v-model.trim="form.name" placeholder="例如：老板的邮件" :disabled="busy" />
        </label>

        <div class="cond-head">
          <span>匹配条件</span>
          <select v-model="form.matchMode" :disabled="busy">
            <option value="all">全部满足</option>
            <option value="any">任一满足</option>
          </select>
        </div>
        <div v-for="(condition, index) in form.conditions" :key="index" class="cond-row">
          <select v-model="condition.field" :disabled="busy">
            <option value="from">发件人</option>
            <option value="to">收件人</option>
            <option value="cc">抄送</option>
            <option value="subject">主题</option>
            <option value="any">任意字段</option>
          </select>
          <select v-model="condition.op" :disabled="busy">
            <option value="contains">包含</option>
            <option value="equals">等于</option>
          </select>
          <input v-model="condition.value" placeholder="关键词" :disabled="busy" />
          <button
            type="button"
            class="ghost"
            :disabled="busy || form.conditions.length <= 1"
            title="删除条件"
            @click="form.conditions.splice(index, 1)"
          >
            ✕
          </button>
        </div>
        <button type="button" class="ghost add-cond" :disabled="busy" @click="addCondition">
          + 添加条件
        </button>

        <label>
          执行动作
          <select v-model="form.action" :disabled="busy">
            <option value="move">移动到文件夹</option>
            <option value="trash">移到已删除</option>
            <option value="junk">移到垃圾邮件</option>
            <option value="delete">直接删除（不可恢复）</option>
            <option value="read">只标记为已读</option>
          </select>
        </label>
        <label v-if="form.action === 'move'">
          目标文件夹
          <select v-model="form.target" :disabled="busy">
            <option value="" disabled>选择文件夹</option>
            <option v-for="folder in moveFolders" :key="folder.name" :value="folder.name">
              {{ folder.display }}
            </option>
          </select>
        </label>
        <label v-if="form.action !== 'read'" class="inline">
          <input v-model="form.markRead" type="checkbox" :disabled="busy" />
          处理后顺带标记已读
        </label>

        <div class="actions">
          <button v-if="form.id" type="button" class="ghost" :disabled="busy" @click="resetForm">
            取消编辑
          </button>
          <button type="submit" class="primary" :disabled="busy">
            {{ busy ? '保存中…' : '保存规则' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 邮件到达规则。
 *
 * 规则存在本地 `mail.db`，由 Rust 在收件箱增量同步到新邮件时执行；界面只负责
 * 增删改查。动作里的「移动到文件夹」用 IMAP 原始名（含 modified UTF-7），
 * 展示用 `folder.display`。
 */
import { computed, reactive, ref, watch } from 'vue'
import {
  mailRuleDelete,
  mailRuleSave,
  mailRules,
  type MailFolder,
  type MailRule,
} from '../services/mail'

const props = defineProps<{
  open: boolean
  accountId: string
  folders: MailFolder[]
}>()
const emit = defineEmits<{ close: [] }>()

interface ConditionForm {
  field: string
  op: 'contains' | 'equals'
  value: string
}

interface RuleForm {
  id: string
  name: string
  enabled: boolean
  matchMode: 'all' | 'any'
  conditions: ConditionForm[]
  action: string
  target: string
  markRead: boolean
}

const rules = ref<MailRule[]>([])
const error = ref('')
const notice = ref('')
const busy = ref(false)
const removing = ref('')
let removeTimer: ReturnType<typeof setTimeout> | undefined

function blank(): RuleForm {
  return {
    id: '',
    name: '',
    enabled: true,
    matchMode: 'all',
    conditions: [{ field: 'from', op: 'contains', value: '' }],
    action: 'move',
    target: '',
    markRead: false,
  }
}

const form = reactive<RuleForm>(blank())

const moveFolders = computed(() =>
  props.folders.filter(
    (folder) => !folder.attributes.includes('NoSelect') && folder.name.toUpperCase() !== 'INBOX',
  ),
)

/** 动作、条件在列表里的一句话说明，省得点开才知道规则做什么。 */
function describe(rule: MailRule): string {
  const fields: Record<string, string> = {
    from: '发件人',
    to: '收件人',
    cc: '抄送',
    subject: '主题',
    any: '任意字段',
  }
  const ops: Record<string, string> = { contains: '包含', equals: '等于' }
  const conditions = rule.conditions
    .map((condition) => `${fields[condition.field] ?? condition.field}${ops[condition.op] ?? '包含'}「${condition.value}」`)
    .join(rule.matchMode === 'any' ? ' 或 ' : ' 且 ')
  const target = props.folders.find((folder) => folder.name === rule.target)?.display ?? rule.target
  const actions: Record<string, string> = {
    move: `移动到「${target}」`,
    trash: '移到已删除',
    junk: '移到垃圾邮件',
    delete: '直接删除',
    read: '标记为已读',
  }
  const markRead = rule.markRead && rule.action !== 'read' ? '，并标记已读' : ''
  return `${conditions || '（无条件）'} → ${actions[rule.action] ?? rule.action}${markRead}`
}

function clearTips() {
  error.value = ''
  notice.value = ''
}

function close() {
  emit('close')
}

function resetForm() {
  Object.assign(form, blank())
  clearTips()
}

async function load() {
  if (!props.accountId) return
  try {
    rules.value = await mailRules(props.accountId)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

function edit(rule: MailRule) {
  clearTips()
  removing.value = ''
  Object.assign(form, {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    matchMode: rule.matchMode === 'any' ? 'any' : 'all',
    conditions: rule.conditions.length
      ? rule.conditions.map((condition) => ({
          field: condition.field,
          op: condition.op === 'equals' ? 'equals' : 'contains',
          value: condition.value,
        }))
      : [{ field: 'from', op: 'contains' as const, value: '' }],
    action: rule.action,
    target: rule.target,
    markRead: rule.markRead,
  })
}

function addCondition() {
  form.conditions.push({ field: 'subject', op: 'contains', value: '' })
}

function validate(): string {
  if (!form.name.trim()) return '请填写规则名称'
  const usable = form.conditions.filter((condition) => condition.value.trim())
  if (!usable.length) return '至少填一个条件的关键词（留空的条件不会生效）'
  if (form.action === 'move' && !form.target) return '请选择要移动到的文件夹'
  return ''
}

async function save() {
  if (busy.value) return
  clearTips()
  const invalid = validate()
  if (invalid) {
    error.value = invalid
    return
  }
  busy.value = true
  try {
    await mailRuleSave(props.accountId, {
      id: form.id || undefined,
      name: form.name.trim(),
      enabled: form.enabled,
      matchMode: form.matchMode,
      conditions: form.conditions
        .filter((condition) => condition.value.trim())
        .map((condition) => ({ field: condition.field, op: condition.op, value: condition.value.trim() })),
      action: form.action,
      target: form.action === 'move' ? form.target : '',
      markRead: form.markRead,
    })
    notice.value = form.id ? '规则已更新' : '规则已添加'
    Object.assign(form, blank())
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function toggle(rule: MailRule) {
  if (busy.value) return
  busy.value = true
  clearTips()
  try {
    await mailRuleSave(props.accountId, {
      id: rule.id,
      name: rule.name,
      enabled: !rule.enabled,
      matchMode: rule.matchMode,
      conditions: rule.conditions,
      action: rule.action,
      target: rule.target,
      markRead: rule.markRead,
    })
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

/** 两次点击才删（与列表删除一致，macOS WebView 无原生 confirm）。 */
function askRemove(rule: MailRule) {
  if (busy.value) return
  clearTips()
  if (removing.value !== rule.id) {
    removing.value = rule.id
    if (removeTimer) clearTimeout(removeTimer)
    removeTimer = setTimeout(() => {
      removing.value = ''
      removeTimer = undefined
    }, 3000)
    return
  }
  if (removeTimer) clearTimeout(removeTimer)
  removeTimer = undefined
  removing.value = ''
  void removeRule(rule)
}

async function removeRule(rule: MailRule) {
  busy.value = true
  clearTips()
  try {
    await mailRuleDelete(props.accountId, rule.id)
    if (form.id === rule.id) Object.assign(form, blank())
    await load()
    notice.value = '规则已删除'
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) return
    Object.assign(form, blank())
    clearTips()
    removing.value = ''
    void load()
  },
)
</script>

<style scoped>
.modal-backdrop {
  position: fixed; inset: 0; z-index: 85; background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
}
.modal {
  width: 520px; max-height: 88vh; overflow-y: auto; background: var(--surface);
  border-radius: 12px; box-shadow: var(--shadow-2); padding: 18px 20px;
  display: flex; flex-direction: column; gap: 10px;
}
.modal h3 { font-size: 15px; font-weight: 600; }
.modal h4 { font-size: 13px; font-weight: 600; margin: 6px 0 0; }
.hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; margin: 0; }
.banner { margin: 0; padding: 7px 10px; font-size: 12px; border-radius: 6px; }
.banner.error { background: var(--danger-soft); color: var(--danger); }
.banner.notice { background: var(--success-soft); color: var(--success); }
.rule-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.rule-list li {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 8px; border: 1px solid var(--border); border-radius: 8px;
}
/* 全局 input 带 width:100%，勾选框必须显式收回尺寸，否则会撑满整行把名称挤没 */
input[type='checkbox'] { flex: 0 0 14px; width: 14px; height: 14px; margin: 0; padding: 0; }
.enable { flex-shrink: 0; }
.rule-body { flex: 1; min-width: 0; }
.rule-name { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rule-desc {
  font-size: 11px; color: var(--text-muted); margin-top: 2px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.rule-form { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--divider); padding-top: 10px; }
.rule-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); }
.rule-form label.inline { flex-direction: row; align-items: center; gap: 6px; color: var(--text); }
.cond-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--text-muted); }
.cond-row { display: flex; gap: 6px; }
.cond-row input { flex: 1; min-width: 0; }
input, select {
  border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px;
  font-size: 12px; color: var(--text); background: var(--surface);
}
.add-cond { align-self: flex-start; }
.empty { color: var(--text-muted); font-size: 12px; padding: 6px 2px; margin: 0; }
.ghost {
  padding: 4px 10px; font-size: 12px; border: 1px solid var(--border); border-radius: 6px;
  color: var(--text); background: var(--surface);
}
.ghost:hover { background: var(--hover); }
.ghost.danger { color: var(--danger, #c0392b); }
.primary {
  padding: 6px 16px; font-size: 13px; border-radius: 6px;
  background: var(--primary); color: #fff;
}
.primary:hover { background: var(--primary-hover); }
.primary:disabled, .ghost:disabled { opacity: 0.5; cursor: default; }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
