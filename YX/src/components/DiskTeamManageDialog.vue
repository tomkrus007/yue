<template>
  <div v-if="open" class="dt-mask" @click.self="close">
    <section class="dt-dialog" role="dialog" aria-modal="true" aria-label="团队管理">
      <header class="dt-header">
        <div class="header-main">
          <button
            v-if="mode !== 'list'"
            class="secondary small back-btn"
            :disabled="busy"
            title="返回团队列表"
            @click="backToList"
          >
            ← 返回列表
          </button>
          <div class="header-title">
            <h3>{{ dialogTitle }}</h3>
            <span class="subtitle">{{ headerSubtitle }}</span>
          </div>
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

      <div class="dt-body">
        <!-- ================= 团队列表 ================= -->
        <template v-if="mode === 'list'">
          <div class="toolbar">
            <label class="scope-field" for="dt-list-scope">
              <span>列表范围</span>
              <select
                id="dt-list-scope"
                v-model="listScope"
                :disabled="busy || listLoading"
                @change="reloadTeams"
              >
                <option value="pan">云盘可见团队空间</option>
                <option value="joined">我加入的正式团队</option>
              </select>
            </label>
            <div class="toolbar-actions">
              <button
                class="secondary small"
                :disabled="busy || listLoading"
                title="刷新团队列表"
                @click="reloadTeams"
              >
                {{ listLoading ? '加载中…' : '刷新' }}
              </button>
              <button class="small" :disabled="busy" @click="startCreate">
                新建团队
              </button>
            </div>
          </div>
          <p class="hint">
            「云盘可见团队空间」来自 UAM 正式团队分页接口（pinToPan=true），包含被授权可见但未加入的团队；
            「我加入的正式团队」对应 pinToPan=false。无管理权限时仅可查看。
          </p>

          <div v-if="listLoading && !teams.length" class="state">加载中…</div>
          <div v-else-if="listError" class="error-box" role="alert">
            <span>{{ listError }}</span>
            <button
              class="secondary small"
              :disabled="busy || listLoading"
              @click="reloadTeams"
            >
              重试
            </button>
          </div>
          <div v-else-if="!teams.length" class="state">暂无可见的团队空间</div>
          <template v-else>
            <ul class="team-list">
              <li v-for="t in teams" :key="t.groupId || t.id">
                <button
                  type="button"
                  class="team-row"
                  :disabled="busy"
                  :title="t.name"
                  @click="enterDetail(t)"
                >
                  <ContactAvatar
                    class="team-avatar"
                    :id="t.groupId || t.id"
                    :type="2"
                    :name="t.name"
                  />
                  <span class="team-info">
                    <span class="team-name">{{ t.name }}</span>
                    <span class="team-meta">
                      <i
                        v-if="t.memberRole === 2 || t.memberRole === 1"
                        class="badge"
                        :class="roleClass(t.memberRole)"
                      >
                        {{ roleText(t.memberRole) }}
                      </i>
                      <span v-if="t.typeName">{{ t.typeName }}</span>
                      <span v-if="t.sceneType === 2" class="badge pinned">
                        已 Pin 到云盘
                      </span>
                      <span v-if="t.memberCount !== undefined">
                        成员 {{ t.memberCount }}
                      </span>
                      <span v-if="t.memberRole === 0" class="muted-text">
                        {{ roleText(0) }}
                      </span>
                      <span v-else-if="t.memberRole === -1" class="muted-text">
                        {{ roleText(-1) }}
                      </span>
                    </span>
                  </span>
                  <span class="row-action">管理 ›</span>
                </button>
              </li>
            </ul>
            <div class="list-foot">
              <span>
                已加载 {{ teams.length }}
                <template v-if="listTotal > teams.length"> / {{ listTotal }}</template>
              </span>
              <button
                v-if="listHasMore"
                class="secondary small"
                :disabled="busy || listLoading"
                @click="loadMoreTeams"
              >
                {{ listLoading ? '加载中…' : '加载更多' }}
              </button>
            </div>
          </template>
        </template>

        <!-- ================= 新建团队 ================= -->
        <template v-else-if="mode === 'create'">
          <div class="form-card">
            <div class="form-row">
              <label for="dt-create-name">团队名称 <em>*</em></label>
              <div class="input-line">
                <input
                  id="dt-create-name"
                  v-model="createName"
                  maxlength="20"
                  :disabled="busy"
                  placeholder="请输入团队名称（最多 20 字）"
                  @keydown.enter.prevent="submitCreate"
                />
                <span class="field-counter">{{ createName.length }}/20</span>
              </div>
            </div>

            <div class="form-row">
              <label for="dt-create-template">团队模板</label>
              <input
                id="dt-create-template"
                v-model="createTemplateId"
                :disabled="busy || templateLoading"
                placeholder="留空自动获取系统默认团队模板"
              />
              <span class="field-hint">
                <template v-if="templateLoading">正在获取默认模板…</template>
                <template v-else-if="templateError">
                  {{ templateError }}
                  <button
                    type="button"
                    class="link-btn"
                    :disabled="busy || templateLoading"
                    @click="loadTemplate"
                  >
                    重试
                  </button>
                </template>
                <template v-else-if="templateName">
                  已获取模板：{{ templateName }}
                </template>
                <template v-else>
                  提交时若模板 ID 为空会自动调用模板接口获取
                </template>
              </span>
            </div>

            <div class="form-row">
              <label>场景类型</label>
              <label class="check-row">
                <input
                  v-model="createWithWorkspace"
                  type="checkbox"
                  :disabled="busy"
                />
                <span>创建工作空间</span>
              </label>
              <span class="field-hint">
                勾选后按原版传 sceneType=2（创建并 Pin 到云盘）；不勾选传
                sceneType=3。
              </span>
            </div>

            <div class="form-row">
              <label>初始成员（可选）</label>
              <div class="picker-block">
                <div class="search-row">
                  <input
                    v-model="userKeyword"
                    :disabled="busy"
                    placeholder="搜索用户姓名 / 账号"
                    aria-label="搜索用户"
                    @input="onUserSearchInput"
                  />
                  <span v-if="userSearchLoading" class="field-hint">
                    搜索中…
                  </span>
                </div>
                <p v-if="userSearchError" class="error-text" role="alert">
                  {{ userSearchError }}
                </p>
                <ul v-if="userResults.length" class="search-results">
                  <li v-for="u in userResults" :key="u.id">
                    <button
                      type="button"
                      class="result-row"
                      :class="{ chosen: isCandidate(u.id) }"
                      :disabled="busy"
                      @click="toggleCandidate(u)"
                    >
                      <ContactAvatar
                        class="avatar"
                        :id="u.id"
                        :type="1"
                        :name="u.name"
                      />
                      <span class="result-name">{{ u.name }}</span>
                      <span class="result-id mono">{{ u.id }}</span>
                      <span class="result-pick">
                        {{ isCandidate(u.id) ? '已选' : '选择' }}
                      </span>
                    </button>
                  </li>
                </ul>
                <p
                  v-else-if="userKeyword.trim() && !userSearchLoading"
                  class="field-hint"
                >
                  未找到匹配用户，可手动输入用户 ID 添加。
                </p>
                <div class="manual-row">
                  <input
                    v-model="manualInput"
                    :disabled="busy"
                    placeholder="手动输入用户 ID / 邮箱（多个用逗号或换行分隔）"
                    aria-label="手动输入用户 ID"
                    @keydown.enter.prevent="addManualCandidates"
                  />
                  <button
                    type="button"
                    class="secondary small"
                    :disabled="busy || !manualInput.trim()"
                    @click="addManualCandidates"
                  >
                    加入
                  </button>
                </div>
                <div v-if="candidates.length" class="chips">
                  <span v-for="c in candidates" :key="c.id" class="chip">
                    <span class="chip-name">
                      {{ c.name && c.name !== c.id ? c.name + '（' + c.id + '）' : c.id }}
                    </span>
                    <button
                      type="button"
                      class="chip-remove"
                      :disabled="busy"
                      aria-label="移除"
                      @click="removeCandidate(c.id)"
                    >
                      ×
                    </button>
                  </span>
                </div>
                <p v-if="candidateError" class="error-text" role="alert">
                  {{ candidateError }}
                </p>
                <span class="field-hint">
                  创建后也可继续在团队详情中添加成员；创建人自动成为群主。
                </span>
              </div>
            </div>

            <p v-if="createError" class="error-text" role="alert">
              {{ createError }}
            </p>
            <div class="form-actions">
              <button class="secondary" :disabled="busy" @click="backToList">
                取消
              </button>
              <button
                :disabled="busy || !createName.trim()"
                @click="submitCreate"
              >
                {{ busy ? '创建中…' : '创建团队' }}
              </button>
            </div>
          </div>
        </template>

        <!-- ================= 团队详情 ================= -->
        <template v-else>
          <div v-if="detailLoading && !detail" class="state">加载中…</div>
          <div v-else-if="detailError" class="error-box" role="alert">
            <span>{{ detailError }}</span>
            <button
              class="secondary small"
              :disabled="busy"
              @click="loadDetail()"
            >
              重试
            </button>
          </div>
          <template v-else-if="detail">
            <div class="card detail-head">
              <div class="detail-title-row">
                <ContactAvatar
                  class="team-avatar large"
                  :id="teamId"
                  :type="2"
                  :name="displayName"
                />
                <div class="detail-title-text">
                  <div class="detail-name">{{ displayName }}</div>
                  <div class="detail-meta">
                    <i
                      v-if="roleText(role)"
                      class="badge"
                      :class="roleClass(role)"
                    >
                      {{ roleText(role) }}
                    </i>
                    <span v-if="detail.typeName">{{ detail.typeName }}</span>
                    <span v-if="detail.templateName">
                      {{ detail.templateName }}
                    </span>
                    <span>成员 {{ memberTotalText }}</span>
                    <span v-if="isPinned" class="badge pinned">
                      已 Pin 到云盘
                    </span>
                  </div>
                </div>
              </div>
              <div class="detail-id">
                团队 ID：<span class="mono">{{ teamId }}</span>
              </div>
              <div class="detail-actions">
                <button
                  v-if="canEditInfo"
                  class="secondary small"
                  :disabled="busy || editingInfo"
                  @click="startEditInfo"
                >
                  {{ editingInfo ? '编辑中…' : '编辑信息' }}
                </button>
                <button
                  v-if="canManagePin"
                  class="secondary small"
                  :disabled="busy"
                  :title="
                    isPinned
                      ? '取消后团队文档仅在群文档中展示'
                      : 'Pin 到云盘后可在云盘团队空间中看到'
                  "
                  @click="togglePin"
                >
                  {{ isPinned ? '取消 Pin 到云盘' : 'Pin 到云盘' }}
                </button>
                <button
                  v-if="canDismiss"
                  class="danger small"
                  :disabled="busy"
                  title="解散后团队所有文件将被永久删除"
                  @click="askDismiss"
                >
                  解散团队
                </button>
              </div>
            </div>

            <div v-if="editingInfo" class="edit-panel">
              <div class="form-row">
                <label for="dt-edit-name">团队名称</label>
                <input
                  id="dt-edit-name"
                  v-model="editName"
                  maxlength="20"
                  :disabled="busy"
                  placeholder="请输入团队名称（最多 20 字）"
                  @keydown.enter.prevent="saveInfo"
                />
              </div>
              <p v-if="editError" class="error-text" role="alert">
                {{ editError }}
              </p>
              <div class="form-actions">
                <button
                  class="secondary small"
                  :disabled="busy"
                  @click="cancelEditInfo"
                >
                  取消
                </button>
                <button
                  class="small"
                  :disabled="busy || !editName.trim()"
                  @click="saveInfo"
                >
                  {{ busy ? '保存中…' : '保存' }}
                </button>
              </div>
            </div>

            <p v-if="!canManageMembers" class="hint">
              当前账号不是团队管理员，仅可查看团队信息与成员列表。
            </p>

            <section class="members-section">
              <div class="section-head">
                <h4>
                  团队成员
                  <span v-if="membersTotal > 0" class="count">
                    （{{ membersTotal }}）
                  </span>
                </h4>
                <div class="section-actions">
                  <button
                    v-if="canManageMembers"
                    class="small"
                    :disabled="busy"
                    @click="toggleAddMember"
                  >
                    {{ showAddMember ? '收起添加' : '添加成员' }}
                  </button>
                  <button
                    class="secondary small"
                    :disabled="busy || membersLoading"
                    @click="reloadMembers"
                  >
                    {{ membersLoading ? '加载中…' : '刷新' }}
                  </button>
                </div>
              </div>

              <div v-if="showAddMember && canManageMembers" class="add-panel">
                <div class="add-panel-head">
                  <span>添加成员</span>
                  <span class="field-hint">
                    搜索 UAM 用户或手动输入用户 ID；多个 ID 可用逗号/换行分隔。
                  </span>
                </div>
                <div class="picker-block">
                  <div class="search-row">
                    <input
                      v-model="userKeyword"
                      :disabled="busy"
                      placeholder="搜索用户姓名 / 账号"
                      aria-label="搜索用户"
                      @input="onUserSearchInput"
                    />
                    <span v-if="userSearchLoading" class="field-hint">
                      搜索中…
                    </span>
                  </div>
                  <p v-if="userSearchError" class="error-text" role="alert">
                    {{ userSearchError }}
                  </p>
                  <ul v-if="userResults.length" class="search-results">
                    <li v-for="u in userResults" :key="u.id">
                      <button
                        type="button"
                        class="result-row"
                        :class="{ chosen: isCandidate(u.id) }"
                        :disabled="busy"
                        @click="toggleCandidate(u)"
                      >
                        <ContactAvatar
                          class="avatar"
                          :id="u.id"
                          :type="1"
                          :name="u.name"
                        />
                        <span class="result-name">{{ u.name }}</span>
                        <span class="result-id mono">{{ u.id }}</span>
                        <span class="result-pick">
                          {{ isCandidate(u.id) ? '已选' : '选择' }}
                        </span>
                      </button>
                    </li>
                  </ul>
                  <p
                    v-else-if="userKeyword.trim() && !userSearchLoading"
                    class="field-hint"
                  >
                    未找到匹配用户，可手动输入用户 ID 添加。
                  </p>
                  <div class="manual-row">
                    <input
                      v-model="manualInput"
                      :disabled="busy"
                      placeholder="手动输入用户 ID / 邮箱（多个用逗号或换行分隔）"
                      aria-label="手动输入用户 ID"
                      @keydown.enter.prevent="addManualCandidates"
                    />
                    <button
                      type="button"
                      class="secondary small"
                      :disabled="busy || !manualInput.trim()"
                      @click="addManualCandidates"
                    >
                      加入
                    </button>
                  </div>
                  <div v-if="candidates.length" class="chips">
                    <span v-for="c in candidates" :key="c.id" class="chip">
                      <span class="chip-name">
                        {{ c.name && c.name !== c.id ? c.name + '（' + c.id + '）' : c.id }}
                      </span>
                      <button
                        type="button"
                        class="chip-remove"
                        :disabled="busy"
                        aria-label="移除"
                        @click="removeCandidate(c.id)"
                      >
                        ×
                      </button>
                    </span>
                  </div>
                  <p v-if="candidateError" class="error-text" role="alert">
                    {{ candidateError }}
                  </p>
                </div>
                <div class="form-actions">
                  <button
                    class="secondary small"
                    :disabled="busy"
                    @click="cancelAddMember"
                  >
                    取消
                  </button>
                  <button
                    class="small"
                    :disabled="busy || !candidates.length"
                    @click="confirmAddMembers"
                  >
                    {{
                      busy
                        ? '添加中…'
                        : '添加成员（' + candidates.length + '）'
                    }}
                  </button>
                </div>
              </div>

              <div class="members-toolbar">
                <input
                  v-model="memberKeyword"
                  :disabled="busy"
                  placeholder="搜索团队成员（姓名 / 账号）"
                  aria-label="搜索团队成员"
                  @input="onMemberKeywordInput"
                />
                <span class="field-hint">
                  已加载 {{ members.length }}
                  <template v-if="membersTotal > members.length">
                    / {{ membersTotal }}
                  </template>
                </span>
              </div>

              <div v-if="membersError" class="error-box" role="alert">
                <span>{{ membersError }}</span>
                <button
                  class="secondary small"
                  :disabled="busy || membersLoading"
                  @click="reloadMembers"
                >
                  重试
                </button>
              </div>
              <div
                v-else-if="membersLoading && !members.length"
                class="state"
              >
                加载成员中…
              </div>
              <div v-else-if="!members.length" class="state">
                {{ memberKeyword.trim() ? '没有匹配的成员' : '团队暂无成员' }}
              </div>
              <ul v-else class="member-list">
                <li
                  v-for="m in members"
                  :key="m.userId"
                  class="member-row"
                >
                  <ContactAvatar
                    class="avatar"
                    :id="m.userId"
                    :type="1"
                    :name="memberDisplayName(m)"
                  />
                  <div class="member-info">
                    <div class="member-name">
                      {{ memberDisplayName(m) }}
                      <span v-if="m.userId === selfId" class="self-tag">
                        （我）
                      </span>
                      <i v-if="m.memberRole === 2" class="badge owner">
                        群主
                      </i>
                      <i v-else-if="m.memberRole === 1" class="badge admin">
                        管理员
                      </i>
                    </div>
                    <div class="member-meta">
                      <span v-if="m.loginId">{{ m.loginId }}</span>
                      <span v-if="m.email">{{ m.email }}</span>
                      <span class="mono">{{ m.userId }}</span>
                    </div>
                  </div>
                  <div class="member-ops">
                    <button
                      v-if="canToggleAdmin(m)"
                      class="secondary small"
                      :disabled="busy"
                      @click="askToggleAdmin(m)"
                    >
                      {{ m.memberRole === 1 ? '取消管理员' : '设为管理员' }}
                    </button>
                    <button
                      v-if="canTransferTo(m)"
                      class="secondary small"
                      :disabled="busy"
                      @click="askTransfer(m)"
                    >
                      转让
                    </button>
                    <button
                      v-if="canRemoveMember(m)"
                      class="danger small"
                      :disabled="busy"
                      @click="askRemoveMember(m)"
                    >
                      移除
                    </button>
                  </div>
                </li>
              </ul>
              <div v-if="membersHasMore" class="list-foot">
                <button
                  class="secondary small"
                  :disabled="busy || membersLoading"
                  @click="loadMoreMembers"
                >
                  {{ membersLoading ? '加载中…' : '加载更多成员' }}
                </button>
              </div>
            </section>
          </template>
          <div v-else class="state">未找到团队信息</div>
        </template>
      </div>

      <div v-if="notice" class="toast" role="status">{{ notice }}</div>
      <p v-if="actionError" class="error-text action-error" role="alert">
        {{ actionError }}
      </p>
    </section>
  </div>

  <ConfirmDialog
    :open="confirm.open"
    :title="confirm.title"
    :message="confirm.message"
    :ok-text="confirm.okText"
    :danger="confirm.danger"
    @close="closeConfirm"
    @confirm="runConfirm"
  />
