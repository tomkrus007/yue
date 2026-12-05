<template>
  <div class="oab-layout">
    <section class="tree-col">
      <!-- 会话状态 -->
      <div class="session" :class="oab.sessionState">
        <template v-if="oab.sessionState === 'ready'">
          <span class="dot ok" />
          <span class="session-text">已连接 {{ oab.session?.account || '企业通讯录' }}</span>
          <button class="link muted" @click="oab.signOut()">退出</button>
        </template>
        <template v-else-if="oab.sessionState === 'pending'">
          <span class="dot wait" />
          <span class="session-text">请在弹出的窗口里登录企业邮箱（只影响同步，本地数据照常可看）</span>
          <button class="link" @click="oab.openLogin()">显示窗口</button>
          <button class="link muted" @click="oab.hideLogin()">隐藏</button>
        </template>
        <template v-else-if="oab.sessionState === 'expired'">
          <span class="dot warn" />
          <span class="session-text">网页会话已过期，同步前需要重新登录（本地数据照常可用）</span>
          <button class="link" @click="oab.openLogin()">重新登录</button>
        </template>
        <template v-else-if="oab.sessionState === 'error'">
          <span class="dot warn" />
          <span class="session-text" :title="oab.session?.message || ''">
            {{ oab.sessionError || oab.session?.message || '通讯录服务异常' }}
          </span>
          <button class="link" @click="oab.refreshSession(true)">重试</button>
        </template>
        <template v-else>
          <span class="dot" />
          <span class="session-text">未登录企业通讯录（同步时才需要）</span>
          <button class="link" @click="oab.openLogin()">登录</button>
        </template>
      </div>

      <!-- 本地数据状态 + 同步 -->
      <div class="local-row">
        <span class="local-text" :title="oab.hasLocalMembers ? syncTimeText : ''">
          <template v-if="oab.hasLocalMembers">
            本地 {{ formatCount(oab.memberTotal) }} 人 · {{ syncTimeText }}
          </template>
          <template v-else-if="oab.hasLocalData">本地 {{ oab.tree.length }} 个部门 · 还没同步人员</template>
          <template v-else>本地还没有通讯录</template>
        </span>
        <button class="primary-btn small" :disabled="oab.syncing" @click="onSync">
          {{ oab.syncing ? '同步中…' : '同步' }}
        </button>
        <button v-if="oab.syncing" class="link" @click="oab.cancelSync()">停止</button>
      </div>
      <p v-if="oab.syncing" class="progress">{{ progressText }}</p>
      <p v-else-if="oab.syncError" class="tip error">{{ oab.syncError }}</p>
      <p v-else-if="oab.syncMessage" class="tip">{{ oab.syncMessage }}</p>

      <!-- 搜索 -->
      <div class="search-box">
        <input
          v-model="keyword"
          placeholder="全公司搜索：姓名 / 邮箱"
          :disabled="!oab.hasLocalData && !oab.usable"
          @input="onInput"
        />
        <span v-if="oab.searching" class="spinner">搜索中…</span>
      </div>

      <div class="tree-scroll">
        <p v-if="oab.treeError" class="tip error">{{ oab.treeError }}</p>

        <!-- 搜索结果 -->
        <template v-if="oab.searchKeyword">
          <div class="section-title">
            搜索结果（{{ oab.searchResults.length }}）
            <span class="muted">{{ oab.searchKeyword }}</span>
          </div>
          <ul class="flat-list">
            <li
              v-for="member in oab.searchResults"
              :key="'s:' + member.id + member.email"
              class="member-row"
              :class="{ active: oab.selectedMember?.email === member.email }"
              @click="oab.selectMember(member)"
            >
              <span class="member-name">{{ member.name }}</span>
              <span v-if="member.deptName" class="member-dept">{{ member.deptName }}</span>
              <span class="member-mail">{{ member.email }}</span>
              <span v-if="member.kind === 'X'" class="badge">外</span>
            </li>
            <li v-if="oab.searchError" class="tip error">{{ oab.searchError }}</li>
            <li
              v-else-if="!oab.searching && oab.searchResults.length === 0"
              class="tip"
            >
              没有匹配的同事
            </li>
          </ul>
        </template>

        <!-- 组织树 -->
        <template v-else>
          <div v-if="oab.treeLoading && !oab.tree.length" class="tip">正在读取本地通讯录…</div>
          <ul v-else-if="oab.roots.length" class="flat-list">
            <OrgTreeNode v-for="node in oab.roots" :key="node.dn" :node="node" :depth="0" />
          </ul>
          <div v-else class="empty-tree">
            <p>本地还没有企业通讯录。</p>
            <p class="muted">
              点上面的「登录」在网页里登录一次邮箱，然后点「同步」把全公司部门与同事拉到本地；
              之后断网也能查看和补全。
            </p>
            <button class="primary-btn" @click="oab.syncAll()">开始同步</button>
          </div>
        </template>
      </div>
    </section>

    <section class="detail-col">
      <!-- 成员详情 -->
      <div v-if="oab.selectedMember" class="detail">
        <button v-if="oab.lastDept" class="back" @click="oab.backToDept()">
          ← {{ oab.lastDept.name }}
        </button>
        <h3>{{ oab.selectedMember.name }}</h3>
        <p class="mail">{{ oab.selectedMember.email }}</p>
        <p class="meta">
          <span class="tag">{{ oab.selectedMember.kind === 'X' ? '外部联系人' : '内部同事' }}</span>
          <span v-if="selectedDeptName" class="muted dept">{{ selectedDeptName }}</span>
        </p>
        <div class="actions">
          <button class="primary-btn" @click="emit('compose', oab.selectedMember.email)">写邮件</button>
          <button class="secondary" @click="copyEmail">复制邮箱</button>
        </div>
        <p v-if="copied" class="hint">已复制到剪贴板</p>
      </div>

      <!-- 部门：部门信息 + 直属联系人列表 -->
      <div v-else-if="oab.selectedDept" class="detail">
        <h3>{{ oab.selectedDept.name }}</h3>
        <p class="meta muted">{{ oab.selectedDept.dn }}</p>
        <p v-if="deptPage" class="meta">
          直属成员 {{ deptPage.total }} 人 · 子部门 {{ oab.children(oab.selectedDept.dn).length }} 个
        </p>
        <p v-if="deptPage && deptPage.fetchedAt" class="meta muted">
          本地数据 · {{ formatTime(deptPage.fetchedAt) }}
        </p>
        <div class="actions">
          <button class="secondary" :disabled="!oab.usable" @click="oab.loadMembers(oab.selectedDept.dn, true)">
            从服务器刷新本部门
          </button>
        </div>

        <div class="dept-members">
          <div v-if="oab.isLoadingMembers(oab.selectedDept.dn) && !deptPage" class="tip">
            正在加载联系人…
          </div>
          <p v-else-if="oab.membersError(oab.selectedDept.dn)" class="tip error">
            {{ oab.membersError(oab.selectedDept.dn) }}
          </p>
          <template v-else-if="deptPage">
            <ul v-if="deptPage.members.length" class="member-list">
              <li
                v-for="member in deptPage.members"
                :key="'d:' + member.id + member.email"
                class="dept-member"
                @click="oab.selectMember(member)"
              >
                <span class="dept-member-name">{{ member.name }}</span>
                <span class="dept-member-mail" :title="member.email">{{ member.email }}</span>
                <span v-if="member.kind === 'X'" class="badge">外</span>
              </li>
            </ul>
            <p v-else class="tip">该部门没有直属成员</p>
            <p v-if="deptPage.total > deptPage.members.length" class="tip">
              仅显示前 {{ deptPage.members.length }} 人（共 {{ deptPage.total }} 人），用左侧搜索查其他人
            </p>
            <p v-if="oab.isLoadingMembers(oab.selectedDept.dn)" class="tip">正在刷新…</p>
          </template>
          <p v-else class="tip">点击左侧部门加载联系人</p>
        </div>
      </div>

      <div v-else class="detail-empty">选择部门或同事查看详情</div>
    </section>
  </div>
