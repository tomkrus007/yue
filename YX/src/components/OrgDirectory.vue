<template>
  <div class="org-layout">
    <section class="tree-col">
      <div class="toolbar">
        <span class="local-text" :title="updatedText">
          <template v-if="org.units.length">
            {{ formatCount(org.units.length) }} 个部门 · {{ updatedText }}
          </template>
          <template v-else-if="org.loading">正在加载组织架构…</template>
          <template v-else>还没有组织架构数据</template>
        </span>
        <button class="primary-btn small" :disabled="org.loading" @click="org.refresh()">
          {{ org.loading ? '更新中…' : '刷新' }}
        </button>
      </div>
      <p v-if="org.error" class="tip error">{{ org.error }}</p>

      <div class="search-box">
        <input
          v-model="keyword"
          placeholder="搜索部门 / 同事姓名"
          :disabled="!org.units.length && org.loading"
          @input="onInput"
        />
        <span v-if="org.searching" class="spinner">搜索中…</span>
      </div>

      <div class="tree-scroll">
        <!-- 搜索结果 -->
        <template v-if="keyword.trim()">
          <div class="section-title">
            部门（{{ org.deptHits.length }}）
            <span class="muted">{{ keyword }}</span>
          </div>
          <ul class="flat-list">
            <li
              v-for="hit in org.deptHits"
              :key="'d:' + hit.unit.id"
              class="hit-row"
              :class="{ active: org.selectedDeptId === hit.unit.id }"
              @click="pickDept(hit.unit)"
            >
              <span class="hit-name">{{ hit.unit.name }}</span>
              <span class="hit-sub" :title="hit.path">{{ hit.path }}</span>
            </li>
            <li v-if="!org.searching && org.deptHits.length === 0" class="tip">
              没有匹配的部门
            </li>
          </ul>

          <div class="section-title">
            同事（{{ org.memberHits.length }}）
            <span v-if="org.searching" class="muted">搜索中…</span>
          </div>
          <ul class="flat-list">
            <li
              v-for="member in org.memberHits"
              :key="'m:' + member.id"
              class="hit-row"
              :class="{ active: org.selectedMember?.id === member.id }"
              @click="org.selectMember(member)"
            >
              <span class="hit-name">{{ member.name }}</span>
              <span v-if="member.deptName" class="hit-sub">{{ member.deptName }}</span>
              <span v-if="member.email" class="hit-mail" :title="member.email">{{ member.email }}</span>
            </li>
            <li v-if="org.searchError" class="tip error">{{ org.searchError }}</li>
            <li v-else-if="!org.searching && org.memberHits.length === 0" class="tip">
              没有匹配的同事
            </li>
          </ul>
        </template>

        <!-- 组织树 -->
        <template v-else>
          <div v-if="org.loading && !org.units.length" class="tip">正在读取组织架构…</div>
          <ul v-else-if="org.roots.length" class="flat-list">
            <OrgDirectoryNode v-for="node in org.roots" :key="node.id" :node="node" :depth="0" />
          </ul>
          <div v-else class="empty-tree">
            <p>还没有企业组织架构数据。</p>
            <p class="muted">点右上角「刷新」从服务器拉取全公司部门树。</p>
            <button class="primary-btn" @click="org.refresh()">立即刷新</button>
          </div>
        </template>
      </div>
    </section>

    <section class="detail-col">
      <!-- 成员详情：复用「好友」里的完整资料卡（账号/手机/部门/公司/岗位/邮箱） -->
      <div v-if="org.selectedMember" class="member-detail">
        <button v-if="org.selectedDept" class="back" @click="org.backToDept()">
          ← {{ org.selectedDept.name }}
        </button>
        <div class="member-panel">
          <ContactDetailPanel
            :key="org.selectedMember.id"
            kind="user"
            :id="org.selectedMember.id"
            :name="org.selectedMember.name"
            compose
            @chat="onPanelChat"
            @compose="onPanelCompose"
          />
        </div>
      </div>

      <!-- 部门：部门信息 + 直属成员 -->
      <div v-else-if="org.selectedDept" class="detail">
        <h3>{{ org.selectedDept.name }}</h3>
        <p class="meta muted path">{{ deptPath }}</p>
        <p v-if="deptPage" class="meta">
          直属成员 {{ formatCount(deptPage.total) }} 人<template
            v-if="org.isChildrenLoaded(org.selectedDept.id)"
          > · 子部门 {{ childCount }} 个</template>
        </p>
        <p v-if="deptPage && deptPage.fetchedAt" class="meta muted">
          数据时间 · {{ formatTime(deptPage.fetchedAt) }}
        </p>
        <div class="actions">
          <button
            class="secondary"
            :disabled="org.isLoadingMembers(org.selectedDept.id)"
            @click="org.loadMembers(org.selectedDept.id, true)"
          >
            刷新本部门
          </button>
        </div>

        <div class="dept-members">
          <div
            v-if="org.isLoadingMembers(org.selectedDept.id) && !deptPage"
            class="tip"
          >
            正在加载联系人…
          </div>
          <p v-else-if="org.membersError(org.selectedDept.id)" class="tip error">
            {{ org.membersError(org.selectedDept.id) }}
          </p>
          <template v-else-if="deptPage">
            <ul v-if="deptPage.members.length" class="member-list">
              <li
                v-for="member in deptPage.members"
                :key="'d:' + member.id"
                class="dept-member"
                @click="org.selectMember(member)"
              >
                <span class="dept-member-name">{{ member.name }}</span>
                <span v-if="member.post" class="dept-member-post">{{ member.post }}</span>
                <span v-if="member.mobile" class="dept-member-mobile">{{ member.mobile }}</span>
                <span v-if="member.email" class="dept-member-mail" :title="member.email">
                  {{ member.email }}
                </span>
              </li>
            </ul>
            <p v-else class="tip">该部门没有直属成员</p>
            <div v-if="deptPage.members.length < deptPage.total" class="more-row">
              <span class="tip">
                已显示 {{ formatCount(deptPage.members.length) }} / {{ formatCount(deptPage.total) }} 人
              </span>
              <button
                class="secondary small"
                :disabled="org.isLoadingMembers(org.selectedDept.id) || deptPage.exhausted"
                @click="org.loadMore(org.selectedDept.id)"
              >
                {{ org.isLoadingMembers(org.selectedDept.id) ? '加载中…' : '加载更多' }}
              </button>
            </div>
            <p v-if="org.isLoadingMembers(org.selectedDept.id)" class="tip">正在刷新…</p>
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
 * 云越通讯录面板：企业组织架构树 + 部门成员。
 *
 * 数据来自 UAM：顶层板块用 `v1/organizations/list`，子部门按展开逐个走
 * `v2/organizations/{orgId}/suborgs`（权威层级），成员走
 * `v1/organizations/users`。成员详情复用「好友」的 ContactDetailPanel。
 */
