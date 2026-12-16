<template>
  <div class="ai-markdown">
    <template v-for="(block, blockIndex) in blocks" :key="blockIndex">
      <div v-if="block.kind === 'code'" class="code-block">
        <div class="code-head">
          <span>{{ block.language || '代码' }}</span>
          <button type="button" class="copy-button" @click="copyCode(block.text, blockIndex)">
            {{ copiedIndex === blockIndex ? '已复制' : '复制' }}
          </button>
        </div>
        <pre><code>{{ block.text }}</code></pre>
      </div>
      <p v-else class="markdown-paragraph">
        <template v-for="(line, lineIndex) in block.lines" :key="lineIndex">
          <br v-if="lineIndex > 0" />
          <template v-for="(node, nodeIndex) in line" :key="nodeIndex">
            <a
              v-if="node.kind === 'link'"
              :href="node.url"
              class="markdown-link"
              :title="`用系统浏览器打开 ${node.url}`"
              @click.prevent="openLink(node.url)"
            >{{ node.text }}</a>
            <code v-else-if="node.kind === 'code'" class="inline-code">{{ node.text }}</code>
            <strong v-else-if="node.kind === 'bold'">{{ node.text }}</strong>
            <span v-else>{{ node.text }}</span>
          </template>
        </template>
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { openUrl } from '@tauri-apps/plugin-opener'
import { parseAiMarkdown } from '../services/ai/markdown'

const props = defineProps<{ text: string }>()
const blocks = computed(() => parseAiMarkdown(props.text))
const copiedIndex = ref<number | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

async function copyCode(text: string, index: number): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copiedIndex.value = index
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedIndex.value = null
      copiedTimer = null
    }, 1600)
  } catch {
    copiedIndex.value = null
  }
}

function openLink(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  void openUrl(url).catch(() => {})
}

onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
})
</script>

<style scoped>
.ai-markdown { min-width: 0; overflow-wrap: anywhere; }
.markdown-paragraph { line-height: 1.65; }
.markdown-paragraph + .markdown-paragraph,
.markdown-paragraph + .code-block,
.code-block + .markdown-paragraph,
.code-block + .code-block { margin-top: 9px; }
.markdown-link { color: var(--link); text-decoration: underline; text-underline-offset: 2px; }
.inline-code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-2);
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
}
.code-block {
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
}
.code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 11px;
}
.copy-button {
  padding: 2px 6px;
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
}
.copy-button:hover { background: var(--hover); color: var(--text); }
pre {
  max-width: 100%;
  overflow-x: auto;
  padding: 9px;
  white-space: pre;
  font-size: 12px;
  line-height: 1.55;
}
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style>
