import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { uploadFileToDir, uploadLocalFileToDir, type LocalUploadEntry } from '../services/disk-upload'
import { createDirectoryResolver } from '../services/disk-pan'
import { authService } from '../services/auth'
import { useAuthStore } from './auth'

export type UploadStatus = 'queued' | 'uploading' | 'saving' | 'done' | 'error' | 'cancelled'

export interface UploadTask {
  id: string
  name: string
  dirId: string
  dirLabel: string
  file?: File
  localFile?: LocalUploadEntry
  /** 目录上传按需逐级建目录；同批任务共享缓存 */
  resolveDirId?: () => Promise<string>
  status: UploadStatus
  /** 上传进度 0-100 */
  progress: number
  /** 文件大小（字节），用于总进度与展示；目录扫描/File 均可拿到 */
  size: number
  /** 发起上传时的账号 id，上传全程核对，账号切换/登出时中止该账号任务 */
  accountId: string
  error: string
  /** 同一批上传完成后的回调（用于刷新目录） */
  onSettled?: () => void
}

/** 并发上传数；取消/失败不会阻塞队列中的后续任务。 */
const MAX_CONCURRENT = 2

function isActiveStatus(status: UploadStatus): boolean {
  return status === 'queued' || status === 'uploading' || status === 'saving'
}

function errorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : '上传失败'
  // 网络错误可能带完整请求地址（含 access_token），不能原样显示。
  return String(message).replace(/https?:\/\/[^\s)]+/g, '[请求地址]')
}

