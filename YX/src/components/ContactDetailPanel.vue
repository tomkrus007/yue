<template>
  <div class="detail-panel" :class="{ modal }">
    <div v-if="loading" class="state">加载中…</div>
    <div v-else-if="error" class="state error">{{ error }}</div>

    <div v-else class="detail-card">
      <div class="hero">
        <button
          v-if="avatarSrc"
          class="big-avatar photo"
          type="button"
          title="查看头像"
          @click="openAvatarPreview"
        >
          <img :src="avatarSrc" :alt="displayName" />
        </button>
        <div v-else class="big-avatar" :class="kind">{{ (displayName || '?').slice(0, 1) }}</div>
        <div class="hero-info">
          <h2>{{ displayName }}</h2>
          <div class="sub">
            <span v-if="detail.loginId || detail.userName" class="mono">{{ detail.loginId || detail.userName }}</span>
          </div>
        </div>
        <div class="hero-actions">
          <button class="primary" @click="emit('chat', displayName)">发消息</button>
          <button
            v-if="compose && kind === 'user' && detail.email"
            class="secondary"
            @click="emit('compose', String(detail.email))"
          >
            写邮件
          </button>
          <button v-if="kind === 'group'" class="secondary" @click="groupSettingsOpen = true">群设置</button>
          <button v-if="modal" class="secondary" title="关闭" aria-label="关闭" @click="emit('close')"><AppIcon name="close" /></button>
        </div>
      </div>

      <dl class="fields">
        <template v-if="kind === 'user'">
          <div class="field"><dt>姓名</dt><dd>{{ displayName }}</dd></div>
          <div class="field"><dt>账号</dt><dd>{{ detail.loginId || detail.userName || '-' }}</dd></div>
          <div class="field"><dt>手机</dt><dd>{{ detail.mobile || detail.mobile2 || detail.mobile3 || detail.telephone || detail.homeTelephone || '-' }}</dd></div>
          <div class="field"><dt>部门</dt><dd>{{ detail.orgName || detail.deptName || detail.departmentName || '-' }}</dd></div>
          <div class="field"><dt>公司/组织</dt><dd>{{ detail.eName || detail.companyName || '-' }}</dd></div>
          <div class="field"><dt>岗位</dt><dd>{{ detail.postDescription || detail.positionalTitle || '-' }}</dd></div>
          <div class="field"><dt>邮箱</dt><dd class="mono">{{ detail.email || '-' }}</dd></div>
        </template>

        <template v-else-if="kind === 'group'">
          <div class="field"><dt>群名称</dt><dd>{{ displayName }}</dd></div>
          <div class="field"><dt>群类型</dt><dd>{{ groupTypeLabel }}</dd></div>
          <div class="field"><dt>成员数</dt><dd>{{ detail.memberCount ?? detail.userCount ?? '-' }}</dd></div>
          <div class="field"><dt>群主</dt><dd>{{ detail.ownerName || detail.creatorName || '-' }}</dd></div>
          <div class="field"><dt>群简介</dt><dd>{{ detail.description || detail.remark || '-' }}</dd></div>
          <div class="field"><dt>群 ID</dt><dd class="mono">{{ detail.groupId || id }}</dd></div>
        </template>
        <template v-else-if="kind === 'serviceno'">
          <div class="field"><dt>服务号名称</dt><dd>{{ displayName }}</dd></div>
          <div class="field"><dt>简介</dt><dd>{{ detail.description || detail.brief || detail.introduction || '-' }}</dd></div>
          <div class="field"><dt>所属企业</dt><dd>{{ detail.eName || detail.eCode || '-' }}</dd></div>
          <div class="field"><dt>关注状态</dt><dd>{{ Number(detail.isFollow) === 1 ? '已关注' : Number(detail.isFollow) === 0 ? '未关注' : '-' }}</dd></div>
          <div class="field"><dt>允许回复</dt><dd>{{ Number(detail.isAllowReply) === 0 ? '不允许' : Number(detail.isAllowReply) === 1 ? '允许' : '-' }}</dd></div>
          <div class="field"><dt>服务号 ID</dt><dd class="mono">{{ detail.accountId || id }}</dd></div>
        </template>
      </dl>

      <pre v-if="showRaw" class="raw">{{ JSON.stringify(detail, null, 2) }}</pre>
      <button class="link" @click="showRaw = !showRaw">{{ showRaw ? '收起原始数据' : '查看原始数据' }}</button>
    </div>

    <GroupSettingsModal
      v-if="groupSettingsOpen && kind === 'group'"
      :open="groupSettingsOpen"
      :group-id="id"
      :group-name="displayName"
      @close="onSettingsClose"
      @left="onGroupLeft"
      @updated="reloadDetail"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { contactService } from '../services/contact-client'