</template>

<script setup lang="ts">
/**
 * 企业通讯录面板（本地镜像 + 全公司搜索）。
 *
 * 页面默认只读 `contacts.db`（秒开、离线可用）；点「同步」才回源，一次把组织树和
 * 所有部门成员拉全。会话靠内嵌 WebView 取得（`oab_auto_login`）：默认用本地库
 * 里的邮箱密码在隐藏窗口自动登录，密码不经过前端、不保存 sid；失败再弹窗口手动登录。
 */
import { computed, onMounted, ref, watch } from 'vue'
import OrgTreeNode from './OrgTreeNode.vue'
import { useContactsOabStore } from '../stores/contactsOab'

const props = defineProps<{ focusEmail?: string }>()
const emit = defineEmits<{ (event: 'compose', email: string): void }>()

const oab = useContactsOabStore()
const keyword = ref('')
const copied = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null

const deptPage = computed(() =>
  oab.selectedDept ? oab.membersOf(oab.selectedDept.dn) : null,
)

const selectedDeptName = computed(() => {
  const member = oab.selectedMember
  return member && 'deptName' in member ? member.deptName : ''
})

const syncTimeText = computed(() => {
  if (!oab.membersSyncedAt) return '还没同步人员'
  return `${formatTime(oab.membersSyncedAt)} 同步${oab.dataStale ? '（较旧，建议再同步）' : ''}`
})