</template>

<script lang="ts">
export interface DiskTeamTarget {
  id: string
  name?: string
  groupId?: string
  memberRole?: number
  sceneType?: number
  [key: string]: unknown
}

export interface DiskTeamChangePayload {
  action:
    | 'created'
    | 'updated'
    | 'members'
    | 'admin'
    | 'transferred'
    | 'dismissed'
    | 'pinned'
    | 'unpinned'
  teamId?: string
  name?: string
}
</script>

<script setup lang="ts">
/**
 * 云盘团队管理弹窗（F6）：
 * - 未传 team/groupId：团队列表（UAM 正式团队分页，可选云盘可见空间/我加入的团队）+ 新建团队；
 * - 传 team 或 groupId：直接进入团队详情（信息、成员分页/搜索、添加/移除、管理员、转让、解散、Pin）。
 *
 * 权限口径对齐现有群管理（group-client.ts）：
 *   memberRole：-1 非成员 / 0 普通 / 1 管理员 / 2 群主
 *   role > 0 可编辑信息/管理成员；role === 2 可设/取消管理员、转让、解散、Pin 到云盘。
 * 所有二次确认均使用应用内 ConfirmDialog，不使用原生 confirm/prompt/alert。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { authService } from '../services/auth'
import {
  addTeamMembers,
  cancelTeamAdmin,
  createTeam,
  dismissTeam,
  getTeamDetails,
  getTeamTemplateDetails,
  listFormalTeamsPage,
  listTeamMembers,
  pinTeamToPan,
  removeTeamMembers,
  setTeamAdmin,
  transferTeam,
  unpinTeamFromPan,
  updateTeamInfo,
  type DiskTeam,
  type DiskTeamDetail,
  type DiskTeamMember,
  type DiskTeamMemberInput,
} from '../services/disk-team'
import { searchSharePrincipals } from '../services/disk-pan'
import ContactAvatar from './ContactAvatar.vue'
import ConfirmDialog from './ConfirmDialog.vue'

interface UserOption {
  id: string
  name: string
}

interface ConfirmState {
  open: boolean
  title: string
  message: string
  okText: string
  danger: boolean
  run: null | (() => Promise<void>)
}

const props = withDefaults(
  defineProps<{
    open: boolean
    team?: DiskTeamTarget | null
    /** 兼容直接传 groupId；与 team.groupId/team.id 等效，team 优先 */
    groupId?: string
  }>(),
  { team: null, groupId: '' },
)

