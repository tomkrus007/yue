import { defineStore } from 'pinia'
import { ref } from 'vue'

/** 传输中心（上传队列 / 同步任务 / 目录下载 / 限速与并发设置）弹窗开关。 */
export const useTransferCenterStore = defineStore('transferCenter', () => {
  const visible = ref(false)

  function openCenter(): void {
    visible.value = true
  }

  function closeCenter(): void {
    visible.value = false
  }

  function toggleCenter(): void {
    visible.value = !visible.value
  }

  return {
    visible,
    openCenter,
    closeCenter,
    toggleCenter,
  }
})

/** 组件外也可直接调用的打开入口（如全局按钮/快捷键）。 */
export function openTransferCenter(): void {
  useTransferCenterStore().openCenter()
}

export function closeTransferCenter(): void {
  useTransferCenterStore().closeCenter()
}
