<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal rules">
      <header class="rules-header">
        <h3>文件夹</h3>
        <button type="button" class="ghost" title="关闭" aria-label="关闭" @click="close">
          <AppIcon name="close" />
        </button>
      </header>
      <p class="hint">
        自定义文件夹建在服务器上，手机端和网页邮箱也能看到；系统文件夹（收件箱、已发送、草稿箱、已删除、垃圾邮件、归档）不能改名或删除。
      </p>
      <p v-if="error" class="banner error">{{ error }}</p>
      <p v-else-if="notice" class="banner notice">{{ notice }}</p>

      <form class="create" @submit.prevent="create">
        <input v-model.trim="newName" placeholder="新文件夹名称（可用 / 分层）" :disabled="busy" />
        <button type="submit" class="primary" :disabled="busy || !newName" title="新建" aria-label="新建"><AppIcon name="plus" /></button>
      </form>

      <ul class="folder-list">
        <li v-for="folder in customFolders" :key="folder.name">
          <template v-if="editing.name === folder.name">
            <input v-model.trim="editing.value" :disabled="busy" @keyup.enter="submitRename" />
            <button class="ghost" :disabled="busy" @click="submitRename" title="保存" aria-label="保存"><AppIcon name="save" /></button>
            <button class="ghost" :disabled="busy" @click="editing.name = ''" title="取消"><AppIcon name="close" /> 取消</button>
          </template>
          <template v-else>
            <span class="folder-name">{{ folder.display }}</span>
            <button class="ghost" :disabled="busy" @click="startRename(folder)" title="改名" aria-label="改名"><AppIcon name="edit" /></button>
            <button class="ghost danger" :disabled="busy" @click="askRemove(folder)" :title="removing === folder.name ? '确认删除' : '删除'" :aria-label="removing === folder.name ? '确认删除' : '删除'">
              <AppIcon name="trash" /><template v-if="removing === folder.name"> 确认删除</template>
            </button>
          </template>
        </li>
        <li v-if="!customFolders.length" class="empty">还没有自定义文件夹</li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 自定义文件夹管理：新建 / 改名 / 删除。
 *
 * 只允许操作非系统文件夹：删除「已发送」这类特殊用途文件夹会让 IMAP 侧
 * 失去收件/发件落点，Rust 侧也会再挡一次。改名按 `/` 分层，中文由 Rust
 * 编码成 modified UTF-7。
 */
import { computed, reactive, ref, watch } from 'vue'
import {
  mailFolderCreate,
  mailFolderDelete,
  mailFolderRename,
  type MailAccount,
  type MailFolder,
} from '../services/mail'

const props = defineProps<{
  open: boolean
  account: MailAccount | null
  folders: MailFolder[]
}>()
const emit = defineEmits<{
  close: []
  updated: [folders: MailFolder[]]
}>()

const error = ref('')
const notice = ref('')
const busy = ref(false)
const newName = ref('')
const editing = reactive({ name: '', value: '' })
const removing = ref('')
let removeTimer: ReturnType<typeof setTimeout> | undefined

const customFolders = computed(() => props.folders.filter((folder) => !folder.system))

function clearTips() {
  error.value = ''
  notice.value = ''
}

function close() {
  editing.name = ''
  removing.value = ''
  emit('close')
}

function applyFolders(folders: MailFolder[]) {
  emit('updated', folders)
}

async function create() {
  const current = props.account
  if (!current || !newName.value || busy.value) return
  busy.value = true
  clearTips()
  try {
    const result = await mailFolderCreate(current, newName.value)
    applyFolders(result.folders)
    notice.value = `已新建「${newName.value}」`
    newName.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

function startRename(folder: MailFolder) {
  clearTips()
  removing.value = ''
  editing.name = folder.name
  editing.value = folder.display
}

async function submitRename() {
  const current = props.account
  if (!current || !editing.name || !editing.value || busy.value) return
  busy.value = true
  clearTips()
  try {
    const result = await mailFolderRename(current, editing.name, editing.value)
    applyFolders(result.folders)
    notice.value = `已改名为「${editing.value}」`
    editing.name = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

/** 两次点击才删（macOS WebView 没有原生 confirm）。 */
function askRemove(folder: MailFolder) {
  clearTips()
  editing.name = ''
  if (removing.value !== folder.name) {
    removing.value = folder.name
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
  void removeFolder(folder)
}

async function removeFolder(folder: MailFolder) {
  const current = props.account
  if (!current || busy.value) return
  busy.value = true
  clearTips()
  try {
    const result = await mailFolderDelete(current, folder.name)
    applyFolders(result.folders)
    notice.value = `已删除「${folder.display}」（里面的邮件随文件夹一起删除）`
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
    clearTips()
    newName.value = ''
    editing.name = ''
    removing.value = ''
  },
)
</script>

<style scoped>
.modal-backdrop {
  position: fixed; inset: 0; z-index: 85; background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
}
.modal {
  width: 460px; max-height: 86vh; overflow-y: auto; background: var(--surface);
  border-radius: 12px; box-shadow: var(--shadow-2); padding: 18px 20px;
  display: flex; flex-direction: column; gap: 10px;
}
.modal h3 { font-size: 15px; font-weight: 600; }
.rules-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; margin: 0; }
.banner { margin: 0; padding: 7px 10px; font-size: 12px; border-radius: 6px; }
.banner.error { background: var(--danger-soft); color: var(--danger); }
.banner.notice { background: var(--success-soft); color: var(--success); }
.create { display: flex; gap: 8px; }
.create input {
  flex: 1; border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px;
  font-size: 13px; color: var(--text); background: var(--surface);
}
.folder-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
.folder-list li {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 2px; font-size: 13px;
}
.folder-list li input {
  flex: 1; border: 1px solid var(--border); border-radius: 6px; padding: 5px 8px;
  font-size: 12px; color: var(--text); background: var(--surface);
}
.folder-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { color: var(--text-muted); font-size: 12px; padding: 8px 2px; }
.ghost {
  padding: 3px 9px; font-size: 12px; border: 1px solid var(--border); border-radius: 6px;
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
</style>
