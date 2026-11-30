/**
 * IM WebSocket 客户端 —— 完整实现逆向到的协议
 * 逆向自 home.js 的 a.Init / a.Auth / a.SendMsg / a.Beat 等
 *
 * 实测修正（2026-10）：
 * - 鉴权成功后要主动发 uOfflineStart 拉离线消息，不能只等服务端推送
 * - 离线游标是「已收到离线消息的 max(send_time)」，不是最早时间
 * - 101 表示还有下一批（要续拉），97 才是真正结束
 * - 收到 99（刷新 token）时换 token 后重连
 *
 * 及时性优化（2026-11）：
 * - 死链判定改为「距最近下行帧 > 2.5 个心跳周期」，不再等心跳丢失计数凑满 3 次
 * - 监听 window online 事件，网络恢复立即重连并重置退避
 * - 登出（clearSession）后移除监听，网络事件不会把死连接拉起来
 *
 * 待机恢复优化（2026-12）：
 * - 系统待机时 JS 定时器停走，唤醒后第一次 tick 会出现时钟跃迁；看门狗据此
 *   在 1 秒内主动重建连接，不再等 25 秒心跳或 50 秒静默超时
 * - 窗口回到前台 / 页面恢复可见时检查连接，静默过久或尚未鉴权就重建
 * - CONNECTING / 等待 dAuthDone 都加超时，唤醒后网络未就绪不会无限挂着
 */
import { Cmd } from './cmd'
import { MsgType, FromType, isPlainTextMsg } from './types'
import {
  encodeFrame,
  decodeFrame,
  decryptContent,
  type ImFrame,
} from './protocol'
import { authService } from '../auth'
import { getServerPaths, DEFAULT_CONFIG, type AppConfig } from '../config'
import { buildMediaContent, uploadToStore, type MediaContent } from './media'
import type { DeliveryState } from './delivery'

export interface ImMessage {
  msg_id: string
  msg_type: number
  content: any
  from_id: string
  from_name: string
  from_type: number
  from_device?: string
  from_company?: string
  to_id: string
  to_name: string
  to_type: number
  to_company?: string
  to_device?: string
  send_time: number
  user_id?: string
  is_read?: number
  rec_receipt?: any
  is_delete_after_read?: boolean
  is_need_read_receipt?: boolean
  is_count_unread?: boolean
  is_need_send_read?: number
  at_user_ids?: any
  reply_msg_id?: string
  reply_from_id?: string
  reply_from_name?: string
  reply_msg_type?: number
  reply_content?: any
  protocol_version_since?: number
  is_hint_4_old_client?: boolean
  __sent?: boolean
  __error?: string
  __delivery?: DeliveryState
  e_code?: string
  offline?: boolean
  _send_times?: number
}

export interface ImAuthPayload {
  UserId?: string
  PLATFORM: string
  DeviceName: string
  DeviceToken: string
  DeviceUID: string
  AccessToken: string
  Version: string
  displayVersion: string
  protocolVersion: number
  batchPushOfflineMessage: boolean
  Force: boolean
  isFirstLogin: boolean
}

export interface ImSession {
  talk_with_id: string
  talk_with_name: string
  talk_with_type: number
  talk_with_company?: string
  unread: number
  last_msg?: ImMessage
  last_send_time?: number
}

export type ImEventType =
  | 'open'
  | 'close'
  | 'error'
  | 'authed'
  | 'message'
  | 'receipt'
  | 'session'
  | 'offline_end'
  | 'offline_more'
  | 'need_login'
  | 'state_change'
  | 'log'

export interface ImEvent {
  type: ImEventType
  data?: any
}

export type ImEventListener = (e: ImEvent) => void

const READY = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const

/** 离线消息最多续拉 50 页，避免服务端异常时无限循环 */
const MAX_OFFLINE_PAGES = 50

