<template>
  <div class="oab-layout">
    <section class="tree-col">
      <!-- 会话状态 -->
      <div class="session" :class="oab.sessionState">
        <template v-if="oab.sessionState === 'ready'">
          <span class="dot ok" />
          <span class="session-text">已连接 {{ oab.session?.account || '企业通讯录' }}</span>
          <button class="link" :disabled="oab.treeLoading" @click="oab.loadTree(true)">
            {{ oab.treeLoading ? '同步中…' : '刷新组织树' }}
          </button>
          <button class="link muted" @click="oab.signOut()">退出</button>
        </template>
        <template v-else-if="oab.sessionState === 'pending'">
          <span class="dot wait" />
          <span class="session-text">请在弹出的窗口里登录企业邮箱</span>
          <button class="link" @click="oab.openLogin()">显示窗口</button>
          <button class="link muted" @click="oab.hideLogin()">隐藏</button>
        </template>
        <template v-else-if="oab.sessionState === 'expired'">
          <span class="dot warn" />
          <span class="session-text">网页会话已过期{{ oab.tree.length ? '，当前为缓存数据' : '' }}</span>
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
          <span class="session-text">未登录企业通讯录</span>
          <button class="link" @click="oab.openLogin()">登录</button>
        </template>
      </div>

      <!-- 搜索 -->
      <div class="search-box">
        <input
          v-model="keyword"
          placeholder="全公司搜索：姓名 / 拼音 / 邮箱"
          :disabled="!oab.usable && !oab.tree.length"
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
          <div v-if="oab.treeLoading && !oab.tree.length" class="tip">正在同步组织架构…</div>
          <ul v-else-if="oab.roots.length" class="flat-list">
            <OrgTreeNode v-for="node in oab.roots" :key="node.dn" :node="node" :depth="0" />
          </ul>
          <div v-else class="empty-tree">
            <p>企业通讯录需要先在网页里登录一次邮箱。</p>
            <p class="muted">登录后即可查看全公司部门与同事邮箱，写信时也能自动补全。</p>
            <button class="primary-btn" @click="oab.openLogin()">登录企业通讯录</button>
          </div>
        </template>
      </div>
    </section>

    <section class="detail-col">
      <div v-if="oab.selectedMember" class="detail">
        <h3>{{ oab.selectedMember.name }}</h3>
        <p class="mail">{{ oab.selectedMember.email }}</p>
        <p class="meta">
          <span class="tag">{{ oab.selectedMember.kind === 'X' ? '外部联系人' : '内部同事' }}</span>
        </p>
        <div class="actions">
          <button class="primary-btn" @click="emit('compose', oab.selectedMember.email)">写邮件</button>
          <button class="secondary" @click="copyEmail">复制邮箱</button>
        </div>
        <p v-if="copied" class="hint">已复制到剪贴板</p>
      </div>
      <div v-else-if="oab.selectedDept" class="detail">
        <h3>{{ oab.selectedDept.name }}</h3>
        <p class="meta muted">{{ oab.selectedDept.dn }}</p>
        <p v-if="deptPage" class="meta">
          直属成员 {{ deptPage.total }} 人 · 子部门 {{ oab.children(oab.selectedDept.dn).length }} 个
        </p>
        <div class="actions">
          <button class="secondary" @click="oab.loadMembers(oab.selectedDept.dn, true)">刷新成员</button>
        </div>
      </div>
      <div v-else class="detail-empty">选择部门或同事查看详情</div>
    </section>
  </div>
</template>

<script setup lang="ts">
/**
 * 企业通讯录面板（Coremail 组织树 + 全公司搜索）。
 *
 * 会话靠一个内嵌 WebView 登录一次取得（`oab_open_window`）：密码只输在真实登录页里，
 * YX 不接触密码，也不保存 sid；Cookie 读出来之后由 Rust 直接发 `oab:*` 请求。
 */
import { computed, onMounted, ref } from 'vue'
import OrgTreeNode from './OrgTreeNode.vue'
import { useContactsOabStore } from '../stores/contactsOab'

const emit = defineEmits<{ (event: 'compose', email: string): void }>()

const oab = useContactsOabStore()
const keyword = ref('')
const copied = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null

const deptPage = computed(() =>
  oab.selectedDept ? oab.membersOf(oab.selectedDept.dn) : null,
)

onMounted(() => void oab.init())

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