const emit = defineEmits<{
  'update:open': [value: boolean]
  changed: [payload?: DiskTeamChangePayload]
}>()

const TEAM_PAGE_SIZE = 50
const MEMBER_PAGE_SIZE = 100

const selfId = authService.getCurrentUserId()

/* ---------------- 基础状态 ---------------- */

const mode = ref<'list' | 'create' | 'detail'>('list')
const busy = ref(false)
const notice = ref('')
const actionError = ref('')

const teams = ref<DiskTeam[]>([])
const listLoading = ref(false)
const listError = ref('')
const listTotal = ref(0)
const listHasMore = ref(false)
const listScope = ref<'pan' | 'joined'>('pan')

const activeTeam = ref<DiskTeam | null>(null)
const detail = ref<DiskTeamDetail | null>(null)
const detailLoading = ref(false)
const detailError = ref('')

const members = ref<DiskTeamMember[]>([])
const membersTotal = ref(0)
const membersHasMore = ref(false)
const membersLoading = ref(false)
const membersError = ref('')
const memberKeyword = ref('')

const editingInfo = ref(false)
const editName = ref('')
const editError = ref('')

const createName = ref('')
const createTemplateId = ref('')
const templateName = ref('')
const templateLoading = ref(false)
const templateError = ref('')
const createWithWorkspace = ref(false)
const createError = ref('')

