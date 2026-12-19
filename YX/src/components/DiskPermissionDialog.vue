<template>
  <div v-if="open" class="perm-mask" @click.self="close">
    <section class="perm-dialog" role="dialog" aria-modal="true" aria-label="授权管理">
      <header>
        <div class="header-title">
          <h3>授权管理</h3>
          <span class="target-name" :title="resolvedName || resolvedResourceId">
            {{ resolvedName || resolvedResourceId }}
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

      <div class="perm-target">
        <div class="target-line">
          <span
            class="type-badge"
            :class="resolvedResourceType === 'D' ? 'is-dir' : 'is-file'"
          >
            {{ resolvedResourceType === 'D' ? '文件夹' : '文件' }}
          </span>
          <span class="target-title" :title="resolvedName || resolvedResourceId">
            {{ resolvedName || resolvedResourceId }}
          </span>
        </div>
        <div class="hint">
          查看和管理当前资源的授权成员；继承权限来自上级目录，仅可查看。
        </div>
      </div>

      <div class="perm-toolbar">
        <div class="tabs" role="tablist" aria-label="授权范围">
          <button
            class="tab"
            :class="{ active: activeTab === 'current' }"
            role="tab"
            :aria-selected="activeTab === 'current'"
            :disabled="loading"
            @click="activeTab = 'current'"
          >
            当前授权
            <span class="count">{{ currentMemberCount }}</span>
          </button>
          <button
            class="tab"
            :class="{ active: activeTab === 'inherited' }"
            role="tab"
            :aria-selected="activeTab === 'inherited'"
            :disabled="loading"
            @click="activeTab = 'inherited'"
          >
            继承权限
            <span class="count">{{ inheritedPermissions.length }}</span>
          </button>
        </div>
        <button class="secondary small" :disabled="controlsLocked" @click="refresh">
          {{ refreshing ? '刷新中…' : '刷新' }}
        </button>
      </div>

      <div v-if="metaError" class="perm-warn" role="status">
        <span>{{ metaError }}</span>
        <button class="link-btn" :disabled="controlsLocked" @click="refresh">
          重试
        </button>
      </div>

      <div v-if="actionError" class="perm-error" role="alert">
        {{ actionError }}
      </div>
      <div v-if="notice" class="perm-notice" role="status">{{ notice }}</div>

      <!-- 撤销二次确认（应用内弹窗，不使用原生 confirm） -->
      <div
        v-if="pendingRevoke"
        class="action-confirm"
        role="alertdialog"
        aria-label="撤销授权确认"
      >
        <p class="confirm-text">{{ revokeConfirmText }}</p>
        <p v-if="revokeIsManager" class="confirm-warn">
          删除或变更管理者可能导致子文件夹无法授权，请确保文件夹内至少保留 1 位管理者。
        </p>
        <p v-else class="hint">撤销后该成员将失去此资源上的授权。</p>
        <div class="confirm-actions">
          <button class="secondary small" :disabled="busy" @click="cancelRevoke">
            取消
          </button>
          <button
            class="small danger-solid"
            :disabled="busy"
            @click="confirmRevoke"
          >
            {{ busy ? '撤销中…' : '确认撤销' }}
          </button>
        </div>
      </div>

      <div v-if="loading" class="state">加载中…</div>

      <div v-else-if="loadError" class="perm-error" role="alert">
        <span :title="loadError">
          {{
            loadForbidden
              ? '没有权限查看或管理该资源的授权，请联系资源管理者。'
              : loadError
          }}
        </span>
        <button class="secondary small" :disabled="controlsLocked" @click="refresh">
          重试
        </button>
      </div>

      <template v-else-if="resource">
        <!-- 当前授权 -->
        <div v-if="activeTab === 'current'" class="member-section">
          <div v-if="owners.length" class="owner-list">
            <div
              v-for="owner in owners"
              :key="'owner-' + permissionEntryKey(owner)"
              class="member-row"
            >
              <div class="member-main">
                <span class="kind-badge">{{ entryKindLabel(owner) }}</span>
                <span class="member-name" :title="entryName(owner)">
                  {{ entryName(owner) }}
                </span>
                <span class="role-tag is-owner">拥有者</span>
                <span v-if="owner.effective === false" class="role-tag is-invalid">
                  已失效
                </span>
              </div>
            </div>
          </div>

          <div v-if="currentPermissions.length" class="member-list">
            <div
              v-for="entry in currentPermissions"
              :key="permissionEntryKey(entry)"
              class="member-row"
            >
              <div class="member-main">
                <span class="kind-badge">{{ entryKindLabel(entry) }}</span>
                <span class="member-name" :title="entryName(entry)">
                  {{ entryName(entry) }}
                </span>
                <span class="role-tag" :title="roleText(entry)">
                  {{ roleText(entry) }}
                </span>
                <span v-if="entry.effective === false" class="role-tag is-invalid">
                  已失效
                </span>
                <span v-if="entry.immutable" class="role-tag is-locked">
                  不可撤销
                </span>
              </div>
              <div class="member-actions">
                <button
                  v-if="!entry.immutable"
                  class="secondary small danger-btn"
                  :disabled="!canRevoke(entry)"
                  @click="askRevoke(entry)"
                >
                  撤销
                </button>
              </div>
            </div>
          </div>

          <div
            v-if="!owners.length && !currentPermissions.length"
            class="state"
          >
            暂无授权成员
          </div>

          <!-- 添加授权 -->
          <div class="add-section">
            <div class="section-title">添加授权</div>

            <div class="field">
              <label class="field-label" for="disk-perm-search">授权对象</label>
              <div class="picker">
                <div v-if="selectedPrincipal" class="chips">
                  <span class="chip">
                    {{ principalKindLabel(selectedPrincipal.code) }} ·
                    {{ selectedPrincipal.name || selectedPrincipal.id }}
                    <button
                      class="chip-x"
                      :disabled="controlsLocked"
                      title="移除"
                      aria-label="移除"
                      @click="clearSelectedPrincipal"
                    >
                      ×
                    </button>
                  </span>
                </div>
                <div class="search-box">
                  <input
                    id="disk-perm-search"
                    v-model="searchKeyword"
                    :disabled="controlsLocked || !canAdd"
                    placeholder="输入姓名、团队或部门名称搜索"
                    autocomplete="off"
                    @input="onSearchInput"
                    @keydown.esc="clearSearch"
                  />
                  <span v-if="searching" class="search-state">搜索中…</span>
                </div>
                <p v-if="selectedHasInherited" class="hint warning-hint">
                  该成员已有继承权限，添加新授权将覆盖继承权限。
                </p>
                <p v-if="searchError" class="field-error">{{ searchError }}</p>
                <div v-if="searchResults.length" class="search-results">
                  <button
                    v-for="p in searchResults"
                    :key="p.code + ':' + p.id"
                    class="result-row"
                    :disabled="controlsLocked || isExistingPrincipal(p)"
                    @click="selectPrincipal(p)"
                  >
                    <span class="kind-badge">{{ principalKindLabel(p.code) }}</span>
                    <span class="result-name">{{ p.name || p.id }}</span>
                    <span v-if="isExistingPrincipal(p)" class="result-tag">
                      已授权
                    </span>
                    <span v-else-if="isInheritedPrincipal(p)" class="result-tag muted">
                      有继承权限
                    </span>
                  </button>
                </div>
                <p
                  v-else-if="searchKeyword.trim() && !searching && !searchError"
                  class="hint"
                >
                  未找到匹配的用户、团队或部门
                </p>
              </div>
            </div>

            <div class="field">
              <label class="field-label" for="disk-perm-role">权限</label>
              <select
                id="disk-perm-role"
                v-model="selectedRoleId"
                :disabled="controlsLocked || !canAdd"
                @change="onRoleChange"
              >
                <option v-for="role in roles" :key="role.id" :value="role.id">
                  {{ role.name || role.id }}
                </option>
                <option v-if="definitions.length" :value="CUSTOM_ROLE_ID">
                  自定义权限
                </option>
              </select>
              <p v-if="!roles.length && !definitions.length" class="hint">
                角色与权限定义加载失败，暂时无法添加授权。
              </p>
            </div>

            <div v-if="customSelected" class="field">
              <label class="field-label">自定义权限</label>
              <div v-if="definitions.length" class="perm-def-list">
                <label
                  v-for="def in definitions"
                  :key="def.code"
                  class="perm-def-row"
                >
                  <input
                    type="checkbox"
                    :checked="customPermissions.includes(def.code)"
                    :disabled="controlsLocked"
                    @change="onCustomCheckboxChange(def.code, $event)"
                  />
                  <span class="perm-def-name">{{ def.name || def.code }}</span>
                  <span class="perm-def-code">{{ def.code }}</span>
                </label>
              </div>
              <p v-else class="hint">暂无可用权限定义。</p>
              <p class="hint">勾选较高权限时会自动包含其依赖的基础权限。</p>
            </div>

            <div class="add-actions">
              <button class="small" :disabled="!canGrant" @click="submitGrant">
                {{ busy ? '处理中…' : '确认授权' }}
              </button>
            </div>
          </div>
        </div>

        <!-- 继承权限 -->
        <div v-else class="member-section">
          <div v-if="inheritedPermissions.length" class="member-list">
            <div
              v-for="entry in inheritedPermissions"
              :key="'inherit-' + permissionEntryKey(entry)"
              class="member-row"
            >
              <div class="member-main">
                <span class="kind-badge">{{ entryKindLabel(entry) }}</span>
                <span class="member-name" :title="entryName(entry)">
                  {{ entryName(entry) }}
                </span>
                <span class="role-tag" :title="roleText(entry)">
                  {{ roleText(entry) }}
                </span>
                <span v-if="entry.effective === false" class="role-tag is-invalid">
                  已失效
                </span>
              </div>
            </div>
          </div>
          <div v-else class="state">暂无继承权限</div>
          <p class="hint">
            继承权限来自上级目录，仅可查看；如需覆盖，请在「当前授权」中为对应成员添加新授权。
          </p>
        </div>
      </template>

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
import AppIcon from './AppIcon.vue'
import {
  searchSharePrincipals,
  type PanSharePrincipal,
} from '../services/disk-pan'
import {
  getPermissionDefinitions,
  getPermissionResource,
  getPermissionRoles,
  grantPermission,
  PanPermissionError,
  permissionEntryKey,
  permissionIdsMatch,
  permissionResourceKey,
  principalKindLabel,
  revokePermission,
  type PermissionDefinition,
  type PermissionEntry,
  type PermissionResource,
  type PermissionRole,
} from '../services/disk-permissions'