const progressText = computed(() => {
  if (!oab.syncing) return ''
  if (oab.syncStage === 'tree') return '正在拉取组织架构…'
  if (!oab.syncTotal) return '正在准备…'
  return `已扫描 ${formatCount(oab.syncDone)}/${formatCount(oab.syncTotal)} 个部门 · ${formatCount(oab.syncMembers)} 人`
})

function formatCount(value: number): string {
  return value.toLocaleString('zh-CN')
}

function formatTime(seconds: number): string {
  if (!seconds) return ''
  const date = new Date(seconds * 1000)
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return date.getFullYear() === new Date().getFullYear() ? stamp : `${date.getFullYear()}-${stamp}`
}

let lastFocusEmail = ''

/** 全局搜索跳转：按邮箱在本地通讯录里选中成员。 */
async function focusMember(email: string): Promise<void> {
  const text = email.trim()
  if (!text || text === lastFocusEmail) return
  lastFocusEmail = text
  keyword.value = text
  await oab.search(text)
  const hit = oab.searchResults.find(
    (member) => member.email.trim().toLowerCase() === text.toLowerCase(),
  )
  if (hit) oab.selectMember(hit)
  else oab.selectMember({ id: text, kind: 'U', name: text, email: text })
}

onMounted(async () => {
  await oab.init()
  await focusMember(props.focusEmail || '')
})

watch(
  () => props.focusEmail,
  (email) => {
    void focusMember(email || '')
  },
)

function onSync() {
  // 没登录时 store 会自己把登录窗口拉出来，登录成功后接着同步
  void oab.syncAll()
}

function onInput() {
  if (timer) clearTimeout(timer)
  const value = keyword.value
  timer = setTimeout(() => void oab.search(value), 260)
}

async function copyEmail() {
  const email = oab.selectedMember?.email
  if (!email) return
  try {
    await navigator.clipboard.writeText(email)
    copied.value = true
    setTimeout(() => (copied.value = false), 1600)
  } catch {
    copied.value = false
  }
}
</script>

