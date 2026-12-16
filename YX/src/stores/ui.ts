/** 全局界面状态：设置弹层与检查更新弹层，都由左侧导航「更多」打开。 */
import { ref } from 'vue'
import { defineStore } from 'pinia'

export const useUiStore = defineStore('ui', () => {
  const settingsOpen = ref(false)
  const updateOpen = ref(false)
  const globalSearchOpen = ref(false)
  const aiPanelOpen = ref(false)

  function openSettings() {
    settingsOpen.value = true
  }

  function closeSettings() {
    settingsOpen.value = false
  }

  function openUpdate() {
    updateOpen.value = true
  }

  function closeUpdate() {
    updateOpen.value = false
  }

  function openGlobalSearch() {
    globalSearchOpen.value = true
  }

  function closeGlobalSearch() {
    globalSearchOpen.value = false
  }

  function openAiPanel() {
    aiPanelOpen.value = true
  }

  function closeAiPanel() {
    aiPanelOpen.value = false
  }

  function toggleAiPanel() {
    aiPanelOpen.value = !aiPanelOpen.value
  }

  return {
    settingsOpen,
    updateOpen,
    globalSearchOpen,
    aiPanelOpen,
    openSettings,
    closeSettings,
    openUpdate,
    closeUpdate,
    openGlobalSearch,
    closeGlobalSearch,
    openAiPanel,
    closeAiPanel,
    toggleAiPanel,
  }
})
