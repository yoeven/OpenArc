import { net, type Session } from 'electron'
import { pushNetworkReady, watchPushNetwork } from './pushNetwork'

// Autopush's desktop WebSocket protocol, one connection per persistent profile.
// https://github.com/mozilla-services/autopush-rs/blob/main/autoconnect/autoconnect-common/src/protocol.rs
type DeliveryCode = 100 | 101 | 102
type Message = Record<string, unknown>
type Delivery = {
  id: string
  channelID: string
  version: string
  generation: number
  headers: Record<string, string>
  data?: string
}
type Request = {
  message: Message
  timer: NodeJS.Timeout
  retry?: NodeJS.Timeout
  failures?: number
  resolve?: (endpoint: string) => void
  reject?: (error: Error) => void
}

const channelId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const maxActive = 32
const maxWaiting = 128
const isObject = (value: unknown): value is Message => !!value && typeof value === 'object' && !Array.isArray(value)
const isHeaders = (value: unknown): value is Record<string, string> => isObject(value) && Object.values(value).every(v => typeof v === 'string')
const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)

export class PushTransport {
  private socket?: Electron.WebSocket
  private unwatch?: () => void
  private closed = false
  private ready = false
  private generation = 0
  private attempts = 0
  private retry?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private draining?: { timer: NodeJS.Timeout; done(): void }
  private requests = new Map<string, Request>()
  private waiting = new Map<string, Delivery>()
  private dispatching = false
  private saturated = false
  private deliveries = new Map<string, { generation: number, timer: NodeJS.Timeout }>()
  private activeChannels = new Set<string>()
  private recent = new Map<string, DeliveryCode>()

  constructor(
    private url: string,
    private uaid: string | undefined,
    private onIdentity: (uaid: string, changed: boolean) => void,
    private deliver: (channel: string, data: string | undefined, headers: Record<string, string>) => Promise<DeliveryCode>,
    private session: Session
  ) {
    const relay = new URL(url)
    if (relay.username || relay.password || relay.hash || (relay.protocol !== 'wss:' && !(relay.protocol === 'ws:' && loopback(relay)))) throw Error('Invalid push relay')
  }

  start(): void {
    if (this.closed || this.socket || this.retry || this.saturated) return
    this.unwatch ??= watchPushNetwork(this.session, ready => ready ? this.start() : this.disconnect())
    if (!pushNetworkReady(this.session)) return
    try {
      // Chromium applies the profile's proxy and DNS policy. Never attach site cookies to the relay.
      const ws = this.socket = new net.WebSocket(this.url, { session: this.session, useSessionCookies: false })
      this.watchdog = setTimeout(() => this.disconnect(), 15000).unref()
      ws.onopen = () => this.send({ messageType: 'hello', use_webpush: true, uaid: this.uaid })
      ws.onmessage = (event: MessageEvent) => {
        try {
          if (typeof event.data !== 'string' || event.data.length > 16384) return this.disconnect()
          const message: unknown = JSON.parse(event.data)
          if (!isObject(message)) return this.disconnect()
          this.receive(message)
        } catch {
          this.disconnect()
        }
      }
      ws.onerror = () => this.disconnect()
      ws.onclose = (event: CloseEvent) => this.disconnect(event.code === 4774)
    } catch {
      this.disconnect()
    }
  }

  register(channel: string, applicationServerKey: string): Promise<string> {
    if (this.closed || this.draining || !channelId.test(channel) || !/^[A-Za-z0-9_-]{87}=?$/.test(applicationServerKey) || this.requests.has(channel) || this.requests.size >= 64) return Promise.reject(Error('Push registration unavailable'))
    // The relay binds this subscription to the application's VAPID key, using padded base64url.
    const key = applicationServerKey.padEnd(Math.ceil(applicationServerKey.length / 4) * 4, '=')
    return new Promise((resolve, reject) => {
      const message = { messageType: 'register', channelID: channel, key }
      const timer = setTimeout(() => this.unregister(channel), 30000).unref()
      this.requests.set(channel, { message, timer, resolve, reject })
      if (this.ready) this.send(message)
      else this.start()
    })
  }