const showAddMember = ref(false)
const userKeyword = ref('')
const userResults = ref<UserOption[]>([])
const userSearchLoading = ref(false)
const userSearchError = ref('')
const manualInput = ref('')
const candidates = ref<UserOption[]>([])
const candidateError = ref('')

const confirm = ref<ConfirmState>({
  open: false,
  title: '提示',
  message: '',
  okText: '确定',
  danger: false,
  run: null,
})

let sessionSeq = 0
let listSeq = 0
let membersSeq = 0
let userSearchSeq = 0
let noticeTimer: ReturnType<typeof setTimeout> | undefined
let memberSearchTimer: ReturnType<typeof setTimeout> | undefined
let userSearchTimer: ReturnType<typeof setTimeout> | undefined

/* ---------------- 派生 ---------------- */

const targetTeamId = computed(() =>
  String(props.team?.groupId || props.team?.id || props.groupId || '').trim(),
)

const teamId = computed(() => {
  const fromDetail = detail.value?.groupId || detail.value?.id
  const fromActive = activeTeam.value?.groupId || activeTeam.value?.id
  const fromProp = props.team?.groupId || props.team?.id || props.groupId
  return String(fromDetail || fromActive || fromProp || '').trim()
})

const displayName = computed(
  () =>
    detail.value?.name ||
    activeTeam.value?.name ||
    props.team?.name ||
    teamId.value ||
    '团队详情',
)

const dialogTitle = computed(() => {
  if (mode.value === 'create') return '新建团队'
  if (mode.value === 'detail') return displayName.value
  return '团队管理'
})

const headerSubtitle = computed(() => {
  if (mode.value === 'create') return '填写名称并选择初始成员'
  if (mode.value === 'detail') return '团队信息与成员管理'
  return '查看并管理云盘团队空间'
})

const role = computed(() => {
  const value = detail.value?.memberRole ?? activeTeam.value?.memberRole ?? 0
  const num = Number(value)
  return Number.isFinite(num) ? num : 0
})

const isOwner = computed(() => role.value === 2)
// 待联调：权限口径沿用群管理（group-client.ts）与 bundle 的 teamManager=memberRole 2；
// 若生产允许管理员改团队信息/管理成员，以服务端返回为准，失败会在界面显示中文错误。
const canEditInfo = computed(() => role.value > 0)
const canManageMembers = computed(() => role.value > 0)
const canManageAdmin = computed(() => isOwner.value)
const canDismiss = computed(() => isOwner.value)
/** 原版 Pin/取消 Pin 的入口按 teamManager（群主，memberRole===2）展示 */
const canManagePin = computed(() => isOwner.value)

const isPinned = computed(() => {
  const scene = detail.value?.sceneType ?? activeTeam.value?.sceneType
  return Number(scene) === 2
})

const memberTotalText = computed(() => {
  const detailCount = Number(detail.value?.memberCount ?? 0)
  const count =
    Number.isFinite(detailCount) && detailCount > 0
      ? detailCount
      : membersTotal.value
  return count > 0 ? String(count) : '0'
})

/* ---------------- 展示辅助 ---------------- */

function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message
  if (typeof e === 'string' && e) return e
  return '未知错误'
}

function roleText(value: number): string {
  if (value === 2) return '群主'
  if (value === 1) return '管理员'
  if (value === 0) return '普通成员'
  if (value === -1) return '未加入'
  return ''
}

function roleClass(value: number): string {
  if (value === 2) return 'owner'
  if (value === 1) return 'admin'
  return ''
}

function memberDisplayName(m: DiskTeamMember): string {
  return m.nickName || m.name || m.userName || m.loginId || m.userId
}