type DiskPermissionItem = { id: string; name: string; type: 'D' | 'F' }

const props = defineProps<{
  open: boolean
  /** 待授权资源；兼容直接传 resourceId/resourceType/name */
  item?: DiskPermissionItem | null
  resourceId?: string
  resourceType?: 'D' | 'F'
  name?: string
  /** 可选分享上下文（兼容参数，原版权限接口本身不带分享头） */
  shareId?: string
  shareType?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (
    e: 'changed',
    payload: {
      action: 'grant' | 'revoke'
      resourceId: string
      resourceType: 'D' | 'F'
    },
  ): void
}>()

const CUSTOM_ROLE_ID = '__custom__'

const loading = ref(false)
const refreshing = ref(false)
const busy = ref(false)
const loadError = ref('')
const loadForbidden = ref(false)
const metaError = ref('')
const actionError = ref('')
const notice = ref('')
const searchError = ref('')

const resource = ref<PermissionResource | null>(null)
const definitions = ref<PermissionDefinition[]>([])
const roles = ref<PermissionRole[]>([])
const activeTab = ref<'current' | 'inherited'>('current')

const searchKeyword = ref('')
const searching = ref(false)
const searchResults = ref<PanSharePrincipal[]>([])
const selectedPrincipal = ref<PanSharePrincipal | null>(null)
const selectedRoleId = ref('')
const customPermissions = ref<string[]>([])
const pendingRevoke = ref<PermissionEntry | null>(null)

let searchSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null
let loadSeq = 0

const resolvedResourceId = computed(() =>
  String(props.item?.id ?? props.resourceId ?? '').trim(),
)

const resolvedResourceType = computed<'D' | 'F'>(() => {
  const type = props.item?.type ?? props.resourceType
  return type === 'F' ? 'F' : 'D'
})

const resolvedName = computed(() =>
  String(props.item?.name ?? props.name ?? resolvedResourceId.value).trim(),
)

const shareContext = computed(() => ({
  shareId: String(props.shareId || '').trim() || undefined,
  shareType: String(props.shareType || '').trim() || undefined,
}))

const resourceKey = computed(() =>
  permissionResourceKey({
    resourceId: resolvedResourceId.value,
    resourceType: resolvedResourceType.value,
    shareId: shareContext.value.shareId,
    shareType: shareContext.value.shareType,
  }),
)

const owners = computed(() => resource.value?.owners || [])
const currentPermissions = computed(() => resource.value?.permissions || [])
const inheritedPermissions = computed(
  () => resource.value?.inheritedPermissions || [],
)
const currentMemberCount = computed(
  () => owners.value.length + currentPermissions.value.length,
)

const controlsLocked = computed(
  () =>
    loading.value ||
    refreshing.value ||
    busy.value ||
    !!pendingRevoke.value,
)