/** 让目录解析等不可中止的异步步骤在取消时立即返回，避免占用并发槽。 */
function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(new Error('上传已取消'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {})
      reject(new Error('上传已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export const useUploadStore = defineStore('uploads', () => {
  const tasks = ref<UploadTask[]>([])
  const visible = ref(false)
  const collapsed = ref(false)
  let seq = 0
  let active = 0
  const controllers = new Map<string, AbortController>()

  const auth = useAuthStore()
  let knownAccountId = authService.getCurrentUserId()

  function enqueue(files: File[], dirId: string, dirLabel: string, onSettled?: () => void) {
    if (!files.length) return
    if (!dirId) throw new Error('请先进入一个目录')
    const accountId = authService.getCurrentUserId()
    for (const file of files) {
      tasks.value.push({
        id: `u${Date.now()}-${++seq}`,
        name: file.name,
        dirId,
        dirLabel,
        file,
        status: 'queued',
        progress: 0,
        size: file.size,
        accountId,
        error: '',
        onSettled,
      })
    }
    visible.value = true
    collapsed.value = false
    pump()
  }

  /** 拖入目录时按相对路径逐级建目录，文件仍走现有 File 分片上传链路。 */
  function enqueueWithPaths(
    items: { file: File; relativePath: string }[],
    dirId: string,
    dirLabel: string,
    onSettled?: () => void,
  ) {
    if (!items.length) return
    if (!dirId) throw new Error('请先进入一个目录')
    const accountId = authService.getCurrentUserId()
    const resolveDirectory = createDirectoryResolver(dirId)
    for (const { file, relativePath } of items) {
      const rel = relativePath || file.name
      tasks.value.push({
        id: `u${Date.now()}-${++seq}`,
        name: rel,
        dirId,
        dirLabel,
        file,
        resolveDirId: () => resolveDirectory(rel),
        status: 'queued',
        progress: 0,
        size: file.size,
        accountId,
        error: '',
        onSettled,
      })
    }
    visible.value = true
    collapsed.value = false
    pump()
  }

  function enqueueLocal(
    files: LocalUploadEntry[],
    dirId: string,
    dirLabel: string,
    onSettled?: () => void,
  ) {
    if (!files.length) return
    if (!dirId) throw new Error('请先进入一个目录')
    const accountId = authService.getCurrentUserId()
    const resolveDirectory = createDirectoryResolver(dirId)
    for (const file of files) {
      tasks.value.push({
        id: `u${Date.now()}-${++seq}`,
        name: file.relativePath,
        dirId,
        dirLabel,
        localFile: file,
        resolveDirId: () => resolveDirectory(file.relativePath),
        status: 'queued',
        progress: 0,
        size: file.size,
        accountId,
        error: '',
        onSettled,
      })
    }
    visible.value = true
    collapsed.value = false
    pump()
  }

  function pump() {
    while (active < MAX_CONCURRENT) {
      const task = tasks.value.find((t) => t.status === 'queued')
      if (!task) break
      run(task)
    }
  }

  function run(task: UploadTask) {
    if (task.status !== 'queued') return
    task.status = 'uploading'
    task.progress = 0
    task.error = ''
    active += 1
    const controller = new AbortController()
    controllers.set(task.id, controller)
    void execute(task, controller).finally(() => {
      if (controllers.get(task.id) === controller) controllers.delete(task.id)
      active -= 1
      pump()
    })
  }

  async function execute(task: UploadTask, controller: AbortController) {
    const signal = controller.signal
    const stopped = () =>
      signal.aborted ||
      task.status === 'cancelled' ||
      task.accountId !== authService.getCurrentUserId()
    try {
      if (stopped()) throw new Error('上传已取消')
      const onProgress = (pct: number) => {
        if (stopped()) return
        task.progress = Math.max(0, Math.min(99, Math.round(pct)))
        if (pct >= 100 && task.status === 'uploading') task.status = 'saving'
      }
      const targetDirId = task.resolveDirId
        ? await awaitWithSignal(task.resolveDirId(), signal)
        : task.dirId
      if (stopped()) throw new Error('上传已取消')
      if (!targetDirId) throw new Error('请先进入一个目录')
      const options = { signal, accountId: task.accountId }
      if (task.localFile) {
        await uploadLocalFileToDir(task.localFile, targetDirId, onProgress, options)
      } else if (task.file) {
        await uploadFileToDir(task.file, targetDirId, onProgress, options)
      } else {
        throw new Error('上传文件不存在')
      }
      if (stopped()) throw new Error('上传已取消')
      task.status = 'done'
      task.progress = 100
      task.error = ''
      task.onSettled?.()
    } catch (e: any) {
      if (signal.aborted || task.status === 'cancelled') {
        task.status = 'cancelled'
        task.error = ''
        return
      }
      if (task.accountId !== authService.getCurrentUserId()) {
        task.status = 'cancelled'
        task.error = ''
        return
      }
      task.status = 'error'
      task.error = errorText(e)
      visible.value = true
      collapsed.value = false
    }
  }

  /** 取消等待中或进行中的任务；活动任务的 spool 由服务层 finally 调用 Rust 清理。 */
  function cancel(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || !isActiveStatus(task.status)) return
    const controller = controllers.get(id)
    task.status = 'cancelled'
    task.error = ''
    if (controller) {
      controller.abort()
    } else {
      pump()
    }
  }

  function cancelAll() {
    for (const task of tasks.value) {
      if (isActiveStatus(task.status)) cancel(task.id)
    }
  }

  function retry(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || (task.status !== 'error' && task.status !== 'cancelled')) return
    if (task.accountId && task.accountId !== authService.getCurrentUserId()) {
      task.status = 'error'
      task.error = '账号已切换，请重新上传'
      visible.value = true
      collapsed.value = false
      return
    }
    task.status = 'queued'
    task.error = ''
    task.progress = 0
    visible.value = true
    collapsed.value = false
    pump()
  }

  function retryAll() {
    let changed = false
    for (const task of tasks.value) {
      if (task.status !== 'error') continue
      if (task.accountId && task.accountId !== authService.getCurrentUserId()) {
        task.error = '账号已切换，请重新上传'
        continue
      }
      task.status = 'queued'
      task.error = ''
      task.progress = 0
      changed = true
    }
    if (changed) {
      visible.value = true
      collapsed.value = false
      pump()
    }
  }

  function remove(id: string) {
    const task = tasks.value.find((t) => t.id === id)
    if (!task || isActiveStatus(task.status)) return
    tasks.value = tasks.value.filter((t) => t.id !== id)
    if (!tasks.value.length) {
      visible.value = false
      collapsed.value = false
    }
  }

  function clearFinished() {
    tasks.value = tasks.value.filter((t) => t.status !== 'done')
    if (!tasks.value.length) {
      visible.value = false
      collapsed.value = false
    }
  }

  function clearCancelled() {
    tasks.value = tasks.value.filter((t) => t.status !== 'cancelled')
    if (!tasks.value.length) {
      visible.value = false
      collapsed.value = false
    }
  }

  function close() {
    // 有进行中或失败任务时只收起，避免把进度/可重试项藏掉；全部结束才隐藏并清理完成项。
    if (tasks.value.some((t) => isActiveStatus(t.status) || t.status === 'error')) {
      collapsed.value = true
    } else {
      tasks.value = tasks.value.filter((t) => t.status !== 'done' && t.status !== 'cancelled')
      visible.value = false
      collapsed.value = false
    }
  }

  /** 账号切换/登出：中止旧账号活动上传（服务层核对账号并清理 spool），移除旧账号任务。 */
  function handleAccountChange(currentAccountId: string) {
    let changed = false
    for (const task of tasks.value) {
      if (task.accountId === currentAccountId) continue
      if (isActiveStatus(task.status)) {
        const controller = controllers.get(task.id)
        task.status = 'cancelled'
        task.error = ''
        controller?.abort()
        changed = true
      }
    }
    const before = tasks.value.length
    tasks.value = tasks.value.filter((t) => t.accountId === currentAccountId)
    if (tasks.value.length !== before) changed = true
    if (!tasks.value.length) {
      visible.value = false
      collapsed.value = false
    }
    if (changed) pump()
  }

  // 登录/退出/切换账号都会同步 auth.token；token 续期时账号不变，不触发取消。
  watch(
    () => [auth.token, auth.user?.id] as const,
    () => {
      const current = authService.getCurrentUserId()
      if (current === knownAccountId) return
      knownAccountId = current
      handleAccountChange(current)
    },
    { flush: 'sync' },
  )

  return {
    tasks,
    visible,
    collapsed,
    enqueue,
    enqueueWithPaths,
    enqueueLocal,
    cancel,
    cancelAll,
    retry,
    retryAll,
    remove,
    clearFinished,
    clearCancelled,
    close,
  }
})