import { getServiceNoDetail } from '../services/im/service-no'
import { getAvatarUrl } from '../services/im/media'
import { useImStore } from '../stores/im'
import GroupSettingsModal from './GroupSettingsModal.vue'
import AppIcon from './AppIcon.vue'
import { openImagePreviewWindow, toDataUrl } from '../services/previewWindow'

const props = withDefaults(
  defineProps<{
    kind: string
    id: string
    name?: string
    /** 弹窗形态（聊天页里点标题/更多菜单打开）：卡片贴边、右上角给关闭按钮 */
    modal?: boolean
    /** 用户详情里额外给「写邮件」按钮（云越通讯录组织树里用） */
    compose?: boolean
  }>(),
  { name: '', modal: false, compose: false },
)
const emit = defineEmits<{
  chat: [name: string]
  compose: [email: string]
  'group-left': []
  close: []
}>()

/**
 * 群设置里退群/解散：与聊天页一致，把会话从侧栏摘掉（否则联系人页离开后它还在）。
 */
function onGroupLeft() {
  useImStore().markLeftGroup(props.id)
  emit('group-left')
}

const detail = ref<any>({})
const loading = ref(true)
const error = ref('')
const showRaw = ref(false)
const groupSettingsOpen = ref(false)
const avatarSrc = ref('')
/** 详情接口解析出的名称（props.name 为空时兜底） */
const resolvedName = ref('')

/** 展示名：传入名 > 接口名 > ID */
const displayName = computed(() => props.name || resolvedName.value || props.id)

/**
 * 放大看头像：主窗口里拿到的是 blob URL，另一个窗口用不了，
 * 所以先转成 data URL 再交给预览窗口。头像很小，转 data URL 没有负担。
 */
async function openAvatarPreview() {
  if (!avatarSrc.value) return
  const name = displayName.value + '的头像'
  const dataUrl = await toDataUrl(avatarSrc.value).catch(() => '')
  if (!dataUrl) return
  void openImagePreviewWindow(displayName.value + ' · 头像预览', {
    index: 0,
    images: [{ fileName: name, downloadUrl: avatarSrc.value, dataUrl, extension: '', size: 0 }],
  }).catch(() => {})
}

const groupTypeLabel = computed(() => {
  switch (Number(detail.value.type)) {
    case 1: return '普通群'
    case 2: return '讨论组'
    case 3: return '项目群'
    case 4: return '工作群'
    default: return '-'
  }
})

onMounted(async () => {
  // 头像与详情互不影响：群/服务号也有自己的头像（type=2 / 5）。
  void loadAvatar()
  await loadDetail()
})

/** 群设置里改了名字/人数后回来刷新详情与展示名。 */
async function reloadDetail() {
  if (props.kind !== 'group' || !groupSettingsOpen.value) return
  await loadDetail()
}

/** 关闭群设置：面板里的改名/成员变动结束后同步一次右侧详情。 */
function onSettingsClose() {
  const wasOpen = groupSettingsOpen.value
  groupSettingsOpen.value = false
  if (wasOpen) void loadDetail()
}