const canAdd = computed(
  () => roles.value.length > 0 || definitions.value.length > 0,
)

const customSelected = computed(() => selectedRoleId.value === CUSTOM_ROLE_ID)

const selectedRole = computed(
  () => roles.value.find((r) => r.id === selectedRoleId.value) || null,
)

const definitionsByCode = computed(() => {
  const map = new Map<string, PermissionDefinition>()
  for (const def of definitions.value) map.set(def.code, def)
  return map
})

function listHasPrincipal(
  list: PermissionEntry[],
  principal: PanSharePrincipal,
): boolean {
  const targetCode = String(principal.code || '').toLowerCase()
  return list.some((entry) => {
    const entryCode = String(entry.code || '').toLowerCase()
    if (entryCode && targetCode && entryCode !== targetCode) return false
    if (permissionIdsMatch(entry.id, principal.id)) return true
    return !!entry.originId && permissionIdsMatch(entry.originId, principal.id)
  })
}

function isExistingPrincipal(p: PanSharePrincipal): boolean {
  return (
    listHasPrincipal(owners.value, p) ||
    listHasPrincipal(currentPermissions.value, p)
  )
}

function isInheritedPrincipal(p: PanSharePrincipal): boolean {
  return listHasPrincipal(inheritedPermissions.value, p)
}

const selectedHasInherited = computed(() => {
  const p = selectedPrincipal.value
  if (!p) return false
  return isInheritedPrincipal(p)
})

const canGrant = computed(() => {
  if (controlsLocked.value) return false
  const p = selectedPrincipal.value
  if (!p || !p.id) return false
  if (!selectedRoleId.value) return false
  if (customSelected.value) return customPermissions.value.length > 0
  return !!selectedRole.value
})

const revokeConfirmText = computed(() => {
  const entry = pendingRevoke.value
  if (!entry) return ''
  return `确定撤销对「${entryName(entry)}」的授权？`
})

const revokeIsManager = computed(() => {
  const entry = pendingRevoke.value
  if (!entry) return false
  const role = entry.roleName || entry.role?.name || ''
  return role === '管理者' || role === '管理员'
})

function entryName(entry: PermissionEntry): string {
  return entry.name || entry.originId || entry.id || '未命名'
}

function entryKindLabel(entry: PermissionEntry): string {
  return principalKindLabel(entry.code)
}

function roleText(entry: PermissionEntry): string {
  const customs = entry.customPermissions || []
  if (customs.length) {
    const names = customs.map((code) => {
      const def = definitionsByCode.value.get(code)
      return def?.name || code
    })
    return `自定义（${names.join('、')}）`
  }
  return entry.roleName || entry.role?.name || '未设置角色'
}

function canRevoke(entry: PermissionEntry): boolean {
  if (controlsLocked.value) return false
  if (entry.immutable === true) return false
  return !!entry.id
}

function errorMessage(e: unknown): string {
  if (e instanceof PanPermissionError) return e.message
  const msg = (e as { message?: unknown } | null)?.message
  return msg ? String(msg) : String(e ?? '未知错误')
}

function isForbiddenError(e: unknown): boolean {
  return e instanceof PanPermissionError && e.forbidden
}

function clearSearchTimer(): void {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
}