  unregister(channel: string): void {
    if (this.closed || this.draining || !channelId.test(channel)) return
    const request = this.requests.get(channel)
    if (request) {
      if (request.message.messageType === 'unregister') return
      clearTimeout(request.timer)
      clearTimeout(request.retry)
      request.reject?.(Error('Push registration cancelled'))
      this.requests.delete(channel)
    }
    if (!this.uaid) return
    for (const [id, item] of this.waiting) {
      if (item.channelID !== channel) continue
      this.waiting.delete(id)
      this.ack(item, 102)
    }
    if (this.waiting.size < maxWaiting) this.saturated = false
    const message = { messageType: 'unregister', channelID: channel, code: 200 }
    if (this.requests.size < 256) {
      const timer = setTimeout(() => this.complete(channel), 30000).unref()
      this.requests.set(channel, { message, timer })
    }
    if (this.ready) this.send(message)
    else this.start()
  }

  // After the final unsubscribe, keep only a short opportunity to receive the
  // relay's reply or resend removals on reconnect. No new channels use this UAID.
  drain(done: () => void): void {
    if (this.draining) return
    if (this.closed || !this.uaid || !this.requests.size) {
      this.close()
      return done()
    }
    this.draining = { timer: setTimeout(() => this.close(), 5000).unref(), done }
    this.cancelDeliveries()
    this.start()
  }

  close(): void {
    const draining = this.draining
    this.draining = undefined
    clearTimeout(draining?.timer)
    this.closed = true
    this.disconnect()
    this.resetIdentity()
    draining?.done()
  }

  private complete(channel: string): void {
    const request = this.requests.get(channel)
    if (!request) return
    clearTimeout(request.timer)
    clearTimeout(request.retry)
    this.requests.delete(channel)
    if (this.draining && !this.requests.size) this.close()
  }

  private cancelRequests(): void {
    for (const request of this.requests.values()) {
      clearTimeout(request.timer)
      clearTimeout(request.retry)
      request.reject?.(Error('Push session ended'))
    }
    this.requests.clear()
  }

  private resetIdentity(): void {
    this.cancelRequests()
    this.cancelDeliveries()
  }

  private cancelDeliveries(): void {
    this.waiting.clear()
    this.saturated = false
    for (const { timer } of this.deliveries.values()) clearTimeout(timer)
    this.deliveries.clear()
    this.activeChannels.clear()
    this.recent.clear()
  }