function canRemoveMember(m: DiskTeamMember): boolean {
  if (role.value <= 0) return false
  if (m.userId === selfId) return false
  if (m.memberRole === 2) return false
  if (role.value === 2) return true
  return role.value === 1 && m.memberRole === 0
}

function canTransferTo(m: DiskTeamMember): boolean {
  return (
    role.value === 2 && m.userId !== selfId && m.memberRole !== 2
  )
}

function canToggleAdmin(m: DiskTeamMember): boolean {
  return (
    canManageAdmin.value && m.userId !== selfId && m.memberRole !== 2
  )
}

function showToast(msg: string) {
  notice.value = msg
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    notice.value = ''
  }, 2600)
}

/* ---------------- 重置 ---------------- */

function resetCandidatePicker() {
  clearTimeout(userSearchTimer)
  userSearchSeq += 1
  userKeyword.value = ''
  userResults.value = []
  userSearchLoading.value = false
  userSearchError.value = ''
  manualInput.value = ''
  candidates.value = []
  candidateError.value = ''
}

function resetCreateState() {
  createName.value = ''
  createTemplateId.value = ''
  templateName.value = ''
  templateLoading.value = false
  templateError.value = ''
  createWithWorkspace.value = false
  createError.value = ''
  resetCandidatePicker()
}

function resetAll() {
  sessionSeq += 1
  listSeq += 1
  membersSeq += 1
  clearTimeout(noticeTimer)
  clearTimeout(memberSearchTimer)
  notice.value = ''
  actionError.value = ''
  busy.value = false
  confirm.value = {
    open: false,
    title: '提示',
    message: '',
    okText: '确定',
    danger: false,
    run: null,
  }
  mode.value = 'list'
  teams.value = []
  listLoading.value = false
  listError.value = ''
  listTotal.value = 0
  listHasMore.value = false
  listScope.value = 'pan'
  activeTeam.value = null
  detail.value = null
  detailLoading.value = false
  detailError.value = ''
  members.value = []
  membersTotal.value = 0
  membersHasMore.value = false
  membersLoading.value = false
  membersError.value = ''
  memberKeyword.value = ''
  editingInfo.value = false
  editName.value = ''
  editError.value = ''
  showAddMember.value = false
  resetCreateState()
}

/* ---------------- 团队列表 ---------------- */

async function loadTeams(reset: boolean) {
  const seq = ++listSeq
  const session = sessionSeq
  const offset = reset ? 0 : teams.value.length
  if (reset) {
    listTotal.value = 0
    listHasMore.value = false
  }
  listLoading.value = true
  listError.value = ''
  try {
    const page = await listFormalTeamsPage({
      scope: 1,
      isCount: true,
      pinToPan: listScope.value === 'pan',
      offset,
      limit: TEAM_PAGE_SIZE,
    })
    if (seq !== listSeq || session !== sessionSeq) return
    if (reset) {
      teams.value = page.items
    } else {
      const seen = new Set(teams.value.map((t) => t.groupId || t.id))
      const extra = page.items.filter(
        (t) => !seen.has(t.groupId || t.id),
      )
      teams.value = [...teams.value, ...extra]
    }
    listTotal.value = Math.max(page.total || 0, teams.value.length)
    listHasMore.value =
      page.hasMore && (reset || page.items.length > 0)
  } catch (e: unknown) {
    if (seq !== listSeq || session !== sessionSeq) return
    listError.value = '加载团队列表失败：' + errorMessage(e)
  } finally {
    if (seq === listSeq && session === sessionSeq) {
      listLoading.value = false
    }
  }
}

function reloadTeams() {
  if (busy.value) return
  void loadTeams(true)
}

function loadMoreTeams() {
  if (busy.value || listLoading.value || !listHasMore.value) return
  void loadTeams(false)
}

/* ---------------- 团队详情 / 成员 ---------------- */

async function loadDetail(silent = false): Promise<boolean> {
  const id = teamId.value
  if (!id) {
    if (!silent) detailError.value = '缺少团队 ID'
    return false
  }
  const session = sessionSeq
  if (!silent) {
    detailLoading.value = true
    detailError.value = ''
  }
  try {
    const d = await getTeamDetails(id)
    if (session !== sessionSeq) return false
    if (!d) throw new Error('未找到团队信息或团队已解散')
    detail.value = d
    if (!activeTeam.value) activeTeam.value = { ...d }
    if (!editingInfo.value) editName.value = d.name || ''
    return true
  } catch (e: unknown) {
    if (session !== sessionSeq) return false
    if (!silent) detailError.value = '加载团队详情失败：' + errorMessage(e)
    return false
  } finally {
    if (!silent && session === sessionSeq) detailLoading.value = false
  }
}

async function loadMembers(append: boolean) {
  const id = teamId.value
  if (!id) return
  if (append && (membersLoading.value || !membersHasMore.value)) return
  const seq = ++membersSeq
  const session = sessionSeq
  const keyword = memberKeyword.value.trim()
  const offset = append ? members.value.length : 0
  membersLoading.value = true
  membersError.value = ''
  try {
    const page = await listTeamMembers(id, {
      keyword,
      offset,
      limit: MEMBER_PAGE_SIZE,
    })
    if (seq !== membersSeq || session !== sessionSeq) return
    if (append) {
      const seen = new Set(members.value.map((m) => m.userId))
      const extra = page.members.filter((m) => !seen.has(m.userId))
      members.value = [...members.value, ...extra]
      membersTotal.value = Math.max(
        page.total || 0,
        members.value.length,
      )
      membersHasMore.value = page.hasMore && extra.length > 0
    } else {
      members.value = page.members
      membersTotal.value = Math.max(
        page.total || 0,
        members.value.length,
      )
      membersHasMore.value = page.hasMore
    }
  } catch (e: unknown) {
    if (seq !== membersSeq || session !== sessionSeq) return
    membersError.value = '加载团队成员失败：' + errorMessage(e)
  } finally {
    if (seq === membersSeq && session === sessionSeq) {
      membersLoading.value = false
    }
  }
}

function reloadMembers() {
  if (busy.value) return
  clearTimeout(memberSearchTimer)
  void loadMembers(false)
}

function onMemberKeywordInput() {
  clearTimeout(memberSearchTimer)
  memberSearchTimer = setTimeout(() => {
    void loadMembers(false)
  }, 300)
}

function loadMoreMembers() {
  if (busy.value) return
  void loadMembers(true)
}