import { computed, onMounted, ref } from 'vue'
import ContactDetailPanel from './ContactDetailPanel.vue'
import OrgDirectoryNode from './OrgDirectoryNode.vue'
import { useOrgDirectoryStore, type OrgMember, type OrgUnit } from '../stores/orgDirectory'

const emit = defineEmits<{
  (event: 'chat', member: OrgMember): void
  (event: 'compose', email: string): void
}>()

const org = useOrgDirectoryStore()
const keyword = ref('')
let timer: ReturnType<typeof setTimeout> | null = null

const deptPage = computed(() =>
  org.selectedDept ? org.membersOf(org.selectedDept.id) : null,
)

const childCount = computed(() =>
  org.selectedDept ? org.children(org.selectedDept.id).length : 0,
)

const deptPath = computed(() =>
  org.selectedDept ? org.pathOf(org.selectedDept.id).join(' / ') : '',
)

const updatedText = computed(() => {
  if (!org.fetchedAt) return '还没同步'
  return `${formatTime(org.fetchedAt)} 更新`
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

function onInput() {
  if (timer) clearTimeout(timer)
  const value = keyword.value
  timer = setTimeout(() => void org.search(value), 260)
}

/** 搜索结果点部门：清搜索、展开上级并选中，右栏拉成员。 */
function pickDept(unit: OrgUnit) {
  org.clearSearch()
  keyword.value = ''
  org.expandAncestors(unit.id)
  org.selectDept(unit.id)
}

function onPanelChat(name: string) {
  const member = org.selectedMember
  if (!member) return
  emit('chat', { ...member, name: name || member.name })
}

function onPanelCompose(email: string) {
  emit('compose', email)
}

onMounted(() => void org.init())
</script>

<style scoped>
.org-layout { flex: 1; display: grid; grid-template-columns: 360px 1fr; overflow: hidden; }
.tree-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-right: 1px solid var(--border);
  padding: 12px 12px 0 16px;
  overflow: hidden;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 0 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.local-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.primary-btn.small { padding: 3px 10px; font-size: 12px; }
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
.hit-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
}
.hit-row:hover { background: var(--bg-subtle); }
.hit-row.active { background: var(--bg-subtle); color: var(--primary); }
.hit-name { flex-shrink: 0; }
.hit-sub {
  color: var(--text-muted); font-size: 11px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.hit-mail {
  margin-left: auto; color: var(--text-muted); font-size: 11px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px;
}
.tip { font-size: 12px; color: var(--text-muted); padding: 6px 4px; }
.tip.error { color: var(--danger, #c0392b); }
.empty-tree { padding: 24px 4px; font-size: 13px; color: var(--text); }
.empty-tree p { margin-bottom: 10px; }
.empty-tree .muted { color: var(--text-muted); font-size: 12px; }
.primary-btn { padding: 6px 14px; font-size: 13px; }
.detail-col { overflow-y: auto; padding: 20px 24px; }
.member-detail { height: 100%; display: flex; flex-direction: column; min-height: 0; }
.member-panel { flex: 1; min-height: 0; overflow: hidden; }
.detail h3 { font-size: 16px; margin-bottom: 6px; }
.detail .meta { font-size: 12px; margin-bottom: 8px; }
.detail .path { overflow-wrap: anywhere; }
.actions { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; }
.back {
  border: none; background: transparent; color: var(--primary);
  font-size: 12px; padding: 0; margin-bottom: 10px; cursor: pointer;
  align-self: flex-start;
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
.dept-member-post,
.dept-member-mobile {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dept-member-mail {
  margin-left: auto; color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.more-row { display: flex; align-items: center; gap: 10px; margin-top: 6px; }
.secondary {
  border: 1px solid var(--border); background: var(--surface);
  border-radius: 6px; padding: 6px 14px; font-size: 13px; cursor: pointer;
}
.secondary.small { padding: 3px 10px; font-size: 12px; }
.detail-empty {
  height: 100%; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px;
}
</style>