function pickDefaultRole(): void {
  const preferred =
    roles.value.find((r) => r.name === '编辑者') ||
    roles.value.find((r) => r.name === '预览/下载者') ||
    roles.value[0]
  if (preferred?.id) {
    selectedRoleId.value = preferred.id
    customPermissions.value = []
    return
  }
  selectedRoleId.value = definitions.value.length ? CUSTOM_ROLE_ID : ''
  if (!definitions.value.length) customPermissions.value = []
}

function resetAll(): void {
  loadSeq++
  searchSeq++
  clearSearchTimer()
  loading.value = false
  refreshing.value = false
  busy.value = false
  loadError.value = ''
  loadForbidden.value = false
  metaError.value = ''
  actionError.value = ''
  notice.value = ''
  searchError.value = ''
  resource.value = null
  definitions.value = []
  roles.value = []
  activeTab.value = 'current'
  searchKeyword.value = ''
  searching.value = false
  searchResults.value = []
  selectedPrincipal.value = null
  selectedRoleId.value = ''
  customPermissions.value = []
  pendingRevoke.value = null
}

async function loadAll(showLoading = true): Promise<void> {
  const resourceId = resolvedResourceId.value
  if (!resourceId) {
    loadError.value = '缺少资源标识'
    loadForbidden.value = false
    resource.value = null
    return
  }
  const seq = ++loadSeq
  if (showLoading) loading.value = true
  else refreshing.value = true
  loadError.value = ''
  loadForbidden.value = false
  metaError.value = ''
  actionError.value = ''

  try {
    const share = shareContext.value
    const [resResult, defResult, roleResult] = await Promise.allSettled([
      getPermissionResource(resourceId, resolvedResourceType.value, {
        ...(share.shareId ? { shareId: share.shareId } : {}),
        ...(share.shareType ? { shareType: share.shareType } : {}),
      }),
      getPermissionDefinitions(),
      getPermissionRoles(),
    ])
    if (seq !== loadSeq) return

    if (resResult.status === 'fulfilled') {
      resource.value = resResult.value
    } else {
      resource.value = null
      loadForbidden.value = isForbiddenError(resResult.reason)
      loadError.value = '加载授权信息失败：' + errorMessage(resResult.reason)
    }

    const metaErrors: string[] = []
    if (defResult.status === 'fulfilled') {
      definitions.value = defResult.value
    } else {
      definitions.value = []
      metaErrors.push('权限定义加载失败：' + errorMessage(defResult.reason))
    }
    if (roleResult.status === 'fulfilled') {
      roles.value = roleResult.value
    } else {
      roles.value = []
      metaErrors.push('角色列表加载失败：' + errorMessage(roleResult.reason))
    }
    metaError.value = metaErrors.join('；')

    if (customSelected.value) {
      if (!definitions.value.length) {
        if (roles.value.length) pickDefaultRole()
        else selectedRoleId.value = ''
      }
    } else if (
      !selectedRoleId.value ||
      !roles.value.some((r) => r.id === selectedRoleId.value)
    ) {
      pickDefaultRole()
    }
  } finally {
    if (seq === loadSeq) {
      loading.value = false
      refreshing.value = false
    }
  }
}

async function loadResourceOnly(): Promise<void> {
  const resourceId = resolvedResourceId.value
  if (!resourceId) return
  const seq = ++loadSeq
  refreshing.value = true
  try {
    const share = shareContext.value
    const next = await getPermissionResource(
      resourceId,
      resolvedResourceType.value,
      {
        ...(share.shareId ? { shareId: share.shareId } : {}),
        ...(share.shareType ? { shareType: share.shareType } : {}),
      },
    )
    if (seq !== loadSeq) return
    resource.value = next
    loadError.value = ''
    loadForbidden.value = false
  } catch (e: any) {
    if (seq !== loadSeq) return
    actionError.value = '刷新授权列表失败：' + errorMessage(e)
  } finally {
    if (seq === loadSeq) refreshing.value = false
  }
}

function refresh(): void {
  if (controlsLocked.value) return
  actionError.value = ''
  notice.value = ''
  void loadAll(!resource.value)
}

function close(): void {
  if (busy.value) return
  emit('update:open', false)
}

function onSearchInput(): void {
  clearSearchTimer()
  searchError.value = ''
  const kw = searchKeyword.value.trim()
  if (!kw) {
    searchSeq++
    searchResults.value = []
    searching.value = false
    return
  }
  searchTimer = setTimeout(() => {
    searchTimer = null
    void runSearch(kw)
  }, 250)
}