async function enterDetail(team: DiskTeam | null) {
  sessionSeq += 1
  membersSeq += 1
  clearTimeout(memberSearchTimer)
  clearTimeout(userSearchTimer)
  activeTeam.value = team
  detail.value = null
  detailError.value = ''
  detailLoading.value = false
  members.value = []
  membersTotal.value = 0
  membersHasMore.value = false
  membersError.value = ''
  membersLoading.value = false
  memberKeyword.value = ''
  editingInfo.value = false
  editName.value = team?.name || ''
  editError.value = ''
  showAddMember.value = false
  actionError.value = ''
  resetCandidatePicker()
  mode.value = 'detail'
  if (!teamId.value) {
    detailError.value = '缺少团队 ID'
    return
  }
  await Promise.all([loadDetail(), loadMembers(false)])
}

function backToList() {
  if (busy.value) return
  sessionSeq += 1
  listSeq += 1
  membersSeq += 1
  clearTimeout(memberSearchTimer)
  clearTimeout(userSearchTimer)
  mode.value = 'list'
  activeTeam.value = null
  detail.value = null
  detailError.value = ''
  detailLoading.value = false
  members.value = []
  membersTotal.value = 0
  membersHasMore.value = false
  membersError.value = ''
  membersLoading.value = false
  memberKeyword.value = ''
  editingInfo.value = false
  editName.value = ''
  editError.value = ''
  showAddMember.value = false
  actionError.value = ''
  resetCreateState()
  void loadTeams(true)
}

/* ---------------- 新建团队 ---------------- */

function startCreate() {
  if (busy.value) return
  actionError.value = ''
  resetCreateState()
  mode.value = 'create'
  void loadTemplate()
}

async function loadTemplate() {
  const session = sessionSeq
  templateLoading.value = true
  templateError.value = ''
  try {
    const info = await getTeamTemplateDetails()
    if (session !== sessionSeq) return
    if (!info || !info.id) throw new Error('模板接口未返回模板 ID')
    if (!createTemplateId.value.trim()) createTemplateId.value = info.id
    templateName.value = info.name || ''
  } catch (e: unknown) {
    if (session !== sessionSeq) return
    templateError.value = '获取团队模板失败：' + errorMessage(e)
  } finally {
    if (session === sessionSeq) templateLoading.value = false
  }
}

async function submitCreate() {
  if (busy.value) return
  createError.value = ''
  candidateError.value = ''
  const name = createName.value.trim()
  if (!name) {
    createError.value = '请输入团队名称'
    return
  }
  if (name.length > 20) {
    createError.value = '团队名称不能超过 20 个字'
    return
  }
  const templateId = createTemplateId.value.trim()
  busy.value = true
  try {
    const result = await createTeam({
      name,
      templateId: templateId || undefined,
      users: candidates.value.map((c) => c.id),
      sceneType: createWithWorkspace.value ? 2 : 3,
    })
    const newId = result.groupId
    emit('changed', {
      action: 'created',
      teamId: newId || undefined,
      name,
    })
    showToast('团队创建成功')
    resetCreateState()
    if (newId) {
      const created: DiskTeam = {
        id: newId,
        groupId: newId,
        name,
        memberRole: 2,
      }
      await enterDetail(created)
    } else {
      mode.value = 'list'
      await loadTeams(true)
    }
  } catch (e: unknown) {
    createError.value = '创建团队失败：' + errorMessage(e)
  } finally {
    busy.value = false
  }
}

/* ---------------- 编辑信息 / Pin ---------------- */

function startEditInfo() {
  if (busy.value) return
  editName.value = detail.value?.name || displayName.value
  editError.value = ''
  editingInfo.value = true
}

function cancelEditInfo() {
  if (busy.value) return
  editingInfo.value = false
  editError.value = ''
}

async function saveInfo() {
  if (busy.value) return
  const name = editName.value.trim()
  if (!name) {
    editError.value = '请输入团队名称'
    return
  }
  if (name.length > 20) {
    editError.value = '团队名称不能超过 20 个字'
    return
  }
  if (name === (detail.value?.name || '')) {
    editingInfo.value = false
    return
  }
  busy.value = true
  editError.value = ''
  actionError.value = ''
  try {
    const id = teamId.value
    await updateTeamInfo(id, { name })
    if (detail.value) detail.value.name = name
    if (activeTeam.value) activeTeam.value.name = name
    editingInfo.value = false
    showToast('团队信息已更新')
    emit('changed', { action: 'updated', teamId: id, name })
    await loadDetail(true)
  } catch (e: unknown) {
    editError.value = '修改团队信息失败：' + errorMessage(e)
  } finally {
    busy.value = false
  }
}

async function togglePin() {
  if (busy.value || !detail.value) return
  const pin = !isPinned.value
  const id = teamId.value
  busy.value = true
  actionError.value = ''
  try {
    if (pin) await pinTeamToPan(id)
    else await unpinTeamFromPan(id)
    if (detail.value) detail.value.sceneType = pin ? 2 : 1
    if (activeTeam.value) activeTeam.value.sceneType = pin ? 2 : 1
    showToast(pin ? '已 Pin 到云盘' : '已取消 Pin 到云盘')
    emit('changed', { action: pin ? 'pinned' : 'unpinned', teamId: id })
    await loadDetail(true)
  } catch (e: unknown) {
    actionError.value =
      (pin ? 'Pin 到云盘失败：' : '取消 Pin 失败：') + errorMessage(e)
  } finally {
    busy.value = false
  }
}

/* ---------------- 成员添加（搜索/手工） ---------------- */

function onUserSearchInput() {
  clearTimeout(userSearchTimer)
  if (!userKeyword.value.trim()) {
    userSearchSeq += 1
    userResults.value = []
    userSearchLoading.value = false
    userSearchError.value = ''
    return
  }
  userSearchTimer = setTimeout(() => {
    void searchUsers()
  }, 280)
}

async function searchUsers() {
  const kw = userKeyword.value.trim()
  const seq = ++userSearchSeq
  userSearchError.value = ''
  if (!kw) {
    userResults.value = []
    userSearchLoading.value = false
    return
  }
  userSearchLoading.value = true
  try {
    const list = await searchSharePrincipals(kw)
    if (seq !== userSearchSeq) return
    const excluded = new Set<string>()
    if (selfId) excluded.add(selfId)
    if (mode.value === 'detail') {
      for (const m of members.value) excluded.add(m.userId)
    }
    userResults.value = list
      .filter((p) => p.code === 'user' && p.id && !excluded.has(p.id))
      .map((p) => ({ id: p.id, name: p.name || p.id }))
  } catch (e: unknown) {
    if (seq !== userSearchSeq) return
    userResults.value = []
    userSearchError.value =
      '搜索用户失败：' + errorMessage(e) + '（可手动输入用户 ID）'
  } finally {
    if (seq === userSearchSeq) userSearchLoading.value = false
  }
}

function isCandidate(id: string): boolean {
  return candidates.value.some((c) => c.id === id)
}

