import {
  AVALON_BASE_URL,
  AVALON_WS_URL,
  extractErrorMessage,
  extractSessionCookie,
  networkErrorMessage,
  parseServerFrame,
} from './avalon-protocol'
import type { AvalonSessionStore } from './avalon-session'
import type { Me, Snapshot, WsAction } from './avalon-types'

export interface HttpRequestSpec {
  url: string
  method: 'GET' | 'POST' | 'PATCH'
  header: Record<string, string>
  data?: Record<string, unknown>
  timeout: number
}

export interface HttpResponseLike {
  statusCode: number
  data: unknown
  header: Record<string, unknown>
}

export type HttpFn = (spec: HttpRequestSpec) => Promise<HttpResponseLike>

export interface AvalonSocket {
  send(data: string, onFail?: () => void): void
  close(): void
  onOpen(cb: () => void): void
  onMessage(cb: (data: unknown) => void): void
  onClose(cb: (info?: { code?: number; reason?: string }) => void): void
  onError(cb: (err: unknown) => void): void
}

export type SocketOpener = (spec: { url: string; header: Record<string, string> }) => AvalonSocket

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(id: unknown): void
}

export interface AvalonClientState {
  authChecked: boolean
  /** 内存中持有 Cookie（用于断网恢复中提示，避免误把用户踢去重新登录）。 */
  hasStoredCookie: boolean
  me: Me | null
  snap: Snapshot | null
  connected: boolean
  roomCodeHint: string
  error: string | null
}

export interface AvalonClientOptions {
  store: AvalonSessionStore
  baseUrl?: string
  wsUrl?: string
  http?: HttpFn
  openSocket?: SocketOpener
  timers?: TimerApi
}

interface ApiResult {
  ok: boolean
  status: number
  body: Record<string, unknown>
  errorMessage: string
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as number),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id as number),
}

/** 微信默认 HTTP 实现：手动携带 cookie 头（小程序无浏览器 Cookie Jar）。 */
export const wxHttp: HttpFn = (spec) =>
  new Promise((resolve, reject) => {
    // 当前 d.ts 的 method 枚举未收录 PATCH，但微信运行时已验证支持 PATCH
    const method = spec.method as unknown as WechatMiniprogram.RequestOption['method']
    wx.request({
      url: spec.url,
      method,
      header: spec.header,
      data: spec.data as unknown as WechatMiniprogram.IAnyObject,
      timeout: spec.timeout,
      success: (res) =>
        resolve({
          statusCode: res.statusCode,
          data: res.data,
          header: (res.header || {}) as unknown as Record<string, unknown>,
        }),
      fail: (err) => reject(new Error(err.errMsg || 'request:fail')),
    })
  })

/** 使用 SocketTask 实例回调（不用全局 wx.onSocket*，避免多连接事件串扰）。 */
export const wxSocketOpener: SocketOpener = (spec) => {
  const task: WechatMiniprogram.SocketTask = wx.connectSocket({
    url: spec.url,
    header: spec.header as unknown as WechatMiniprogram.IAnyObject,
  })
  return {
    send: (data, onFail) => task.send({ data, ...(onFail ? { fail: () => onFail() } : {}) }),
    close: () => task.close({}),
    onOpen: (cb) => task.onOpen(cb),
    onMessage: (cb) => task.onMessage((res) => cb(res.data)),
    onClose: (cb) => task.onClose((res) => cb({ code: res.code, reason: res.reason })),
    onError: (cb) => task.onError((err) => cb(err)),
  }
}

function toRecord(data: unknown): Record<string, unknown> {
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // fall through
    }
    return {}
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  return {}
}