async function runSearch(kw: string): Promise<void> {
  const seq = ++searchSeq
  searching.value = true
  searchError.value = ''
  try {
    const list = await searchSharePrincipals(kw)
    if (seq !== searchSeq) return
    searchResults.value = list
  } catch (e: any) {
    if (seq !== searchSeq) return
    searchResults.value = []
    searchError.value = '搜索失败：' + errorMessage(e)
  } finally {
    if (seq === searchSeq) searching.value = false
  }
}

function clearSearch(): void {
  clearSearchTimer()
  searchSeq++
  searchKeyword.value = ''
  searchResults.value = []
  searchError.value = ''
  searching.value = false
}

function selectPrincipal(p: PanSharePrincipal): void {
  if (controlsLocked.value || isExistingPrincipal(p)) return
  clearSearchTimer()
  searchSeq++
  selectedPrincipal.value = { id: p.id, code: p.code, name: p.name }
  searchKeyword.value = ''
  searchResults.value = []
  searchError.value = ''
  searching.value = false
  actionError.value = ''
  notice.value = ''
}

function clearSelectedPrincipal(): void {
  if (controlsLocked.value) return
  selectedPrincipal.value = null
}

function onRoleChange(): void {
  actionError.value = ''
  if (!customSelected.value) customPermissions.value = []
}

function toggleCustomPermission(code: string, checked: boolean): void {
  const set = new Set(customPermissions.value)
  if (checked) {
    const addWithBases = (value: string): void => {
      if (!value || set.has(value)) return
      set.add(value)
      const def = definitionsByCode.value.get(value)
      for (const base of def?.baseOnDefinitions || []) addWithBases(base)
    }
    addWithBases(code)
  } else {
    set.delete(code)
    // 取消基础权限时，连带移除依赖它的高级权限
    let changed = true
    while (changed) {
      changed = false
      for (const def of definitions.value) {
        if (!set.has(def.code)) continue
        if ((def.baseOnDefinitions || []).some((base) => !set.has(base))) {
          set.delete(def.code)
          changed = true
        }
      }
    }
  }
  customPermissions.value = [...set]
}

function onCustomCheckboxChange(code: string, event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  toggleCustomPermission(code, checked)
}

async function submitGrant(): Promise<void> {
  if (busy.value || loading.value || refreshing.value) return
  actionError.value = ''
  notice.value = ''
  const resourceId = resolvedResourceId.value
  if (!resourceId) {
    actionError.value = '缺少资源标识'
    return
  }
  const principal = selectedPrincipal.value
  if (!principal || !principal.id) {
    actionError.value = '请先搜索并选择授权对象'
    return
  }
  if (!selectedRoleId.value) {
    actionError.value = '请选择角色或自定义权限'
    return
  }
  let roleId: string | null
  let customs: string[]
  if (customSelected.value) {
    if (!customPermissions.value.length) {
      actionError.value = '请至少选择一项自定义权限'
      return
    }
    roleId = null
    customs = [...customPermissions.value]
  } else {
    if (!selectedRole.value) {
      actionError.value = '请选择角色'
      return
    }
    roleId = selectedRole.value.id
    customs = []
  }

  busy.value = true
  try {
    const share = shareContext.value
    await grantPermission({
      resourceId,
      resourceType: resolvedResourceType.value,
      principalPermissions: [
        {
          id: principal.id,
          code: principal.code,
          roleId,
          customPermissions: customs,
        },
      ],
      revoked: [],
      ...(share.shareId ? { shareId: share.shareId } : {}),
      ...(share.shareType ? { shareType: share.shareType } : {}),
    })
    notice.value = `已为「${principal.name || principal.id}」添加授权`
    emit('changed', {
      action: 'grant',
      resourceId,
      resourceType: resolvedResourceType.value,
    })
    selectedPrincipal.value = null
    searchKeyword.value = ''
    searchResults.value = []
    searchError.value = ''
    customPermissions.value = []
    pickDefaultRole()
    await loadResourceOnly()
  } catch (e: any) {
    actionError.value = '授权失败：' + errorMessage(e)
  } finally {
    busy.value = false
  }
}