<style scoped>
.oab-layout { flex: 1; display: grid; grid-template-columns: 360px 1fr; overflow: hidden; }
.tree-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-right: 1px solid var(--border);
  padding: 12px 12px 0 16px;
  overflow: hidden;
}
.session {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
  padding: 4px 0 10px;
  flex-wrap: wrap;
}
.session-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--border); flex-shrink: 0; }
.dot.ok { background: #3ba55d; }
.dot.wait { background: #e0a800; }
.dot.warn { background: #d9534f; }
.link {
  border: none;
  background: transparent;
  color: var(--primary);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}
.link:hover { background: transparent; text-decoration: underline; }
.link.muted { color: var(--text-muted); }
.link:disabled:hover { text-decoration: none; }
.link:disabled { opacity: 0.6; cursor: default; }
.local-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 0 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.local-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.primary-btn.small { padding: 3px 10px; font-size: 12px; }
.progress { font-size: 12px; color: var(--primary); padding: 0 0 8px; }
.dept { margin-left: 8px; }
.member-dept {
  color: var(--text-muted);
  font-size: 11px;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.search-box { display: flex; align-items: center; gap: 8px; padding-bottom: 8px; }
.search-box input { width: 100%; }
.spinner { font-size: 12px; color: var(--text-muted); white-space: nowrap; }
.tree-scroll { flex: 1; overflow-y: auto; padding-bottom: 24px; }
.flat-list { list-style: none; margin: 0; padding: 0; }
.section-title {
  display: flex; align-items: center; gap: 8px;
  font-size: 13px; font-weight: 600; color: var(--text-muted);
  margin: 6px 0 8px;
}
.section-title .muted { font-weight: 400; font-size: 12px; }
.member-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
}
.member-row:hover { background: var(--bg-subtle); }
.member-row.active { background: var(--bg-subtle); }
.member-name { flex-shrink: 0; }
.member-mail {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.badge {
  margin-left: auto; flex-shrink: 0; font-size: 11px;
  color: var(--text-muted); background: var(--chip-bg);
  border-radius: 4px; padding: 0 5px;
}
.tip { font-size: 12px; color: var(--text-muted); padding: 6px 4px; }
.tip.error { color: var(--danger, #c0392b); }
.empty-tree { padding: 24px 4px; font-size: 13px; color: var(--text); }
.empty-tree p { margin-bottom: 10px; }
.empty-tree .muted { color: var(--text-muted); font-size: 12px; }
.primary-btn { padding: 6px 14px; font-size: 13px; }
.detail-col { overflow-y: auto; padding: 20px 24px; }
.detail h3 { font-size: 16px; margin-bottom: 6px; }
.detail .mail { font-size: 13px; color: var(--text-muted); margin-bottom: 10px; }
.detail .meta { font-size: 12px; margin-bottom: 8px; }
.detail .tag {
  display: inline-block; background: var(--chip-bg); color: var(--chip-text);
  border-radius: 4px; padding: 0 6px; font-size: 11px;
}
.actions { display: flex; gap: 10px; margin-top: 16px; }
.back {
  border: none; background: transparent; color: var(--primary);
  font-size: 12px; padding: 0; margin-bottom: 12px; cursor: pointer;
}
.back:hover { text-decoration: underline; }
.dept-members { margin-top: 16px; padding-top: 8px; border-top: 1px solid var(--border); }
.member-list { list-style: none; margin: 0; padding: 0; }
.dept-member {
  display: flex; align-items: baseline; gap: 10px;
  padding: 7px 8px; border-radius: 6px; cursor: pointer; font-size: 13px;
}
.dept-member:hover { background: var(--bg-subtle); }
.dept-member-name { flex-shrink: 0; }
.dept-member-mail {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.secondary {
  border: 1px solid var(--border); background: var(--surface);
  border-radius: 6px; padding: 6px 14px; font-size: 13px; cursor: pointer;
}
.hint { margin-top: 10px; font-size: 12px; color: var(--text-muted); }
.detail-empty {
  height: 100%; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px;
}
</style>