function toggleCandidate(user: UserOption) {
  if (busy.value) return
  candidateError.value = ''
  const index = candidates.value.findIndex((c) => c.id === user.id)
  if (index >= 0) {
    candidates.value = candidates.value.filter((c) => c.id !== user.id)
  } else {
    candidates.value = [...candidates.value, { id: user.id, name: user.name }]
  }
}

function removeCandidate(id: string) {
  if (busy.value) return
  candidates.value = candidates.value.filter((c) => c.id !== id)
}

function addManualCandidates() {
  if (busy.value) return
  // 待联调：UAM 添加成员接口的 id 以用户搜索结果返回的 userId 为准；手工输入
  // 邮箱/账号时原样作为 id 提交，若生产要求 userId 需通过搜索选中后再添加。
  const raw = manualInput.value.trim()
  if (!raw) return
  const parts = raw
    .split(/[\s,，;；\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const seen = new Set(candidates.value.map((c) => c.id))
  const existingMembers =
    mode.value === 'detail'
      ? new Set(members.value.map((m) => m.userId))
      : new Set<string>()
  let added = 0
  for (const part of parts) {
    if (!part) continue
    if (part === selfId) continue
    if (seen.has(part) || existingMembers.has(part)) continue
    seen.add(part)
    candidates.value.push({ id: part, name: part })
    added += 1
  }
  manualInput.value = ''
  if (added === 0) {
    candidateError.value = '未加入新成员（可能重复、是自己或已在团队中）'
  } else {
    candidateError.value = ''
  }
}

function toggleAddMember() {
  if (busy.value) return
  showAddMember.value = !showAddMember.value
  resetCandidatePicker()
}

function cancelAddMember() {
  if (busy.value) return
  showAddMember.value = false
  resetCandidatePicker()
}

async function confirmAddMembers() {
  if (busy.value) return
  candidateError.value = ''
  if (!candidates.value.length) {
    candidateError.value = '请先选择或输入要添加的成员'
    return
  }
  const id = teamId.value
  const inputs: DiskTeamMemberInput[] = candidates.value.map((c) => {
    const input: DiskTeamMemberInput = { id: c.id }
    if (c.name && c.name !== c.id) input.nickName = c.name
    return input
  })
  busy.value = true
  actionError.value = ''
  try {
    await addTeamMembers(id, inputs)
    showToast('成员已添加')
    showAddMember.value = false
    resetCandidatePicker()
    emit('changed', { action: 'members', teamId: id })
    await Promise.all([loadDetail(true), loadMembers(false)])
  } catch (e: unknown) {
    candidateError.value = '添加成员失败：' + errorMessage(e)
  } finally {
    busy.value = false
  }
}

/* ---------------- 成员管理 / 转让 / 解散 ---------------- */

function askConfirm(opts: {
  title: string
  message: string
  okText: string
  danger: boolean
  run: () => Promise<void>
}) {
  if (busy.value) return
  confirm.value = { open: true, ...opts }
}

function closeConfirm() {
  if (busy.value) return
  confirm.value.open = false
}

function runConfirm() {
  if (busy.value) return
  const run = confirm.value.run
  confirm.value.open = false
  void run?.()
}

function askToggleAdmin(m: DiskTeamMember) {
  const add = m.memberRole !== 1
  const name = memberDisplayName(m)
  askConfirm({
    title: add ? '设置管理员' : '取消管理员',
    message: add
      ? `确定将「${name}」设为团队管理员？`
      : `确定取消「${name}」的团队管理员资格？`,
    okText: add ? '设为管理员' : '取消管理员',
    danger: !add,
    run: async () => {
      const id = teamId.value
      busy.value = true
      actionError.value = ''
      try {
        if (add) await setTeamAdmin(id, m.userId)
        else await cancelTeamAdmin(id, m.userId)
        showToast(add ? '已设为管理员' : '已取消管理员')
        emit('changed', { action: 'admin', teamId: id })
        await Promise.all([loadDetail(true), loadMembers(false)])
      } catch (e: unknown) {
        actionError.value =
          (add ? '设置管理员失败：' : '取消管理员失败：') + errorMessage(e)
      } finally {
        busy.value = false
      }
    },
  })
}

function askRemoveMember(m: DiskTeamMember) {
  const name = memberDisplayName(m)
  askConfirm({
    title: '移除成员',
    message: `确定将「${name}」移出团队？移除后该成员将无法访问团队文档。`,
    okText: '移除',
    danger: true,
    run: async () => {
      const id = teamId.value
      busy.value = true
      actionError.value = ''
      try {
        await removeTeamMembers(id, [m.userId])
        showToast('成员已移除')
        emit('changed', { action: 'members', teamId: id })
        await Promise.all([loadDetail(true), loadMembers(false)])
      } catch (e: unknown) {
        actionError.value = '移除成员失败：' + errorMessage(e)
      } finally {
        busy.value = false
      }
    },
  })
}

function askTransfer(m: DiskTeamMember) {
  const name = memberDisplayName(m)
  askConfirm({
    title: '转让团队',
    message: `确定把团队转让给「${name}」？转让后你将成为普通成员，且不再拥有团队管理权限。`,
    okText: '转让',
    danger: true,
    run: async () => {
      const id = teamId.value
      busy.value = true
      actionError.value = ''
      try {
        await transferTeam(id, m.userId)
        showToast('团队已转让')
        emit('changed', { action: 'transferred', teamId: id })
        await Promise.all([loadDetail(true), loadMembers(false)])
      } catch (e: unknown) {
        actionError.value = '转让团队失败：' + errorMessage(e)
      } finally {
        busy.value = false
      }
    },
  })
}

function askDismiss() {
  const id = teamId.value
  const name = displayName.value
  askConfirm({
    title: '解散团队',
    message: `解散团队后，本团队所有文件将被永久删除且无法恢复。确定要解散「${name}」吗？`,
    okText: '解散团队',
    danger: true,
    run: async () => {
      busy.value = true
      actionError.value = ''
      try {
        await dismissTeam(id)
        showToast('团队已解散')
        emit('changed', { action: 'dismissed', teamId: id, name })
        emit('update:open', false)
      } catch (e: unknown) {
        actionError.value = '解散团队失败：' + errorMessage(e)
      } finally {
        busy.value = false
      }
    },
  })
}

/* ---------------- 打开 / 关闭 ---------------- */

function initFromProps() {
  resetAll()
  if (targetTeamId.value) {
    const raw = props.team && typeof props.team === 'object' ? props.team : null
    const id = targetTeamId.value
    const roleNum = Number(raw?.memberRole)
    const team: DiskTeam = {
      ...(raw || {}),
      id,
      groupId: String(raw?.groupId || id),
      name: String(raw?.name || id),
      memberRole: Number.isFinite(roleNum) ? roleNum : 0,
    }
    void enterDetail(team)
  } else {
    mode.value = 'list'
    void loadTeams(true)
  }
}

function close() {
  if (busy.value) return
  emit('update:open', false)
}

watch(
  () => props.open,
  (open) => {
    if (open) initFromProps()
    else resetAll()
  },
  { immediate: true },
)

watch(targetTeamId, (id, prev) => {
  if (props.open && id !== prev) initFromProps()
})

onBeforeUnmount(() => {
  clearTimeout(noticeTimer)
  clearTimeout(memberSearchTimer)
  clearTimeout(userSearchTimer)
})
</script>

<style scoped>
.dt-mask {
  position: fixed;
  inset: 0;
  z-index: 85;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
}
.dt-dialog {
  position: relative;
  width: min(760px, 94vw);
  height: min(780px, 92vh);
  background: var(--surface);
  border-radius: 10px;
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.dt-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.header-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}
.header-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.dt-header h3 {
  font-size: 16px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.subtitle {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
button.small {
  padding: 4px 10px;
  font-size: 12px;
}
.back-btn {
  flex-shrink: 0;
}
.dt-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px;
}

.toolbar {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.scope-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--text-muted);
}
.scope-field select {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 13px;
  font-family: inherit;
  color: var(--text);
  background: var(--surface);
  outline: none;
}
.scope-field select:focus {
  border-color: var(--primary);
}
.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.hint {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.7;
  margin: 8px 0;
}
.muted-text {
  color: var(--text-muted);
  font-size: 11px;
}
.state {
  text-align: center;
  color: var(--text-muted);
  padding: 32px 8px;
  font-size: 13px;
}
.error-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  margin: 10px 0;
  border-radius: 8px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
  line-height: 1.6;
  word-break: break-word;
}
.error-text {
  font-size: 12px;
  color: var(--danger);
  line-height: 1.6;
  margin: 6px 0;
  word-break: break-word;
}
.action-error {
  margin: 0;
  padding: 8px 18px 12px;
  flex-shrink: 0;
}

/* 团队列表 */
.team-list {
  list-style: none;
  margin-top: 10px;
}
.team-list li + li {
  border-top: 1px solid var(--divider);
}
.team-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 8px;
  background: transparent;
  color: var(--text);
  text-align: left;
  border-radius: 8px;
}
.team-row:hover {
  background: var(--hover);
}
.team-avatar {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  flex-shrink: 0;
  background: var(--info-soft);
  color: var(--info-text);
  font-weight: 600;
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.team-avatar.large {
  width: 46px;
  height: 46px;
  border-radius: 12px;
  font-size: 17px;
}
.team-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.team-name {
  font-size: 14px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.team-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.row-action {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--primary);
}
.badge {
  font-style: normal;
  font-size: 11px;
  border-radius: 4px;
  padding: 0 5px;
  line-height: 18px;
  background: var(--chip-bg);
  color: var(--chip-text);
}
.badge.owner {
  background: var(--primary-soft);
  color: var(--primary-soft-text);
}
.badge.admin {
  background: var(--info-soft);
  color: var(--info-text);
}
.badge.pinned {
  background: var(--success-soft);
  color: var(--success);
}
.list-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-muted);
}

