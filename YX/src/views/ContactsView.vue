<template>
  <div class="app-layout">
    <SideNav active="contacts" />

    <main class="contacts-main">
      <header class="contacts-header" data-tauri-drag-region="deep">
        <div class="header-row">
          <div class="tabs">
            <button :class="{ active: tab === 'mine' }" @click="tab = 'mine'">云越通讯录</button>
            <button :class="{ active: tab === 'org' }" @click="tab = 'org'">邮件通讯录</button>
          </div>
          <div v-if="tab === 'mine'" class="header-actions">
            <div class="subtabs">
              <button
                :class="{ active: mineTab === 'org' }"
                @click="mineTab = 'org'"
              >
                组织架构
              </button>
              <button
                :class="{ active: mineTab === 'friends' }"
                @click="mineTab = 'friends'"
              >
                好友
              </button>
              <button
                :class="{ active: mineTab === 'groups' }"
                @click="mineTab = 'groups'"
              >
                群组
              </button>
            </div>
          </div>
        </div>
        <div v-if="tab === 'mine' && mineTab !== 'org'" class="search-box">
          <input
            v-model="keyword"
            placeholder="输入中文名 / 账号搜索，如 陈 或 chen"
            @input="onInput"
          />
          <span v-if="im.searching" class="spinner">搜索中…</span>
        </div>
      </header>

      <EnterpriseContacts v-if="tab === 'org'" :focus-email="focusEmail" @compose="composeTo" />
      <OrgDirectory
        v-else-if="mineTab === 'org'"
        @chat="onDirectoryChat"
        @compose="composeTo"
      />

      <div v-else class="contacts-body" :style="bodyStyle">
        <!-- 左栏：列表 -->
        <section class="list-col">
          <!-- 搜索结果 -->
          <template v-if="keyword.trim()">
            <div class="section-title">
              搜索结果（{{ im.searchResults.length }}）
              <span class="muted">点击查看详情</span>
            </div>
            <ul class="entry-list">
              <li
                v-for="c in im.searchResults"
                :key="c.kind + ':' + c.id"
                class="entry search-entry"
                :class="{ active: isActive(c) }"
                @click="select(c)"
              >
                <ContactAvatar
                  class="avatar"
                  :class="c.kind"
                  :id="c.id"
                  :type="c.fromType"
                  :name="c.name"
                />
                <div class="info">
                  <div class="name-row">
                    <span class="name">{{ c.name }}</span>
                    <span v-if="c.company" class="company" :title="c.company">{{ c.company }}</span>
                  </div>
                  <div v-if="kindLabel(c.kind) || c.dept" class="desc">
                    <span v-if="kindLabel(c.kind)" class="tag">{{ kindLabel(c.kind) }}</span>{{ c.dept || '' }}
                  </div>
                </div>
              </li>
              <li v-if="im.searchResults.length === 0 && !im.searching" class="empty">
                没有匹配的联系人或群组
              </li>
            </ul>
          </template>

          <!-- 默认：好友 / 群组（子标签切换） -->
          <template v-else>
            <template v-if="mineTab === 'friends'">
              <div class="section-title">
                我的好友（{{ friendsOnly.length }}）
                <button class="small secondary" @click="im.loadContacts()">刷新</button>
              </div>
              <ul class="entry-list">
                <li v-if="im.contactsLoading" class="empty">加载中…</li>
                <li
                  v-for="c in friendsOnly"
                  :key="'u:' + c.id"
                  class="entry"
                  :class="{ active: isActive(c) }"
                  @click="select(c)"
                >
                  <ContactAvatar
                    class="avatar user"
                    :id="c.id"
                    :type="c.fromType"
                    :name="c.name"
                  />
                  <div class="info">
                    <div class="name-row">
                      <span class="name">{{ c.name }}</span>
                      <span v-if="c.company" class="company" :title="c.company">{{ c.company }}</span>
                    </div>
                    <div v-if="c.dept" class="desc">{{ c.dept }}</div>
                  </div>
                </li>
                <li v-if="!im.contactsLoading && friendsOnly.length === 0" class="empty">
                  暂无好友
                </li>
              </ul>
            </template>

            <template v-else>
              <div class="section-title">
                我的群组（{{ groupsOnly.length }}）
                <button class="small primary-btn" @click="createOpen = true">创建群组</button>
              </div>
              <ul class="entry-list">
                <li
                  v-for="c in groupsOnly"
                  :key="'g:' + c.id"
                  class="entry"
                  :class="{ active: isActive(c) }"
                  @click="select(c)"
                >
                  <ContactAvatar
                    class="avatar group"
                    :id="c.id"
                    :type="c.fromType"
                    :name="c.name"
                  />
                  <div class="info">
                    <div class="name">{{ c.name }}</div>
                  </div>
                </li>
                <li v-if="groupsOnly.length === 0" class="empty">暂无群组</li>
              </ul>
            </template>
          </template>
        </section>

        <!-- 拖动调整联系人分栏宽度 -->
        <PaneResizer v-model="listWidth" storage-key="contacts_list_width" :min="260" :max="640" :reserve="360" />

        <!-- 右栏：详情 -->
        <section class="detail-col">
          <ContactDetailPanel
            v-if="selected"
            :key="selected.kind + ':' + selected.id"
            :kind="selected.kind"
            :id="selected.id"
            :name="selected.name"
            @chat="onPanelChat"
            @group-left="onGroupLeft"
          />
          <div v-else class="detail-empty">选择联系人或群组查看详情</div>
        </section>
      </div>
    </main>
    <CreateGroupModal
      :open="createOpen"
      @close="createOpen = false"
      @created="onGroupCreated"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import SideNav from '../components/SideNav.vue'
