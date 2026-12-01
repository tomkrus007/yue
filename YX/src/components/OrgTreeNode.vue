<template>
  <li class="oab-node">
    <div
      class="node-row"
      :class="{ active: oab.selectedDept?.dn === node.dn }"
      :style="{ paddingLeft: 8 + depth * 14 + 'px' }"
      @click="onRowClick"
    >
      <span class="caret" :class="{ folded: !expanded }">
        {{ hasChildren || knownMembers ? (expanded ? '▾' : '▸') : '' }}
      </span>
      <span class="node-name" :title="node.dn">{{ node.name }}</span>
      <span v-if="node.childCount" class="badge" title="直属子部门数">{{ node.childCount }}</span>
    </div>

    <ul v-if="expanded" class="children">
      <li
        v-for="member in page?.members ?? []"
        :key="'m:' + member.id"
        class="member-row"
        :class="{ active: oab.selectedMember?.email === member.email }"
        :style="{ paddingLeft: 44 + depth * 14 + 'px' }"
        @click="oab.selectMember(member)"
      >
        <span class="member-name">{{ member.name }}</span>
        <span class="member-mail" :title="member.email">{{ member.email }}</span>
        <span v-if="member.kind === 'X'" class="badge" title="外部联系人">外</span>
      </li>
      <li v-if="oab.isLoadingMembers(node.dn)" class="tip" :style="{ paddingLeft: 44 + depth * 14 + 'px' }">
        加载成员…
      </li>
      <li
        v-else-if="oab.membersError(node.dn)"
        class="tip error"
        :style="{ paddingLeft: 44 + depth * 14 + 'px' }"
        @click="oab.loadMembers(node.dn, true)"
      >
        {{ oab.membersError(node.dn) }}（点击重试）
      </li>
      <li
        v-else-if="page && page.members.length === 0 && !hasChildren"
        class="tip"
        :style="{ paddingLeft: 44 + depth * 14 + 'px' }"
      >
        该部门没有直属成员
      </li>
      <li
        v-else-if="page && page.total > page.members.length"
        class="tip"
        :style="{ paddingLeft: 44 + depth * 14 + 'px' }"
      >
        仅显示前 {{ page.members.length }} 人（共 {{ page.total }} 人），用搜索查其他人
      </li>
      <OrgTreeNode
        v-for="child in oab.children(node.dn)"
        :key="child.dn"
        :node="child"
        :depth="depth + 1"
      />
    </ul>
  </li>
</template>

<script setup lang="ts">
/**
 * 组织树的一个部门节点（递归）。
 *
 * 为什么递归而不是一次性拍平：部门数量上千，但用户一次只展开几条路径；成员按部门
 * 读本地（全量同步时已落库），没同步过的部门才临时回源，收起不丢内存里的快照。
 */
import { computed } from 'vue'
import { useContactsOabStore } from '../stores/contactsOab'
import type { OabDirNode } from '../services/oab'

const props = defineProps<{ node: OabDirNode; depth: number }>()

const oab = useContactsOabStore()

const expanded = computed(() => oab.isExpanded(props.node.dn))
const hasChildren = computed(() => oab.children(props.node.dn).length > 0)
const page = computed(() => oab.membersOf(props.node.dn))
/** 上次展开过、已有成员缓存：即使没有子部门也允许展开/收起。 */
const knownMembers = computed(() => !!page.value && page.value.members.length > 0)

function onRowClick() {
  oab.selectDept({ dn: props.node.dn, name: props.node.name })
  // 点节点右侧就要展示成员列表；toggle 会在没有缓存时回源。
  void oab.toggle(props.node.dn)
}
</script>

<style scoped>
.oab-node { list-style: none; }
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
}
.node-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.children { list-style: none; margin: 0; padding: 0; }
.member-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
}
.member-row:hover { background: var(--bg-subtle); }
.member-row.active { background: var(--bg-subtle); }
.member-name { flex-shrink: 0; }
.member-mail {
  color: var(--text-muted);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tip { padding: 4px 8px; font-size: 12px; color: var(--text-muted); }
.tip.error { color: var(--danger, #c0392b); cursor: pointer; }
.badge {
  margin-left: auto;
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-muted);
  background: var(--chip-bg);
  border-radius: 4px;
  padding: 0 5px;
}
</style>