/* 表单 */
.form-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.form-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.form-row > label {
  font-size: 12px;
  color: var(--text-muted);
}
.form-row em {
  color: var(--danger);
  font-style: normal;
}
.input-line {
  display: flex;
  align-items: center;
  gap: 8px;
}
.field-counter {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-muted);
}
.field-hint {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.6;
}
.check-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text);
  cursor: pointer;
}
.check-row input {
  width: 14px;
  height: 14px;
  padding: 0;
  flex-shrink: 0;
}
.form-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}
.link-btn {
  background: transparent;
  color: var(--link);
  padding: 0 2px;
  font-size: 12px;
  border-radius: 4px;
}
.link-btn:hover {
  background: transparent;
  text-decoration: underline;
}

/* 成员选择 */
.picker-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-subtle);
}
.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.search-row input {
  flex: 1;
  min-width: 0;
}
.search-results {
  list-style: none;
  max-height: 180px;
  overflow-y: auto;
  border: 1px solid var(--divider);
  border-radius: 6px;
  background: var(--surface);
}
.search-results li + li {
  border-top: 1px solid var(--divider);
}
.result-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  background: transparent;
  color: var(--text);
  text-align: left;
}
.result-row:hover {
  background: var(--hover);
}
.result-row.chosen {
  background: var(--primary-soft);
}
.result-name {
  font-size: 13px;
  flex-shrink: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.result-id {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
}
.result-pick {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--primary);
}
.manual-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.manual-row input {
  flex: 1;
  min-width: 0;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 3px 6px 3px 8px;
  border-radius: 999px;
  background: var(--chip-bg);
  color: var(--chip-text);
  font-size: 12px;
}
.chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}
.chip-remove {
  background: transparent;
  color: var(--text-muted);
  padding: 0 3px;
  font-size: 14px;
  line-height: 1;
  border-radius: 50%;
}
.chip-remove:hover {
  background: var(--hover);
  color: var(--text);
}

/* 详情 */
.card {
  padding: 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  background: var(--bg-subtle);
}
.detail-head {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.detail-title-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.detail-title-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.detail-name {
  font-size: 15px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.detail-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.detail-id {
  font-size: 12px;
  color: var(--text-muted);
  word-break: break-all;
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.mono {
  font-family: Menlo, monospace;
  font-size: 12px;
  word-break: break-all;
}
.edit-panel {
  margin-top: 10px;
  padding: 12px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.members-section {
  margin-top: 14px;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.section-head h4 {
  font-size: 14px;
  font-weight: 600;
}
.section-head .count {
  font-weight: 400;
  color: var(--text-muted);
  font-size: 12px;
}
.section-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.add-panel {
  margin-bottom: 10px;
  padding: 10px;
  border: 1px solid var(--divider);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.add-panel-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
  font-weight: 500;
}
.members-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}
.members-toolbar input {
  flex: 1;
  min-width: 0;
}
.member-list {
  list-style: none;
}
.member-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-bottom: 1px solid var(--divider);
}
.avatar {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--info-soft);
  color: var(--info-text);
  font-weight: 600;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.member-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.member-name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.member-name .badge {
  margin-left: 6px;
}
.self-tag {
  color: var(--primary);
  font-weight: 400;
  font-size: 12px;
}
.member-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
}
.member-ops {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex-shrink: 0;
  justify-content: flex-end;
}
.toast {
  position: absolute;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  padding: 8px 16px;
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text);
  box-shadow: var(--shadow-1);
  font-size: 13px;
  max-width: 86%;
  text-align: center;
  z-index: 2;
}
</style>