import CreateGroupModal from '../components/CreateGroupModal.vue'
import ContactDetailPanel from '../components/ContactDetailPanel.vue'
import ContactAvatar from '../components/ContactAvatar.vue'
import PaneResizer from '../components/PaneResizer.vue'
import EnterpriseContacts from '../components/EnterpriseContacts.vue'
import OrgDirectory from '../components/OrgDirectory.vue'
import { useAuthStore } from '../stores/auth'
import { useImStore } from '../stores/im'
import { FromType } from '../services/im/types'
import type { ContactEntry } from '../services/contact-client'
import type { OrgMember } from '../stores/orgDirectory'

const auth = useAuthStore()
const im = useImStore()
const createOpen = ref(false)
/** 顶部两栏：云越通讯录（UAM 组织架构 + 好友/群组）与邮件通讯录（Coremail 组织树）。 */
const tab = ref<'mine' | 'org'>('mine')
/** 云越通讯录内的子标签：组织架构 / 好友 / 群组。 */
const mineTab = ref<'org' | 'friends' | 'groups'>('org')
const route = useRoute()
const router = useRouter()
/** 全局搜索深链：/contacts?oab=<email> 直接打开邮件通讯录成员。 */
const focusEmail = ref('')
const keyword = ref('')
let timer: ReturnType<typeof setTimeout> | null = null
/** 联系人分栏宽度（可拖动 PaneResizer 调整） */
const listWidth = ref(340)
const bodyStyle = computed(() => ({
  gridTemplateColumns: `${listWidth.value}px 6px 1fr`,
}))

const friendsOnly = computed(() => im.contacts.filter((c) => c.kind === 'user'))
const groupsOnly = computed(() => im.contacts.filter((c) => c.kind === 'group'))

/** 当前选中（右栏展示）的联系人/群组 */
const selected = ref<ContactEntry | null>(null)

function applyOabDeepLink(): void {
  const email = String(route.query.oab || '').trim()
  if (!email) return
  tab.value = 'org'
  focusEmail.value = email
}

onMounted(() => {
  if (!auth.isLoggedIn) {
    router.replace('/login')
    return
  }
  applyOabDeepLink()
  if (im.contacts.length === 0 && !im.contactsLoading) im.loadContacts()
})

watch(
  () => route.query.oab,
  () => applyOabDeepLink(),
)

function onInput() {
  if (timer) clearTimeout(timer)
  const v = keyword.value
  timer = setTimeout(() => im.searchAll(v), 250)
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'org': return '部门'
    case 'serviceno': return '服务号'
    default: return ''
  }
}

function isActive(c: ContactEntry): boolean {
  return !!selected.value && selected.value.kind === c.kind && selected.value.id === c.id
}

function select(c: ContactEntry) {
  selected.value = c
}

function startChat(c: ContactEntry) {
  im.openChat(c.id, c.name, c.fromType)
  router.push('/chat')
}

/** 右栏详情里的「发消息」：优先用详情接口解析出的名称 */
function onPanelChat(name: string) {
  if (!selected.value) return
  startChat({ ...selected.value, name: name || selected.value.name })
}

/** 退群后：同步会话/列表并取消选中 */
function onGroupLeft() {
  if (selected.value) im.markLeftGroup(selected.value.id)
  selected.value = null
}