  private disconnect(backoff = false): void {
    if (backoff && this.draining) return this.close()
    clearTimeout(this.watchdog)
    clearTimeout(this.retry)
    this.retry = undefined
    this.ready = false
    const ws = this.socket
    this.socket = undefined
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      ws.close()
    }
    // Server close code 4774 asks the client to wait for the next explicit request.
    if (this.closed || backoff) {
      this.unwatch?.()
      this.unwatch = undefined
      return this.cancelRequests()
    }
    if (!pushNetworkReady(this.session)) return
    const delay = (0.5 + Math.random() / 2) * Math.min(120000, 2000 * 2 ** this.attempts++)
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.start()
    }, delay).unref()
  }

  private send(message: Message): void {
    try {
      if (!this.socket || this.socket.readyState !== net.WebSocket.OPEN || this.socket.bufferedAmount > 65536) return this.disconnect()
      this.socket.send(JSON.stringify(message))
    } catch {
      this.disconnect()
    }
  }

  private receive(message: Message): void {
    const { messageType, uaid, status, channelID, pushEndpoint } = message
    if (!this.ready) {
      if (messageType !== 'hello' || status !== 200 || message.use_webpush !== true || typeof uaid !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(uaid)) return this.disconnect()
      const changed = !!this.uaid && this.uaid !== uaid
      if (changed && this.draining) return this.close()
      if (changed) this.resetIdentity()
      this.uaid = uaid
      try {
        this.onIdentity(uaid, changed)
      } catch {
        return this.close()
      }
      if (this.closed) return
      this.ready = true
      this.generation++
      for (const request of this.requests.values()) {
        if (request.retry) continue
        this.send(request.message)
        if (!this.ready) return
      }
    } else if (messageType === 'hello') {
      return this.disconnect()
    } else {
      this.attempts = 0
    }
    clearTimeout(this.watchdog)
    this.watchdog = setTimeout(() => {
      this.watchdog = setTimeout(() => this.disconnect(), 15000).unref()
      this.send({})
    }, 180000).unref()
    if (typeof channelID !== 'string' || !channelId.test(channelID)) {
      if (messageType === 'notification') this.disconnect()
      return
    }
    if (messageType === 'notification') {
      if (!this.draining) this.notify(channelID, message)
      return
    }
    const request = this.requests.get(channelID)
    if (!request || request.message.messageType !== messageType) return
    // Reuse the same channel and sender binding within the original registration deadline.
    const transient = messageType === 'register' && (status === 500 || status === 502 || status === 503 || status === 504)
    if (transient || (messageType === 'unregister' && typeof status === 'number' && status >= 500 && status < 600)) {
      if (request.retry) return
      const failures = request.failures ?? 0
      if (failures < 2) {
        request.failures = failures + 1
        request.retry = setTimeout(() => {
          request.retry = undefined
          if (this.ready) this.send(request.message)
        }, failures === 0 ? 500 : 1500).unref()
        return
      }
    }
    this.complete(channelID)
    if (messageType !== 'register') return
    const endpoint = typeof pushEndpoint === 'string' && pushEndpoint.length <= 4096 ? URL.parse(pushEndpoint) : null
    if (status !== 200 || !endpoint || endpoint.username || endpoint.password || endpoint.hash ||
      (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && this.url.startsWith('ws:') && loopback(endpoint)))) {
      request.reject?.(Error('Push registration failed'))
      if (status === 200) this.unregister(channelID)
      return
    }
    request.resolve?.(endpoint.href)
  }

  private ack({ channelID, version, generation }: Pick<Delivery, 'channelID' | 'version' | 'generation'>, code: DeliveryCode): void {
    if (this.ready && generation === this.generation) this.send({ messageType: 'ack', updates: [{ channelID, version, code }] })
  }

  private notify(channelID: string, { version, headers = {}, data }: Message): void {
    if (typeof version !== 'string' || !version || version.length > 1024) return this.disconnect()
    const id = channelID + ':' + version
    // A replay while delivery is pending belongs to the new connection. Do not
    // ACK a previous socket's message on reconnect unless the relay resent it.
    const pending = this.deliveries.get(id) ?? this.waiting.get(id)
    if (pending) {
      pending.generation = this.generation
      return
    }
    const item = { id, channelID, version, generation: this.generation }
    const seen = this.recent.get(id)
    if (seen) return this.ack(item, seen)
    if (!isHeaders(headers) || (data !== undefined && typeof data !== 'string')) return this.ack(item, 101)
    if (this.requests.has(channelID)) return this.ack(item, 102)
    // Every ACK retires the message at Autopush, including code 102. Shed
    // excess load by disconnecting so TTL-backed messages can be replayed.
    if (this.waiting.size >= maxWaiting) {
      this.saturated = true
      return this.disconnect()
    }
    this.waiting.set(id, { ...item, headers, data })
    this.dispatch()
  }

  private dispatch(): void {
    if (this.dispatching || this.closed || this.draining) return
    this.dispatching = true
    try {
      // Each channel belongs to one worker registration. Finish its visibility
      // check before delivering its next message, without blocking other sites.
      for (const item of this.waiting.values()) {
        if (this.deliveries.size >= maxActive) break
        if (this.activeChannels.has(item.channelID)) continue
        this.waiting.delete(item.id)
        this.beginDelivery(item)
      }
    } finally {
      this.dispatching = false
    }
    if (this.saturated && this.waiting.size < maxWaiting) {
      this.saturated = false
      this.start()
    }
  }

  private beginDelivery({ id, channelID, version, generation, data, headers }: Delivery): void {
    const finish = (code: DeliveryCode) => {
      if (this.deliveries.get(id) !== delivery) return
      clearTimeout(delivery.timer)
      this.deliveries.delete(id)
      this.activeChannels.delete(channelID)
      this.recent.set(id, code)
      if (this.recent.size > 256) this.recent.delete(this.recent.keys().next().value!)
      this.ack({ channelID, version, generation: delivery.generation }, code)
      this.dispatch()
    }
    const delivery = { generation, timer: setTimeout(() => finish(102), 45000).unref() }
    this.deliveries.set(id, delivery)
    this.activeChannels.add(channelID)
    try {
      void this.deliver(channelID, data, headers).then(finish, () => finish(102))
    } catch {
      finish(102)
    }
  }
}