function askRevoke(entry: PermissionEntry): void {
  if (!canRevoke(entry)) return
  actionError.value = ''
  notice.value = ''
  pendingRevoke.value = entry
}

function cancelRevoke(): void {
  if (busy.value) return
  pendingRevoke.value = null
  actionError.value = ''
}

async function confirmRevoke(): Promise<void> {
  const entry = pendingRevoke.value
  if (!entry || busy.value) return
  const resourceId = resolvedResourceId.value
  if (!resourceId) {
    actionError.value = '缺少资源标识'
    return
  }
  actionError.value = ''
  notice.value = ''
  busy.value = true
  try {
    const share = shareContext.value
    await revokePermission({
      resourceId,
      resourceType: resolvedResourceType.value,
      revoked: [{ id: entry.id, code: entry.code }],
      ...(share.shareId ? { shareId: share.shareId } : {}),
      ...(share.shareType ? { shareType: share.shareType } : {}),
    })
    pendingRevoke.value = null
    notice.value = `已撤销「${entryName(entry)}」的授权`
    emit('changed', {
      action: 'revoke',
      resourceId,
      resourceType: resolvedResourceType.value,
    })
    await loadResourceOnly()
  } catch (e: any) {
    actionError.value = '撤销授权失败：' + errorMessage(e)
  } finally {
    busy.value = false
  }
}

watch(
  () => [props.open, resourceKey.value] as const,
  ([open]) => {
    resetAll()
    if (!open) return
    void loadAll(true)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  loadSeq++
  searchSeq++
  clearSearchTimer()
})
</script>