export function isMe(value: unknown): value is Me {
  if (!value || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  return typeof r.id === 'string' && typeof r.nickname === 'string' && typeof r.avatar === 'string'
}

export class AvalonClient {
  private readonly store: AvalonSessionStore
  private readonly baseUrl: string
  private readonly wsUrl: string
  private readonly httpFn: HttpFn
  private readonly openSocketFn: SocketOpener
  private readonly timers: TimerApi

  private cookie: string | null = null
  private sock: AvalonSocket | null = null
  private wsPhase: 'idle' | 'connecting' | 'open' = 'idle'
  private connSeq = 0
  private started = false
  private destroyed = false

  private connectTimer: unknown = null
  private reconnectTimer: unknown = null
  private ackTimer: unknown = null
  private probeTimer: unknown = null
  private heartbeatTimer: unknown = null
  private errorTimer: unknown = null

  private state: AvalonClientState = {
    authChecked: false,
    hasStoredCookie: false,
    me: null,
    snap: null,
    connected: false,
    roomCodeHint: '',
    error: null,
  }
  private listeners: Array<(state: AvalonClientState) => void> = []

  constructor(options: AvalonClientOptions) {
    this.store = options.store
    this.baseUrl = options.baseUrl || AVALON_BASE_URL
    this.wsUrl = options.wsUrl || AVALON_WS_URL
    this.httpFn = options.http || wxHttp
    this.openSocketFn = options.openSocket || wxSocketOpener
    this.timers = options.timers || defaultTimers
  }

  getState(): AvalonClientState {
    return this.state
  }

  subscribe(listener: (state: AvalonClientState) => void): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener)
    }
  }

  private emit(patch: Partial<AvalonClientState>): void {
    if (this.destroyed) return
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners.slice()) listener(this.state)
  }

  private clearTimerRef(name: 'connectTimer' | 'reconnectTimer' | 'ackTimer' | 'probeTimer'): void {
    const id = this[name]
    if (id !== null) {
      this.timers.clearTimeout(id)
      this[name] = null
    }
  }

  private clearSocketTimers(): void {
    this.clearTimerRef('connectTimer')
    this.clearTimerRef('reconnectTimer')
    this.clearTimerRef('ackTimer')
    this.clearTimerRef('probeTimer')
  }

  private showError(message: string): void {
    if (!message || this.destroyed) return
    if (this.errorTimer !== null) {
      this.timers.clearTimeout(this.errorTimer)
      this.errorTimer = null
    }
    this.emit({ error: message })
    this.errorTimer = this.timers.setTimeout(() => {
      this.errorTimer = null
      this.emit({ error: null })
    }, 6000)
  }

  clearError(): void {
    if (this.errorTimer !== null) {
      this.timers.clearTimeout(this.errorTimer)
      this.errorTimer = null
    }
    this.emit({ error: null })
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.startHeartbeat()
    await this.restoreSession()
  }

  /** 从本地 Cookie 恢复会话（重启回座位 / 网络恢复手动重试）。 */
  async restoreSession(): Promise<void> {
    if (this.destroyed) return
    if (!this.cookie) this.cookie = await this.store.load()
    if (this.destroyed) return
    if (!this.cookie) {
      this.emit({ authChecked: true, hasStoredCookie: false, me: null, snap: null, roomCodeHint: '' })
      return
    }
    this.emit({ hasStoredCookie: true })
    const res = await this.api('GET', '/api/me')
    if (this.destroyed) return
    if (res.ok && isMe(res.body.user)) {
      const roomCode = typeof res.body.room_code === 'string' ? res.body.room_code : ''
      this.emit({ authChecked: true, me: res.body.user, roomCodeHint: roomCode })
      this.connectWS()
      return
    }
    if (res.status === 401) {
      await this.clearSession()
      this.emit({ authChecked: true, error: null })
      return
    }
    // 网络/5xx 不丢 Cookie：同时尝试 WS 恢复，UI 提供重试入口
    this.emit({ authChecked: true, hasStoredCookie: true })
    this.connectWS()
    this.showError(res.errorMessage || '暂时无法连接服务器，正在重试…')
  }

  private async api(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    data?: Record<string, unknown>,
  ): Promise<ApiResult> {
    const header: Record<string, string> = { 'content-type': 'application/json' }
    // 只放一个小写 cookie 键（同时写 Cookie/cookie 两个键会产生重复 Cookie 头）
    if (this.cookie) header.cookie = this.cookie
    try {
      const res = await this.httpFn({
        url: this.baseUrl + path,
        method,
        header,
        data,
        timeout: 15000,
      })
      const nextCookie = extractSessionCookie(res.header)
      if (nextCookie) {
        this.cookie = nextCookie
        try {
          await this.store.save(nextCookie)
        } catch {
          // 持久化失败不阻塞当前内存会话
        }
        this.emit({ hasStoredCookie: true })
      }
      const body = toRecord(res.data)
      const ok = res.statusCode >= 200 && res.statusCode < 300
      return {
        ok,
        status: res.statusCode,
        body,
        errorMessage: ok ? '' : extractErrorMessage(res.statusCode, res.data, '请求失败，请稍后重试'),
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : ''
      return { ok: false, status: 0, body: {}, errorMessage: networkErrorMessage(rawMsg) }
    }
  }

  /** 用户主动放弃本地会话（重新设置昵称进入）。 */
  async resetSession(): Promise<void> {
    if (this.destroyed) return
    await this.clearSession()
    this.emit({ authChecked: true, error: null })
  }

  private async expireSession(reason?: string): Promise<void> {
    await this.clearSession()
    this.showError(reason || '登录态已失效，请重新进入')
  }

  private async clearSession(): Promise<void> {
    this.cookie = null
    await this.store.clear()
    this.closeSocketNow()
    this.emit({
      hasStoredCookie: false,
      me: null,
      snap: null,
      connected: false,
      roomCodeHint: '',
    })
  }

  private closeSocketNow(): void {
    this.connSeq++
    this.clearSocketTimers()
    const old = this.sock
    this.sock = null
    this.wsPhase = 'idle'
    if (old) {
      try {
        old.close()
      } catch {
        // ignore
      }
    }
  }

  async enterSession(nickname: string, avatar: string): Promise<boolean> {
    const nick = nickname.trim()
    if (!nick) {
      this.showError('请输入昵称')
      return false
    }
    const res = await this.api('POST', '/api/session', { nickname: nick, avatar })
    if (this.destroyed) return false
    if (!res.ok || !isMe(res.body.user)) {
      this.showError(res.errorMessage || '进入失败')
      return false
    }
    const roomCode = typeof res.body.room_code === 'string' ? res.body.room_code : ''
    // 若服务端复用了旧 Cookie（无 Set-Cookie），this.cookie 仍是原值；若发了新 Cookie 则 api() 已更新
    this.closeSocketNow()
    this.emit({
      authChecked: true,
      hasStoredCookie: !!this.cookie,
      me: res.body.user,
      snap: null,
      roomCodeHint: roomCode,
      error: null,
    })
    this.connectWS()
    return true
  }

  async updateProfile(nickname: string, avatar: string): Promise<boolean> {
    const nick = nickname.trim()
    if (!nick) {
      this.showError('请输入昵称')
      return false
    }
    const res = await this.api('PATCH', '/api/me', { nickname: nick, avatar })
    if (this.destroyed) return false
    if (!res.ok || !isMe(res.body.user)) {
      if (res.status === 401) await this.expireSession(res.errorMessage)
      else this.showError(res.errorMessage || '保存失败')
      return false
    }
    this.emit({ me: res.body.user })
    return true
  }

  async createRoom(password: string): Promise<string | null> {
    const res = await this.api('POST', '/api/rooms', { password })
    if (this.destroyed) return null
    if (!res.ok || typeof res.body.code !== 'string') {
      if (res.status === 401) await this.expireSession(res.errorMessage)
      else this.showError(res.errorMessage || '建房失败')
      return null
    }
    this.pingNow()
    return res.body.code
  }

  async joinRoom(codeInput: string, password: string): Promise<string | null> {
    const code = codeInput.trim()
    if (!/^\d{4}$/.test(code)) {
      this.showError('请输入 4 位数字房间号')
      return null
    }
    const res = await this.api('POST', `/api/rooms/${code}/join`, { password })
    if (this.destroyed) return null
    if (!res.ok || typeof res.body.code !== 'string') {
      if (res.status === 401) await this.expireSession(res.errorMessage)
      else this.showError(res.errorMessage || '进房失败')
      return null
    }
    this.pingNow()
    return res.body.code
  }

  private pingNow(): void {
    if (this.wsPhase === 'open') {
      this.rawSend({ type: 'ping' })
    } else {
      this.connectWS()
    }
  }

  connectWS(force = false): void {
    if (this.destroyed || !this.cookie) return
    if (!force && this.sock && (this.wsPhase === 'open' || this.wsPhase === 'connecting')) return

    const seq = ++this.connSeq
    this.clearSocketTimers()
    const old = this.sock
    this.sock = null
    if (old) {
      try {
        old.close()
      } catch {
        // ignore
      }
    }
    this.wsPhase = 'connecting'
    this.emit({ connected: false })

    let sock: AvalonSocket
    try {
      sock = this.openSocketFn({
        url: this.wsUrl,
        header: { cookie: this.cookie },
      })
    } catch {
      this.wsPhase = 'idle'
      this.scheduleReconnect()
      return
    }
    this.sock = sock

    const isCurrent = () => !this.destroyed && seq === this.connSeq && this.sock === sock

    sock.onOpen(() => {
      if (!isCurrent()) return
      this.clearTimerRef('connectTimer')
      this.clearTimerRef('probeTimer')
      this.wsPhase = 'open'
      this.emit({ connected: true })
    })

    sock.onMessage((data) => {
      if (!isCurrent()) return
      this.clearTimerRef('ackTimer')
      this.clearTimerRef('probeTimer')
      const frame = parseServerFrame(data)
      if (!frame) return
      if (frame.type === 'error') {
        this.showError(frame.message)
        return
      }
      const snap = frame.snapshot
      this.emit({
        authChecked: true,
        snap,
        me: snap.me || this.state.me,
        roomCodeHint: snap.room ? snap.room.code : '',
      })
    })

    sock.onClose(() => {
      if (!isCurrent()) return
      this.clearSocketTimers()
      this.sock = null
      this.wsPhase = 'idle'
      this.emit({ connected: false })
      this.scheduleReconnect()
    })

    sock.onError(() => {
      // onClose 统一负责重连；若底层只报 error 未关连接，心跳/探测会超时换连接
    })

    this.connectTimer = this.timers.setTimeout(() => {
      this.connectTimer = null
      if (isCurrent() && this.wsPhase === 'connecting') this.connectWS(true)
    }, 10000)
  }

  private scheduleReconnect(): void {
    if (this.destroyed || !this.cookie) return
    this.clearTimerRef('reconnectTimer')
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null
      this.connectWS()
    }, 1200)
  }

  probe(timeoutMs: number): void {
    if (this.destroyed || !this.cookie) return
    if (!this.sock || this.wsPhase === 'idle') {
      this.connectWS(true)
      return
    }
    if (this.wsPhase === 'connecting') {
      this.clearTimerRef('probeTimer')
      return
    }
    const target = this.sock
    this.rawSend({ type: 'ping' })
    this.clearTimerRef('probeTimer')
    this.probeTimer = this.timers.setTimeout(() => {
      this.probeTimer = null
      if (!this.destroyed && this.sock === target) this.connectWS(true)
    }, timeoutMs)
  }

  onForeground(): void {
    if (this.destroyed || !this.cookie || !this.state.me) return
    this.probe(3000)
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return
    this.heartbeatTimer = this.timers.setInterval(() => {
      if (this.destroyed || !this.state.me) return
      if (this.wsPhase === 'open') this.probe(4000)
    }, 20000)
  }

  private rawSend(action: WsAction, onFail?: () => void): boolean {
    const target = this.sock
    if (!target || this.wsPhase !== 'open') return false
    try {
      target.send(JSON.stringify(action), onFail)
      return true
    } catch {
      return false
    }
  }

  /** 发送 WS 操作：未连接不发送；非 ping 5s 无回应只提示并重连同步，绝不自动重发。 */
  send(action: WsAction): boolean {
    if (this.destroyed || !this.sock || this.wsPhase !== 'open') {
      this.showError('连接尚未恢复，请稍候再试')
      return false
    }
    const onSendFail = () => {
      if (!this.destroyed) this.showError('消息发送失败，请检查网络后重试')
    }
    if (!this.rawSend(action, onSendFail)) {
      this.showError('连接尚未恢复，请稍候再试')
      this.connectWS(true)
      return false
    }
    if (action.type !== 'ping' && this.ackTimer === null) {
      const target = this.sock
      this.ackTimer = this.timers.setTimeout(() => {
        this.ackTimer = null
        if (this.destroyed || this.sock !== target) return
        this.showError('操作可能未送达，请检查网络后重试')
        this.connectWS(true)
      }, 5000)
    }
    return true
  }

  destroy(): void {
    if (this.destroyed) return
    this.closeSocketNow()
    if (this.heartbeatTimer !== null) {
      this.timers.clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.errorTimer !== null) {
      this.timers.clearTimeout(this.errorTimer)
      this.errorTimer = null
    }
    this.destroyed = true
    this.listeners = []
  }
}