/** 建连超时：待机唤醒后网络可能尚未恢复，CONNECTING 不能无限挂着 */
const CONNECT_TIMEOUT_MS = 10_000
/** 鉴权超时：onopen 后迟迟等不到 dAuthDone，同样按死链处理 */
const AUTH_TIMEOUT_MS = 12_000
/** 看门狗两次 tick 的正常间隔；超过该值说明进程被系统挂起过 */
const WAKE_GAP_MS = 5_000
/** 同一轮唤醒只重建一次，避免看门狗与 focus/visibility 叠加抖动 */
const WAKE_DEBOUNCE_MS = 3_000

function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

export class ImClient {
  config: AppConfig
  private ws: WebSocket | null = null
  private beatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** 最近一次收到下行帧的时间：0 = 本次连接尚未收到过，用于死链判定 */
  private lastFrameAt = 0
  authed = false
  /** 离线拉取游标：已收到离线消息的 max(send_time)，0 表示从头拉 */
  private offlineCursor = 0
  private offlinePages = 0
  private reconnectAttempt = 0
  private authFailures = 0
  private manualClose = false
  private onlineHandler: (() => void) | null = null
  /** 建连 / 鉴权超时定时器：待机唤醒后不能只依赖 socket 事件 */
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private authTimer: ReturnType<typeof setTimeout> | null = null
  private connectStartedAt = 0
  /** 待机看门狗：系统休眠时定时器停走，唤醒后按时钟跃迁识别 */
  private wakeTimer: ReturnType<typeof setInterval> | null = null
  private wakeTickAt = 0
  private wakeRecoverAt = 0
  private focusHandler: (() => void) | null = null
  private visibilityHandler: (() => void) | null = null
  private pageshowHandler: ((event: Event) => void) | null = null
  private listeners = new Set<ImEventListener>()
  private _connected = false
  private mediaUploads = new WeakMap<File, Promise<string>>()
  private sessionGeneration = 0
  /** 99 的刷新请求是否在处理（原版 add401Req 队列语义：同一时刻只刷新一次） */
  private tokenRefreshPending = false
  private tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private tokenRefreshAttempts = 0

  constructor(config: AppConfig = DEFAULT_CONFIG) {
    this.config = config
  }