<style scoped>
.perm-mask {
  position: fixed; inset: 0; z-index: 60;
  background: var(--overlay);
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.perm-dialog {
  width: min(760px, 100%); max-height: min(88vh, 820px); overflow-y: auto;
  padding: 22px 24px; background: var(--surface); border-radius: 12px;
  box-shadow: var(--shadow-2);
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px;
}
.perm-dialog header {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.header-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.perm-dialog h3 { font-size: 16px; font-weight: 600; }
.target-name {
  color: var(--text-muted); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.perm-target {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 12px;
  background: var(--bg-subtle);
  border: 1px solid var(--divider);
  border-radius: 8px;
}
.target-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.target-title {
  font-weight: 500; line-height: 1.5;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.type-badge {
  flex: none;
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--chip-bg); color: var(--chip-text);
}
.type-badge.is-dir {
  background: var(--primary-soft); color: var(--primary-soft-text);
}

.perm-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 10px;
}
.tabs { display: flex; flex-wrap: wrap; gap: 8px; }
.tab {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 12px; font-size: 12px;
  background: var(--surface-2); color: var(--text);
  border: 1px solid var(--border); border-radius: 8px;
}
.tab:hover { background: var(--hover); }
.tab.active {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary-soft-text);
  font-weight: 500;
}
.count {
  display: inline-block; min-width: 18px; padding: 0 5px;
  border-radius: 999px; font-size: 11px; line-height: 1.5;
  background: var(--surface); color: var(--text-muted); text-align: center;
}

.hint { color: var(--text-muted); font-size: 12px; line-height: 1.6; }
.warning-hint { color: var(--warning-text); }
.state { padding: 12px 0; color: var(--text-muted); font-size: 13px; }
.field-error {
  color: var(--danger); font-size: 12px; line-height: 1.5;
}

.member-section { display: flex; flex-direction: column; gap: 10px; }
.owner-list, .member-list {
  border: 1px solid var(--divider); border-radius: 8px;
  overflow: hidden;
}
.owner-list + .member-list { margin-top: 0; }
.member-row {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; padding: 9px 12px;
}
.member-row + .member-row { border-top: 1px solid var(--divider); }
.member-main {
  display: flex; align-items: center; flex-wrap: wrap;
  gap: 6px; min-width: 0; flex: 1;
}
.member-name {
  font-weight: 500;
  max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.member-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.kind-badge {
  flex: none; padding: 1px 6px; border-radius: 4px; font-size: 11px;
  background: var(--chip-bg); color: var(--chip-text);
}
.role-tag {
  max-width: 320px; padding: 1px 6px; border-radius: 4px;
  font-size: 11px; line-height: 1.6;
  background: var(--primary-soft); color: var(--primary-soft-text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.role-tag.is-owner {
  background: var(--warning-soft); color: var(--warning-text);
}
.role-tag.is-invalid {
  background: var(--danger-soft); color: var(--danger);
}
.role-tag.is-locked {
  background: var(--chip-bg); color: var(--chip-text);
}

.add-section {
  display: flex; flex-direction: column; gap: 12px;
  margin-top: 4px; padding-top: 12px;
  border-top: 1px solid var(--divider);
}
.section-title { font-size: 13px; font-weight: 600; }
.field { display: flex; flex-direction: column; gap: 8px; }
.field-label { font-size: 13px; font-weight: 600; }
.picker { display: flex; flex-direction: column; gap: 8px; }

.perm-dialog input:not([type='checkbox']):not([type='radio']),
.perm-dialog select {
  font-size: 13px;
}
.perm-dialog select {
  width: 100%; padding: 8px 12px;
  font-family: inherit; color: var(--text); background: var(--surface);
  border: 1px solid var(--border); border-radius: 6px;
  outline: none; transition: border-color 0.15s;
}
.perm-dialog select:focus { border-color: var(--primary); }
.perm-dialog select:disabled { opacity: 0.6; cursor: not-allowed; }
.perm-dialog input[type='checkbox'] {
  flex: none; width: 15px; height: 15px;
  padding: 0; margin: 0;
}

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
.search-box { display: flex; align-items: center; gap: 8px; }
.search-box input { flex: 1; min-width: 0; }
.search-state { color: var(--text-muted); font-size: 12px; white-space: nowrap; }
.search-results {
  max-height: 200px; overflow-y: auto;
  border: 1px solid var(--divider); border-radius: 8px;
}
.result-row {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 8px 10px;
  background: none; color: var(--text); text-align: left; font-size: 13px;
  border-radius: 0;
}
.result-row:hover { background: var(--hover); }
.result-row + .result-row { border-top: 1px solid var(--divider); }
.result-name {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.result-tag {
  flex: none; margin-left: auto;
  padding: 1px 6px; border-radius: 4px; font-size: 11px;
  background: var(--primary-soft); color: var(--primary-soft-text);
}
.result-tag.muted { background: var(--chip-bg); color: var(--chip-text); }

.perm-def-list {
  display: flex; flex-direction: column;
  border: 1px solid var(--divider); border-radius: 8px;
  overflow: hidden;
}
.perm-def-row {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px; cursor: pointer;
}
.perm-def-row + .perm-def-row { border-top: 1px solid var(--divider); }
.perm-def-name { flex: 1; min-width: 0; }
.perm-def-code { color: var(--text-muted); font-size: 11px; }
.add-actions { display: flex; justify-content: flex-end; }

.perm-error, .perm-warn, .perm-notice {
  padding: 8px 10px; border-radius: 6px;
  font-size: 12px; line-height: 1.6; word-break: break-word;
}
.perm-error {
  background: var(--danger-soft); color: var(--danger);
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.perm-warn {
  background: var(--warning-soft); color: var(--warning-text);
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.perm-notice {
  background: var(--success-soft); color: var(--success);
}
.link-btn {
  flex: none; padding: 0; background: transparent;
  color: var(--link); font-size: 12px; text-decoration: underline;
}
.link-btn:hover { background: transparent; }

.action-confirm {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-subtle);
  line-height: 1.6;
}
.confirm-text { font-weight: 500; word-break: break-all; }
.confirm-warn { color: var(--danger); font-size: 12px; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

.perm-dialog footer {
  display: flex; justify-content: flex-end; gap: 8px;
  padding-top: 14px; border-top: 1px solid var(--divider);
}
.perm-dialog .small { padding: 6px 14px; font-size: 12px; }
.danger-btn { color: var(--danger); }
.danger-solid { background: var(--danger); color: #fff; }
.danger-solid:hover { background: var(--danger); opacity: 0.9; }

@media (max-width: 560px) {
  .perm-mask { padding: 12px; }
  .perm-dialog { padding: 18px 16px; }
  .member-name { max-width: 150px; }
  .role-tag { max-width: 180px; }
}
</style>