async function loadDetail() {
  try {
    if (props.kind === 'group') {
      detail.value = (await contactService.getGroupDetail(props.id)) || {}
      resolvedName.value =
        detail.value.groupName || detail.value.name || resolvedName.value || props.id
    } else if (props.kind === 'serviceno') {
      detail.value = await getServiceNoDetail(props.id)
      if (!resolvedName.value) resolvedName.value = detail.value.name || props.id
    } else {
      const u = await contactService.getUserDetail(props.id)
      detail.value = u || {}
      if (!resolvedName.value) {
        resolvedName.value = (u as any)?.name || (u as any)?.userName || (u as any)?.loginId || props.id
      }
    }
  } catch (e: any) {
    error.value = e.message || '加载详情失败'
  } finally {
    loading.value = false
  }
}

/** 头像类型（FromType）：用户 1、群 2、服务号 5。 */
const avatarType = computed(() => (props.kind === 'group' ? 2 : props.kind === 'serviceno' ? 5 : 1))

/** 头像单独异步加载：失败或无头像时保留首字兜底，不影响详情展示。 */
async function loadAvatar() {
  try {
    avatarSrc.value = await getAvatarUrl(props.id, avatarType.value)
  } catch {
    avatarSrc.value = ''
  }
}
</script>

<style scoped>
.detail-panel { height: 100%; overflow-y: auto; }
.state { text-align: center; color: var(--text-muted); padding: 40px; }
.state.error { color: var(--danger); }

.detail-card {
  max-width: 760px; margin: 8px auto 40px;
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 12px; padding: 24px;
}
/* 弹窗形态：不再套第二层卡片，也去掉页面级的上下留白 */
.detail-panel.modal { height: auto; overflow: visible; }
.detail-panel.modal .detail-card {
  max-width: none; margin: 0; border: none; border-radius: 0; padding: 18px 20px 8px;
}
.detail-panel.modal .big-avatar { width: 60px; height: 60px; font-size: 24px; }
.detail-panel.modal .hero-info h2 { font-size: 17px; }
.detail-panel.modal .hero { margin-bottom: 16px; }
.detail-panel.modal .fields { grid-template-columns: 1fr; }
.detail-panel.modal .field { padding: 8px 2px; }
.hero { display: flex; align-items: center; gap: 18px; margin-bottom: 24px; }
.hero-actions { display: flex; gap: 8px; flex-shrink: 0; }
.big-avatar {
  width: 72px; height: 72px; border-radius: 50%;
  background: var(--primary); color: #fff;
  display: flex; align-items: center; justify-content: center;
  font-size: 30px; font-weight: 700;
}
.big-avatar.group { background: #4a90d9; }
.big-avatar.photo { padding: 0; overflow: hidden; cursor: zoom-in; background: transparent; }
.big-avatar.photo:hover { background: transparent; }
.big-avatar.photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
.hero-info { flex: 1; }
.hero-info h2 { font-size: 20px; margin-bottom: 6px; }
.sub { display: flex; align-items: center; gap: 10px; color: var(--text-muted); font-size: 13px; }
.mono { font-family: Menlo, monospace; }
.primary { padding: 8px 20px; }

.fields { display: grid; grid-template-columns: 1fr 1fr; gap: 0; }
.field {
  padding: 12px 4px; border-bottom: 1px solid var(--divider);
  display: flex; gap: 12px;
}
.field dt { width: 90px; color: var(--text-muted); font-size: 13px; flex-shrink: 0; }
.field dd { font-size: 14px; word-break: break-all; }

.raw {
  background: #2b2c2d; color: #9ad9a0; padding: 12px;
  border-radius: 8px; font-size: 11px; overflow-x: auto; margin-top: 16px;
}
.link {
  background: transparent; color: var(--primary); padding: 8px 0;
  font-size: 12px; margin-top: 10px;
}
</style>
