<template>
  <div
    class="file-card"
    :class="[variant, { selected }]"
    @dblclick="emit('open')"
  >
    <label class="card-check" @click.stop @dblclick.stop>
      <input
        type="checkbox"
        :checked="selected"
        :disabled="!file.id"
        :aria-label="`选择 ${file.name}`"
        @change="emit('toggle')"
        @click.stop
      />
    </label>
    <div class="card-icon" aria-hidden="true">{{ icon }}</div>
    <div class="card-main">
      <div class="card-name" :title="file.name">{{ file.name }}</div>
      <div v-if="showPath && pathLabel" class="card-path" :title="pathLabel">
        {{ pathLabel }}
      </div>
      <div v-if="snippet" class="card-snippet">{{ snippet }}</div>
      <div class="card-meta">
        <span>{{ typeLabel }}</span>
        <span>{{ sizeLabel }}</span>
        <span>{{ timeLabel }}</span>
      </div>
    </div>
    <div class="card-ops" @dblclick.stop>
      <button
        v-for="a in actions"
        :key="a.key"
        :class="a.class || 'secondary small'"
        :title="a.title"
        @click.stop="emit('action', a.key)"
      >
        {{ a.label }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { DiskFile } from '../services/disk-client'

interface FileAction {
  key: string
  label: string
  class?: string
  title?: string
}

const props = defineProps<{
  file: DiskFile
  selected: boolean
  actions: FileAction[]
  icon: string
  typeLabel: string
  sizeLabel: string
  timeLabel: string
  snippet?: string
  pathLabel?: string
  showPath?: boolean
  variant?: 'grid' | 'columns'
}>()

const emit = defineEmits<{
  (e: 'toggle'): void
  (e: 'open'): void
  (e: 'action', key: string): void
}>()
</script>

<style scoped>
.file-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  min-width: 0;
  cursor: default;
}
.file-card:hover { background: var(--hover); }
.file-card.selected { background: var(--selected); border-color: var(--primary); }
.card-check {
  position: absolute;
  top: 8px;
  right: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.card-check input { cursor: pointer; }
.card-icon {
  font-size: 26px;
  line-height: 1;
  padding-right: 22px;
}
.card-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.card-name {
  font-size: 13px;
  font-weight: 500;
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.card-path {
  font-size: 11px;
  color: var(--text-muted);
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.card-snippet {
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: 11px;
  color: var(--text-muted);
}
.card-ops {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: auto;
}
.card-ops .small { padding: 4px 9px; }
.card-ops .danger-btn { color: var(--danger); }
.card-ops .synced-btn { color: var(--primary); border-color: var(--primary); }

.file-card.columns {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: flex-start;
  padding: 8px 10px;
}
.file-card.columns .card-icon { font-size: 20px; padding-right: 18px; }
.file-card.columns .card-main { flex: 1; min-width: 0; }
.file-card.columns .card-ops { width: 100%; margin-top: 2px; }
</style>
