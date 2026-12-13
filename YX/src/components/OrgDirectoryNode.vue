<template>
  <li class="org-node">
    <div
      class="node-row"
      :class="{ active: org.selectedDeptId === node.id }"
      :style="{ paddingLeft: 8 + depth * 14 + 'px' }"
      @click="onRowClick"
    >
      <span
        class="caret"
        :class="{ folded: !expanded }"
        @click.stop="org.toggle(node.id)"
      >
        {{ showCaret ? (expanded ? '▾' : '▸') : '' }}
      </span>
      <span class="node-name" :title="node.name">{{ node.name }}</span>
      <span v-if="childCount" class="badge" :title="`子部门 ${childCount} 个`">{{ childCount }}</span>
    </div>

    <ul v-if="expanded" class="children">
      <li v-if="loading" class="tip" :style="{ paddingLeft: 44 + depth * 14 + 'px' }">
        加载子部门…
      </li>
      <li
        v-else-if="error"
        class="tip error"
        :style="{ paddingLeft: 44 + depth * 14 + 'px' }"
        @click="org.loadChildren(node.id, true)"
      >
        {{ error }}（点击重试）
      </li>
      <li
        v-else-if="loaded && !children.length"
        class="tip"
        :style="{ paddingLeft: 44 + depth * 14 + 'px' }"
      >
        没有子部门
      </li>
      <OrgDirectoryNode
        v-for="child in children"
        :key="child.id"
        :node="child"
        :depth="depth + 1"
      />
    </ul>
  </li>
</template>

<script setup lang="ts">
/**
 * 云越通讯录组织树的一个部门节点（递归）。
 *
 * 层级以 `suborgs` 懒加载结果为准：展开才拉子部门，不把上万条一次拍平。
 * 点行 = 选中该部门（右栏拉成员）；点三角 = 展开 / 收起。
 */
import { computed, onMounted } from 'vue'
import { useOrgDirectoryStore, type OrgUnit } from '../stores/orgDirectory'

const props = defineProps<{ node: OrgUnit; depth: number }>()

const org = useOrgDirectoryStore()

const children = computed(() => org.children(props.node.id))
const childCount = computed(() => children.value.length)
const expanded = computed(() => org.isExpanded(props.node.id))
const loaded = computed(() => org.isChildrenLoaded(props.node.id))
const loading = computed(() => !loaded.value && org.isLoadingChildren(props.node.id))
const error = computed(() => org.childrenLoadError(props.node.id))
/** 已加载：有子部门才给箭头；未加载：按提示字段决定。 */
const showCaret = computed(
  () => children.value.length > 0 || (!loaded.value && org.hasChildrenHint(props.node)),
)

function onRowClick() {
  org.selectDept(props.node.id)
  if (!expanded.value) org.expand(props.node.id)
}

// 上次会话记住的展开状态在本地，子部门缓存只在内存：节点一出现就补拉。
onMounted(() => {
  if (expanded.value && !loaded.value) void org.loadChildren(props.node.id)
})
</script>

<style scoped>
.org-node { list-style: none; }
.node-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
}
.node-row:hover { background: var(--bg-subtle); }
.node-row.active { background: var(--bg-subtle); color: var(--primary); }
.caret {
  width: 12px;
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: 10px;
  cursor: pointer;
}
.node-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.children { list-style: none; margin: 0; padding: 0; }
.badge {
  margin-left: auto;
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-muted);
  background: var(--chip-bg);
  border-radius: 4px;
  padding: 0 5px;
}
.tip { padding: 4px 8px; font-size: 12px; color: var(--text-muted); }
.tip.error { color: var(--danger, #c0392b); cursor: pointer; }
</style>