/** 云越通讯录组织树里的「发消息」：按用户开单聊 */
function onDirectoryChat(member: OrgMember) {
  startChat({ id: member.id, name: member.name, kind: 'user', fromType: FromType.USER })
}

/** 邮件通讯录里的「写邮件」：带邮箱跳到邮件页并打开写信 */
function composeTo(email: string) {
  router.push({ path: '/mail', query: { to: email } })
}

/** 建群成功：本端本地补会话并直接打开聊天，再刷新通讯录群列表（对齐官方 OpenChat 行为） */
function onGroupCreated(group: { id: string; name: string }) {
  createOpen.value = false
  im.openChat(group.id, group.name, FromType.GROUP)
  im.loadContacts()
  router.push('/chat')
}
</script>

<style scoped>
.app-layout { display: grid; grid-template-columns: 56px 1fr; height: 100%; }

.contacts-main { display: flex; flex-direction: column; overflow: hidden; background: var(--bg); }
.contacts-header {
  background: var(--panel); padding: 0 24px 10px; border-bottom: 1px solid var(--border);
}
.contacts-header h2 { font-size: 15px; font-weight: 600; }
.header-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: var(--titlebar-height); }
.primary-btn { padding: 6px 14px; font-size: 13px; }
.tabs { display: flex; gap: 4px; }
.tabs button {
  border: none; background: transparent; cursor: pointer;
  font-size: 14px; font-weight: 600; color: var(--text-muted);
  padding: 6px 10px; border-radius: 6px;
}
.tabs button:hover { background: var(--bg-subtle); }
.tabs button.active { color: var(--text); background: var(--bg-subtle); }
.header-actions { display: flex; align-items: center; gap: 12px; }
.subtabs { display: flex; gap: 2px; background: var(--bg-subtle); border-radius: 6px; padding: 2px; }
.subtabs button {
  border: none; background: transparent; cursor: pointer;
  font-size: 12px; color: var(--text-muted);
  padding: 4px 10px; border-radius: 4px;
}
.subtabs button:hover { color: var(--text); }
.subtabs button.active { background: var(--surface); color: var(--text); font-weight: 600; }
.search-box { position: relative; display: flex; align-items: center; }
.search-box input { max-width: 520px; }
.spinner { margin-left: 10px; font-size: 12px; color: var(--text-muted); }

.contacts-body { flex: 1; display: grid; grid-template-columns: 340px 6px 1fr; overflow: hidden; }
.list-col { overflow-y: auto; padding: 16px 12px 24px 20px; }
.detail-col { overflow: hidden; min-width: 0; }

.section-title {
  display: flex; align-items: center; gap: 12px; cursor: pointer;
  font-size: 13px; font-weight: 600; color: var(--text-muted);
  margin: 8px 0 10px;
}
.section-title .muted { font-weight: 400; font-size: 12px; }
.entry-list { list-style: none; margin-bottom: 24px; }
.entry {
  display: flex; align-items: center; gap: 12px; cursor: pointer;
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 8px; padding: 10px 14px; margin-bottom: 8px;
  transition: background 0.12s;
}
.entry:hover { background: var(--bg-subtle); }
.entry.active { background: var(--bg-subtle); border-color: var(--primary); }
.avatar {
  width: 40px; height: 40px; border-radius: 50%; flex-shrink: 0;
  color: #fff; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  font-weight: 600; font-size: 15px;
}
.avatar:not(.photo) { background: var(--primary); }
.avatar.user:not(.photo) { background: var(--primary); }
.avatar.group:not(.photo) { background: #4a90d9; }
.avatar.photo { background: transparent; border: none; }
.info { flex: 1; min-width: 0; }
.name-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.search-entry .name-row { flex-direction: column; align-items: flex-start; gap: 2px; }
.search-entry .name { overflow-wrap: anywhere; max-width: 100%; }
.name { font-size: 14px; font-weight: 500; cursor: pointer; }
.company {
  display: inline-block; background: var(--chip-bg); color: var(--chip-text);
  border-radius: 4px; padding: 0 6px; font-size: 11px;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.desc { font-size: 12px; color: var(--text-muted); margin-top: 2px; }
.tag {
  display: inline-block; background: var(--chip-bg); color: var(--chip-text);
  border-radius: 4px; padding: 0 6px; font-size: 11px; margin-right: 6px;
}
.small { padding: 5px 12px; font-size: 12px; }
.empty { text-align: center; color: var(--text-muted); padding: 20px; }
.detail-empty {
  height: 100%; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px;
}
</style>