  on(fn: ImEventListener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(e: ImEvent) {
    for (const l of this.listeners) {
      try {
        l(e)
      } catch (err) {
        console.error('IM listener error', err)
      }
    }
  }

  get connected(): boolean {
    return this._connected
  }

  getWebSocketState(): { state: number; desc: string } {
    const s = (this.ws?.readyState ?? READY.CLOSED) as number
    const desc =
      s === READY.CONNECTING
        ? 'CONNECTING'
        : s === READY.OPEN
          ? 'OPEN'
          : s === READY.CLOSING
            ? 'CLOSING'
            : 'CLOSED'
    return { state: s, desc }
  }

  /** 建立 WebSocket 连接 */
  async init(): Promise<void> {
    if (this.ws) this.close()
    this.manualClose = false
    this.registerOnlineListener()
    this.registerWakeListeners()
    const url = getServerPaths().embWebSocketUri
    this.emit({ type: 'log', data: `连接 ${url}` })
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.connectStartedAt = Date.now()
    this.armConnectTimeout(ws)

    ws.onopen = () => {
      this.clearConnectTimer()
      this.armAuthTimeout(ws)
      this._connected = true
      this.lastFrameAt = Date.now()
      this.emit({ type: 'open' })
      this.emit({ type: 'state_change', data: { state: 'connecting' } })
      // 连接后立即鉴权
      this.auth()
    }
    ws.onerror = (ev) => {
      this.emit({ type: 'error', data: ev })
    }
    ws.onclose = (ev) => {
      this.clearConnectTimer()
      this.clearAuthTimer()
      const wasReady = this.authed
      this._connected = false
      this.authed = false
      this.stopBeat()
      this.emit({ type: 'close', data: { code: ev.code, reason: ev.reason } })
      if (this.manualClose) return
      if (!wasReady) {
        // 鉴权失败不立刻要求重新登录：先重连，连续失败时再尝试续期
        // （原版同样只是关掉 socket 让重连循环 + 401 队列兜底）。
        this.authFailures += 1
        if (this.authFailures >= 3) {
          this.authFailures = 0
          this.scheduleTokenRefresh(0)
          return
        }
      }
      this.scheduleReconnect()
    }
    ws.onmessage = (ev) => this.onMessage(ev.data)
  }

  /**
   * 网络恢复监听：断网期间指数退避最长 30s 一次，
   * 网络一恢复立即重连（重置退避），不等下一次退避计时。
   */
  private registerOnlineListener(): void {
    if (this.onlineHandler) return
    this.onlineHandler = () => {
      // 用户主动关闭（登出）后不应被网络事件拉起
      if (this.manualClose) return
      if (this.authed) return
      this.reconnectAttempt = 0
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      this.emit({ type: 'log', data: '网络已恢复，立即重连' })
      this.init()
    }
    window.addEventListener('online', this.onlineHandler)
  }

  /**
   * 待机/唤醒看门狗。系统休眠时定时器不推进，唤醒后的第一次 tick 会出现
   * 远大于正常间隔的时钟跃迁；此时服务端多半已判定长连接失效，直接重建，
   * 不再等下一次心跳（25 秒）或静默超时（50 秒）。
   */
  private registerWakeListeners(): void {
    if (this.wakeTimer) return
    this.wakeTickAt = Date.now()
    this.wakeTimer = setInterval(() => {
      const now = Date.now()
      const gap = now - this.wakeTickAt
      this.wakeTickAt = now
      // 只看前台可见窗口：隐藏/最小化后浏览器本身会把定时器降频到分钟级，
      // 那不是待机，不能据此反复重建连接；恢复可见时再由 visibilitychange 兜底。
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible'
      if (visible && gap >= WAKE_GAP_MS) {
        this.recoverFromWake(`系统休眠约 ${Math.round(gap / 1000)} 秒`)
      }
    }, 1000)
    if (typeof window !== 'undefined' && !this.focusHandler) {
      this.focusHandler = () => this.ensureConnection('窗口回到前台')
      this.pageshowHandler = (event: Event) => {
        if ((event as PageTransitionEvent).persisted) this.ensureConnection('页面从缓存恢复')
      }
      window.addEventListener('focus', this.focusHandler)
      window.addEventListener('pageshow', this.pageshowHandler)
    }
    if (typeof document !== 'undefined' && !this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'visible') this.ensureConnection('页面恢复可见')
      }
      document.addEventListener('visibilitychange', this.visibilityHandler)
    }
  }

  /** 唤醒后不等心跳：睡眠期间心跳已停，连接不可信，直接重建。 */
  private recoverFromWake(reason: string): void {
    if (this.manualClose) return
    const now = Date.now()
    if (now - this.wakeRecoverAt < WAKE_DEBOUNCE_MS) return
    this.wakeRecoverAt = now
    this.emit({ type: 'log', data: `${reason}，立即重建连接` })
    this.reconnect()
  }

  /** 前台恢复时检查长连接：健康则不动，静默过久或尚未鉴权才重建。 */
  private ensureConnection(reason: string): void {
    if (this.manualClose) return
    if (this.authed) {
      const silent = this.lastFrameAt ? Date.now() - this.lastFrameAt : Infinity
      if (silent > 1500 * this.config.heartbeatInterval) {
        this.recoverFromWake(`${reason}：连接静默 ${Math.round(silent / 1000)} 秒`)
      }
      return
    }
    // 刚发起的握手交给建连/鉴权超时处理，避免把正常流程打断
    if (this.ws && Date.now() - this.connectStartedAt < CONNECT_TIMEOUT_MS + AUTH_TIMEOUT_MS) return
    this.recoverFromWake(`${reason}：长连接未就绪`)
  }

  private clearConnectTimer(): void {
    if (!this.connectTimer) return
    clearTimeout(this.connectTimer)
    this.connectTimer = null
  }

  private clearAuthTimer(): void {
    if (!this.authTimer) return
    clearTimeout(this.authTimer)
    this.authTimer = null
  }

  /** 建连超时：CONNECTING 卡住时主动放弃，避免唤醒后一直等 WebSocket 自己超时 */
  private armConnectTimeout(ws: WebSocket): void {
    this.clearConnectTimer()
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      if (this.manualClose || this.ws !== ws) return
      const state = ws.readyState
      if (state === READY.OPEN || state === READY.CLOSED) return
      this.emit({ type: 'log', data: '连接超时，立即重试' })
      this.reconnect()
    }, CONNECT_TIMEOUT_MS)
  }

  /** 鉴权超时：onopen 后等不到 dAuthDone 时按死链处理，连续失败再续期 token */
  private armAuthTimeout(ws: WebSocket): void {
    this.clearAuthTimer()
    this.authTimer = setTimeout(() => {
      this.authTimer = null
      if (this.manualClose || this.authed || this.ws !== ws) return
      this.emit({ type: 'log', data: '鉴权超时，重建连接' })
      this.manualClose = true
      this.close()
      this.manualClose = false
      this.authFailures += 1
      if (this.authFailures >= 3) {
        this.authFailures = 0
        this.scheduleTokenRefresh(0)
        return
      }
      this.scheduleReconnect()
    }, AUTH_TIMEOUT_MS)
  }

  /** 鉴权 */
  auth(): void {
    const payload: ImAuthPayload = {
      UserId: authService.getCurrentUserId(),
      PLATFORM: 'pc',
      DeviceName: authService.getPlatform(),
      DeviceToken: authService.getDeviceId(),
      DeviceUID: authService.getDeviceId(),
      AccessToken: authService.getAccessToken(),
      Version: '5.1.9',
      displayVersion: this.config.version,
      protocolVersion: this.config.embProtocolVersion,
      batchPushOfflineMessage: true,
      Force: true,
      isFirstLogin: false,
    }
    this.send(Cmd.uAuth, 1, payload)
  }

  /** 原始发送：组帧并发送 */
  send(command: number, operation: number = 1, data?: any): boolean {
    if (!this.ws || this.ws.readyState !== READY.OPEN) {
      this.emit({ type: 'log', data: 'WebSocket 未就绪，无法发送' })
      return false
    }
    const frame = encodeFrame(command, operation, data)
    // 拷贝到独立 ArrayBuffer 以规避 TS 中 Uint8Array.buffer 的 SharedArrayBuffer 类型歧义
    const buf = new ArrayBuffer(frame.byteLength)
    new Uint8Array(buf).set(frame)
    this.ws.send(buf)
    return true
  }

  /** 收包处理 */
  private onMessage(data: ArrayBuffer | string): void {
    if (typeof data === 'string') return
    const frame = decodeFrame(data)
    // 收到任意包：记录最近下行时间，作为连接存活依据
    this.lastFrameAt = Date.now()

    switch (frame.command) {
      case Cmd.dAuthDone:
        this.clearAuthTimer()
        this.authed = true
        this.authFailures = 0
        this.reconnectAttempt = 0
        this.lastFrameAt = Date.now()
        this.startBeat()
        this.emit({ type: 'authed' })
        this.emit({ type: 'state_change', data: { state: 'ready' } })
        // 主动拉离线：首次从头，之后用游标增量
        this.offlinePages = 0
        this.requestOfflinePage()
        break

      case Cmd.dBeats:
        // 心跳响应，无需处理
        break

      case Cmd.dRecMsg:
      case Cmd.uSendMsg:
        this.handleIncomingMsg(frame)
        break

      case Cmd.dSendMsg:
        // 发送消息回执
        this.emit({ type: 'receipt', data: frame.data })
        break

      case Cmd.dReadedSession:
        this.emit({ type: 'session', data: { kind: 'readed', ...frame.data } })
        break

      case Cmd.dEOFoffline:
        // 97 = 真正结束
        this.offlinePages = 0
        this.emit({ type: 'offline_end', data: { more: false } })
        break

      case Cmd.dEOFonline:
        // 101 = 还有下一批（不是结束！）
        this.offlinePages += 1
        if (this.offlinePages <= MAX_OFFLINE_PAGES) {
          this.requestOfflinePage()
          this.emit({ type: 'offline_more', data: { page: this.offlinePages } })
        } else {
          this.emit({
            type: 'log',
            data: `离线消息超过 ${MAX_OFFLINE_PAGES} 页，已停止`,
          })
          this.offlinePages = 0
          this.emit({ type: 'offline_end', data: { more: false } })
        }
        break

      case Cmd.dRefreshToken:
        // 服务端要求续期：原版延迟后入 401 队列刷新，刷新成功仍在原连接上重新鉴权
        this.emit({ type: 'log', data: '服务端要求刷新 Token' })
        this.scheduleTokenRefresh(1000)
        break

      case Cmd.dSleep:
        // 原版把 100 当作鉴权失败：关掉 socket 由重连循环重新鉴权，不是登录失效
        this.emit({ type: 'log', data: '服务端要求重新鉴权，重连中' })
        this.authFailures += 1
        this.manualClose = true
        this.close()
        this.manualClose = false
        this.scheduleReconnect()
        if (this.authFailures >= 2) {
          this.authFailures = 0
          this.scheduleTokenRefresh(0)
        }
        break

      default:
        this.emit({
          type: 'log',
          data: `未处理命令 ${frame.command} (0x${frame.command.toString(16)})`,
        })
    }
  }

  /**
   * 刷新 token 并在原连接上重新鉴权（对齐原版 99 → add401Req → Auth）。
   * 刷新失败不登出：网络错误延后重试；只有服务端明确拒绝凭证才要求重新登录。
   */
  private scheduleTokenRefresh(delay: number): void {
    if (this.tokenRefreshPending) return
    this.tokenRefreshPending = true
    const generation = this.sessionGeneration
    this.tokenRefreshTimer = setTimeout(() => {
      this.tokenRefreshTimer = null
      const run = async (): Promise<'done' | 'retry'> => {
        if (generation !== this.sessionGeneration) return 'done'
        const result = await authService.refreshTokenResult()
        if (generation !== this.sessionGeneration) return 'done'
        if (result.token) {
          this.tokenRefreshAttempts = 0
          this.emit({ type: 'log', data: 'Token 已刷新，重新鉴权' })
          this.cancelReconnect()
          if (this.ws && this.ws.readyState === READY.OPEN) {
            this.auth()
          } else {
            this.manualClose = false
            this.reconnectAttempt = 0
            this.init()
          }
          return 'done'
        }
        if (result.invalid) {
          this.emit({ type: 'need_login', data: '登录已失效，请重新登录' })
          return 'done'
        }
        this.tokenRefreshAttempts += 1
        if (this.tokenRefreshAttempts >= 5) {
          this.tokenRefreshAttempts = 0
          this.emit({ type: 'log', data: 'Token 刷新失败，稍后重连重试' })
          if (!this.ws || this.ws.readyState !== READY.OPEN) this.scheduleReconnect()
          return 'done'
        }
        return 'retry'
      }
      void run()
        .then((next) => {
          this.tokenRefreshPending = false
          if (next === 'retry') {
            this.emit({ type: 'log', data: 'Token 刷新失败，10 秒后重试' })
            this.scheduleTokenRefresh(10_000)
          }
        })
        .catch(() => {
          this.tokenRefreshPending = false
        })
    }, delay)
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /** 处理收到的消息 */
  private handleIncomingMsg(frame: ImFrame): void {
    if (!frame.data) return
    const msg = frame.data as ImMessage
    // 离线游标只对离线消息生效：取 max(send_time)
    if (msg.offline && msg.send_time) {
      this.offlineCursor = Math.max(this.offlineCursor, msg.send_time)
    }
    // 解码 content：WS 帧里的 content 一律是被取反编码的
    if (msg.content) {
      const raw = typeof msg.content === 'string' ? msg.content : ''
      if (raw) {
        let decoded = decryptContent(raw)
        if (!isPlainTextMsg(Number(msg.msg_type))) {
          try {
            decoded = JSON.parse(decoded)
          } catch {
            /* 保持字符串 */
          }
        }
        msg.content = decoded
      }
    }
    this.emit({ type: 'message', data: msg })
  }

  /** 发一页离线消息请求 */
  private requestOfflinePage(): void {
    if (!this.ws || !this.authed) return
    this.send(Cmd.uOfflineStart, 1, {
      pageSize: 500,
      startSendTime: this.offlineCursor,
    })
  }

  /** 启动心跳 */
  startBeat(): void {
    this.stopBeat()
    this.lastFrameAt = Date.now()
    const interval = this.config.heartbeatInterval
    this.beatTimer = setInterval(() => {
      if (!this.authed) return
      // 死链判定：距最近一次下行帧超过 2 个心跳周期（一个周期的回执缺失
      // 由下一个周期兜底），说明对端已不可达，立即重建连接。
      // （休眠唤醒后这里会立即命中，不再等心跳回执计数凑满 3 次）
      if (this.lastFrameAt && Date.now() - this.lastFrameAt > 2000 * interval) {
        this.emit({ type: 'log', data: '连接静默超时，立即重连' })
        this.manualClose = true
        this.close()
        this.manualClose = false
        this.init()
        return
      }
      this.beat()
    }, 1000 * interval)
  }

  stopBeat(): void {
    if (this.beatTimer) {
      clearInterval(this.beatTimer)
      this.beatTimer = null
    }
  }

  /** 发送心跳（command=6, operation=0, 无负载） */
  beat(): void {
    this.send(Cmd.uBeats, 0)
  }

  /** 关闭连接；manual=true 表示用户主动断开（登出/换号），不触发自动重连 */
  close(manual = true): void {
    if (manual) {
      this.manualClose = true
      // 主动关闭（登出/换号/死链重建）时不再保留待执行的 token 续期
      if (this.tokenRefreshTimer) {
        clearTimeout(this.tokenRefreshTimer)
        this.tokenRefreshTimer = null
      }
      this.tokenRefreshPending = false
      this.tokenRefreshAttempts = 0
    }
    this.stopBeat()
    this.clearConnectTimer()
    this.clearAuthTimer()
    if (this.wakeTimer) {
      clearInterval(this.wakeTimer)
      this.wakeTimer = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.authed = false
    this._connected = false
    if (this.ws) {
      try {
        this.ws.onopen = null
        this.ws.onmessage = null
        this.ws.onerror = null
        this.ws.onclose = null
        this.ws.close()
      } catch {
        /* ignore */
      }
      this.ws = null
    }
  }

  /** 手动重连：清掉退避计数立即重连 */
  reconnect(): void {
    this.close()
    this.manualClose = false
    this.reconnectAttempt = 0
    this.init()
  }

  clearSession(): void {
    this.offlineCursor = 0
    this.offlinePages = 0
    this.sessionGeneration++
    this.mediaUploads = new WeakMap()
    this.tokenRefreshPending = false
    this.tokenRefreshAttempts = 0
    if (this.tokenRefreshTimer) {
      clearTimeout(this.tokenRefreshTimer)
      this.tokenRefreshTimer = null
    }
    if (this.onlineHandler) {
      window.removeEventListener('online', this.onlineHandler)
      this.onlineHandler = null
    }
    if (this.wakeTimer) {
      clearInterval(this.wakeTimer)
      this.wakeTimer = null
    }
    if (typeof window !== 'undefined') {
      if (this.focusHandler) {
        window.removeEventListener('focus', this.focusHandler)
        this.focusHandler = null
      }
      if (this.pageshowHandler) {
        window.removeEventListener('pageshow', this.pageshowHandler)
        this.pageshowHandler = null
      }
    }
    if (typeof document !== 'undefined' && this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = null
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, 30000)
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.manualClose) this.init()
    }, delay + Math.random() * 500)
  }

  /* ============ 高层消息操作 ============ */

  private baseMessage(
    msgType: number,
    content: any,
    toId: string,
    toName: string,
    toType: number,
    replyMsgId?: string,
  ): ImMessage {
    return {
      msg_id: uuid(),
      msg_type: msgType,
      content,
      from_id: authService.getCurrentUserId(),
      from_name: authService.getCurrentUserName(),
      from_type: FromType.USER,
      from_company: localStorage.getItem('CurrentECode') || '',
      from_device: authService.getDeviceId(),
      send_time: Date.now(),
      to_id: toId,
      to_name: toName,
      to_type: toType,
      to_company: '',
      is_read: 0,
      is_need_read_receipt: false,
      is_delete_after_read: false,
      is_need_send_read: 0,
      is_count_unread: true,
      reply_msg_id: replyMsgId || '',
      at_user_ids: '',
      _send_times: 1,
    }
  }

  /**
   * 发送文本消息
   * @param toId 目标 id
   * @param toName 目标名称
   * @param toType 目标类型（1用户 2群组 4部门 5服务号）
   * @param text 文本内容
   * @param replyMsgId 可选，回复的消息 id
   */
  sendText(
    toId: string,
    toName: string,
    toType: number,
    text: string,
    replyMsgId?: string,
    atUserIds: string[] = [],
    options: { receipt?: boolean; deleteAfterRead?: boolean; receiptCard?: boolean } = {},
  ): ImMessage {
    const msg = this.baseMessage(
      MsgType.TEXT,
      text,
      toId,
      toName,
      toType,
      replyMsgId,
    )
    msg.at_user_ids = [...new Set(atUserIds)].join(',')
    const receipt = !!options.receipt || !!options.receiptCard
    msg.is_need_read_receipt = receipt
    msg.is_delete_after_read = !!options.deleteAfterRead
    // 原版「回执消息」在正文前加一个零宽不连字（U+200C）：接收端消息进入可视区就
    // 自动回 95（cmd=2），发送方不用等对方点开；「回执卡片」不加这个标记，
    // 必须由接收人点开后才回执。两种模式都只置 is_need_read_receipt。
    if (options.receipt) msg.content = '\u200c' + text
    msg.is_need_send_read = !receipt && !options.deleteAfterRead && toType === FromType.USER && toId !== authService.getCurrentUserId() && !toId.includes('@') ? 1 : 0
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, msg)) throw new Error('连接已断开，消息未发送')
    return msg
  }

  /** 原版 CTRL 1000 添加表情回应，1001 取消；不计入未读。 */
  sendReaction(target: ImMessage, session: { id: string; name: string; type: number }, emoji: string, remove: boolean): ImMessage {
    const msg = this.baseMessage(MsgType.CTRL, {
      cmd: remove ? 1001 : 1000,
      params: { emoji, msgId: target.msg_id, sourceMsgFromId: target.from_id },
    }, session.id, session.name, session.type)
    msg.protocol_version_since = 2.4
    msg.is_hint_4_old_client = false
    msg.is_count_unread = false
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, msg)) throw new Error('连接已断开，回应未发送')
    return msg
  }

  sendRecall(target: ImMessage, session: { id: string; name: string; type: number }, admin = false): ImMessage {
    const msg = this.baseMessage(admin ? MsgType.ADMINRECALL : MsgType.RECALL,
      admin ? { msgId: target.msg_id } : target.msg_id, session.id, session.name, session.type)
    msg.is_count_unread = false
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, msg)) throw new Error('连接已断开，撤回未发送')
    return msg
  }

  retryMessage(message: ImMessage): void {
    const wire = Object.fromEntries(Object.entries(message).filter(([key]) => !key.startsWith('__') && !['sessionId', 'sessionType', 'offline'].includes(key)))
    if (Number(message.msg_type) === MsgType.COMBINE && message.content?.forwardMsgDetailId) {
      wire.content = { ...message.content }
      delete (wire.content as Record<string, unknown>).msgs
    }
    const attempts = (message._send_times || 1) + 1
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, { ...wire, _send_times: attempts, is_resend: true })) throw new Error('连接已断开，消息未重发')
    message._send_times = attempts
  }

  /** 单条阅读确认是普通 95 消息，不是会话级 command=19。 */
  sendMessageRead(target: ImMessage, session: { id: string; type: number }, cmd?: 1 | 2): ImMessage {
    const msg = this.baseMessage(MsgType.READED, {
      readMsgIds: target.msg_id, readMsgTypes: target.msg_type,
      toId: session.id, toType: session.type, ...(cmd ? { cmd } : {}),
    }, target.from_id, target.from_name, FromType.USER)
    msg.is_count_unread = false
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, msg)) throw new Error('连接已断开，阅读确认未发送')
    return msg
  }

  /**
   * 只上传不发送：图文合并成一条富文本时，要先拿到所有图片的 content。
   * 后缀决定类型（只有 jpg/jpeg/png/gif/bmp 算图片）。
   */
  async uploadMedia(
    file: File,
    onProgress?: (pct: number) => void,
  ): Promise<{ msgType: 2 | 3; content: MediaContent }> {
    const generation = this.sessionGeneration
    const accountId = authService.getCurrentUserId()
    let upload = this.mediaUploads.get(file)
    if (!upload) {
      upload = uploadToStore(file, onProgress).catch(error => { this.mediaUploads.delete(file); throw error })
      this.mediaUploads.set(file, upload)
    }
    const fileId = await upload
    if (generation !== this.sessionGeneration || accountId !== authService.getCurrentUserId()) throw new Error('账号会话已变化，附件未发送')
    onProgress?.(100)
    return buildMediaContent(file.name, file.size, fileId)
  }

  /**
   * 发送图片 / 文件：先上传到 store/putFile，再按 msg_type 2/3 发送。
   */
  async sendMedia(
    file: File,
    toId: string,
    toName: string,
    toType: number,
    onProgress?: (pct: number) => void,
    replyMsgId?: string,
  ): Promise<ImMessage> {
    const { msgType, content } = await this.uploadMedia(file, onProgress)
    const msg = this.baseMessage(msgType, content, toId, toName, toType, replyMsgId)
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, msg)) throw new Error('连接已断开，附件消息未发送')
    return msg
  }

  /**
   * 文字与图片合并成一条富文本（96）。
   * 与官方 home.js 一致：编辑器里含内嵌图片时 msg_type=96，
   * content 是块数组 [{msg_type:1,content:文字},{msg_type:2,content:'{...图片JSON}'}]。
   */
  sendRichText(
    toId: string,
    toName: string,
    toType: number,
    text: string,
    images: MediaContent[],
    replyMsgId?: string,
    atUserIds: string[] = [],
  ): ImMessage {
    const blocks = [
      { msg_type: 1, content: text },
      ...images.map(content => ({ msg_type: 2, content: JSON.stringify(content) })),
    ]
    const msg = this.baseMessage(MsgType.RICHTEXT, JSON.stringify(blocks), toId, toName, toType, replyMsgId)
    msg.at_user_ids = [...new Set(atUserIds)].join(',')
    msg.is_need_send_read = toType === FromType.USER && toId !== authService.getCurrentUserId() && !toId.includes('@') ? 1 : 0
    if (!this.authed || !this.send(Cmd.uSendMsg, 1, msg)) throw new Error('连接已断开，消息未发送')
    return msg
  }

  /** 转发保留内容与类型，但重新生成发送者、接收者和消息编号。 */
  sendForward(toId: string, toName: string, toType: number, msgType: number, content: any): ImMessage {
    if (!this.authed) throw new Error('长连接未就绪，请稍后重试')
    const msg = this.baseMessage(msgType, JSON.parse(JSON.stringify(content)), toId, toName, toType)
    const wire = { ...msg, content: msg.content }
    if (msgType === MsgType.COMBINE && wire.content.forwardMsgDetailId) {
      wire.content = { ...wire.content }
      delete wire.content.msgs
    }
    if (!this.send(Cmd.uSendMsg, 1, wire)) throw new Error('连接已断开，消息未发送')
    return msg
  }

  /** 发送已读回执 */
  sendReaded(readMsgIds: string, readMsgTypes: number, toId: string): void {
    this.send(Cmd.uReadedSession, 1, {
      readMsgIds,
      readMsgTypes,
      sendToId: toId,
    })
  }

  /** 标记会话已读 */
  markSessionRead(talkWithId: string, talkWithType: number): void {
    this.send(Cmd.uReadedSession, 1, {
      toId: talkWithId,
      toType: talkWithType,
    })
  }

  /** 手动拉取离线消息（保留给外部调用） */
  requestOffline(): void {
    this.offlinePages = 0
    this.requestOfflinePage()
  }
}

export const imClient = new ImClient()
