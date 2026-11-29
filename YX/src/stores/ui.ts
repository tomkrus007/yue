/** 全局界面状态：设置弹层与检查更新弹层，都由左侧导航「更多」打开。 */
import { ref } from 'vue'
import { defineStore } from 'pinia'

export const useUiStore = defineStore('ui', () => {
  const settingsOpen = ref(false)
  const updateOpen = ref(false)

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

  return { settingsOpen, updateOpen, openSettings, closeSettings, openUpdate, closeUpdate }
})
