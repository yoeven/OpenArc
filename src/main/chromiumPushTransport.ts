import type { Session } from 'electron'
import type { TLSSocket } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import { pushNetworkReady, watchPushNetwork } from './pushNetwork'
import { messagingSocket, post, PushResponseError } from './chromiumPushNetwork'
import {
  acknowledge, checkin, Frames, heartbeat, login, notification, readCheckin, readLogin, readRegistration,
  registration, removalConfirmed, subtype, type Binding
} from './chromiumPushProtocol'

type Ticket = {
  binding: Binding
  remove: boolean
  submitted: boolean
  running?: AbortSignal
  timer: NodeJS.Timeout
  resolve?(value: string): void
  reject?(reason: Error): void
}
type Stream = {
  socket: TLSSocket
  signal: AbortSignal
  count: number
  pending: Set<number>
  interval: number
  ready: boolean
  since: number
}
const checkinInterval = 2 * 24 * 60 * 60 * 1000
// Like Chromium, a login that is dropped straight away counts as another failed attempt.
const stableAfter = 10000
const version = process.versions.chrome

// A private connection per regular profile with one Instance ID per worker
// registration. Its only persistent state lives in the encrypted subscription ledger.
export class ChromiumPushTransport {
  private readonly bindings = new Map<string, Binding>()
  private readonly byApp = new Map<string, Binding>()
  private readonly requests = new Map<string, Ticket>()
  private readonly recent = new Set<string>()
  private readonly pending = new Map<string, Promise<void>>()
  private readonly queues = new Map<string, Promise<void>>()
  private unwatch?: () => void
  private connection?: AbortController
  private stream?: Stream
  private retry?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private refresh?: NodeJS.Timeout
  private draining?: { timer: NodeJS.Timeout; done(): void }
  private closed = false
  private attempts = 0
  private renewAt = 0

  constructor(
    private identity: string | undefined,
    private onIdentity: (identity: string, changed: boolean) => void,
    private deliver: (channel: string, data: string | undefined, headers: Record<string, string>) => Promise<number>,
    private session: Session,
    saved: Binding[]
  ) {
    for (const binding of saved) this.bind(binding)
  }

  private bind(binding: Binding) {
    const app = subtype(binding.origin, binding.channel)
    if (this.byApp.has(app)) throw Error('Duplicate push binding')
    this.byApp.set(app, binding)
    this.bindings.set(binding.channel, binding)
  }

  start(): void {
    if (this.closed || this.connection || this.retry) return
    this.unwatch ??= watchPushNetwork(this.session, ready => ready ? this.start() : this.disconnect())
    if (!pushNetworkReady(this.session)) return
    const attempt = this.connection = new AbortController()
    void this.open(attempt.signal).catch(() => {
      if (!attempt.signal.aborted) this.disconnect()
    })
  }

  private async checkDevice(signal: AbortSignal) {
    const current = this.identity
    let response: Buffer
    try {
      response = await post(this.session, version, signal, checkin(version, current))
    } catch (error) {
      if (!signal.aborted && current && error instanceof PushResponseError && error.status === 401) {
        this.onIdentity('', true)
        this.close()
      }
      throw error
    }
    signal.throwIfAborted()
    const identity = readCheckin(response)
    this.identity = identity
    this.renewAt = Date.now() + checkinInterval
    this.onIdentity(identity, !!current && current !== identity)
    signal.throwIfAborted()
    // A newly issued ID can briefly be unknown to both registration and messaging.
    if (!current) await delay(2000, undefined, { signal })
  }

  private async open(signal: AbortSignal) {
    if (!this.identity || Date.now() >= this.renewAt) await this.checkDevice(signal)
    signal.throwIfAborted()
    if (!this.identity) throw Error('No browser identity')
    for (const request of this.requests.values()) if (request.remove) this.sendRequest(request)
    if (this.draining) return
    const refresh = () => {
      this.refresh = setTimeout(() => {
        if (!signal.aborted) void this.checkDevice(signal).then(() => {
          if (!signal.aborted) refresh()
        }).catch(() => {
          if (!signal.aborted) this.disconnect()
        })
      }, Math.max(1, this.renewAt - Date.now())).unref()
    }
    refresh()
    const socket = await messagingSocket(this.session, signal)
    if (signal.aborted) return void socket.destroy()
    const stream: Stream = this.stream = { socket, signal, count: 0, pending: new Set(), ready: false, interval: 0, since: 0 }
    const frames = new Frames()
    const lost = () => {
      if (!signal.aborted) this.disconnect()
    }
    socket.once('error', lost)
    socket.once('close', lost)
    socket.on('data', (bytes: Buffer) => {
      try {
        for (const { tag, body } of frames.read(bytes)) {
          if (signal.aborted) break
          this.receive(stream, tag, body)
        }
      } catch {
        lost()
      }
    })
    this.watchdog = setTimeout(lost, 12000).unref()
    this.write(stream, login(this.identity, version, [...this.recent].slice(-20)))
  }

  private disconnect() {
    const stream = this.stream
    if (stream?.ready && Date.now() - stream.since >= stableAfter) this.attempts = 0
    this.stream = undefined
    this.connection?.abort()
    this.connection = undefined
    stream?.socket.destroy()
    clearTimeout(this.watchdog)
    clearTimeout(this.refresh)
    clearTimeout(this.retry)
    this.retry = undefined
    if (this.closed || !pushNetworkReady(this.session)) return
    const ms = (0.75 + Math.random() / 4) * Math.min(120000, 2000 * 2 ** this.attempts++)
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.start()
    }, ms).unref()
  }

  register(channel: string, key: string, origin: string, instance: string): Promise<string> {
    if (this.closed || this.draining || this.requests.size >= 64 || this.requests.has(channel) || this.bindings.has(channel)) {
      return Promise.reject(Error('Push registration unavailable'))
    }
    return new Promise((resolve, reject) => {
      const ticket: Ticket = {
        binding: { channel, key, origin, instance }, remove: false, submitted: false, resolve, reject,
        timer: setTimeout(() => this.unregister(channel), 30000).unref()
      }
      this.requests.set(channel, ticket)
      this.start()
      this.sendRequest(ticket)
    })
  }

  unregister(channel: string): void {
    if (this.closed || this.draining) return
    const request = this.requests.get(channel)
    if (request?.remove) return
    const binding = request?.binding ?? this.bindings.get(channel)
    if (!binding) return
    this.bindings.delete(channel)
    this.byApp.delete(subtype(binding.origin, channel))
    if (request) {
      request.reject?.(Error('Push registration cancelled'))
      request.reject = request.resolve = undefined
      clearTimeout(request.timer)
      if (!request.submitted) return this.complete(request)
    }
    const timer = setTimeout(() => this.complete(ticket), 15000).unref()
    const ticket = request ?? { binding, remove: true, submitted: true, timer }
    ticket.timer = timer
    ticket.remove = true
    this.requests.set(channel, ticket)
    this.start()
    this.sendRequest(ticket)
  }

  private complete(ticket: Ticket) {
    clearTimeout(ticket.timer)
    if (this.requests.get(ticket.binding.channel) !== ticket) return
    this.requests.delete(ticket.binding.channel)
    if (this.draining && !this.requests.size) this.close()
  }

  private sendRequest(ticket: Ticket) {
    const signal = this.connection?.signal
    if (!signal || signal.aborted || !this.identity || ticket.running === signal || (!ticket.remove && !this.stream?.ready)) return
    ticket.running = signal
    const remove = ticket.remove
    const valid = () => !signal.aborted && this.requests.get(ticket.binding.channel) === ticket
    const run = async () => {
      const { body, authorization } = registration(this.identity!, version, ticket.binding, remove)
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await delay(attempt === 1 ? 1000 : 3000, undefined, { signal })
        if (!valid() || ticket.remove !== remove) return
        ticket.submitted = true
        let response: Buffer
        try {
          response = await post(this.session, version, signal, body, authorization)
        } catch (error) {
          if (attempt < 2 && error instanceof PushResponseError && error.status >= 500) continue
          throw error
        }
        if (!valid() || ticket.remove !== remove) return
        if (remove && removalConfirmed(response)) return
        if (/^Error=(PHONE_REGISTRATION_ERROR|INTERNAL_SERVER_ERROR)\s*$/.test(response.toString())) continue
        if (remove) throw Error('Unconfirmed removal')
        const endpoint = readRegistration(response)
        this.bind(ticket.binding)
        ticket.resolve?.(endpoint)
        return
      }
      throw Error('Registration timed out')
    }
    void run().catch(() => {
      if (valid()) ticket.reject?.(Error('Browser push registration failed'))
    }).finally(() => {
      if (!valid()) return
      ticket.running = undefined
      // Cancellation during a register must delete the binding *after* that POST.
      if (ticket.remove !== remove) this.sendRequest(ticket)
      else this.complete(ticket)
    })
  }

  drain(done: () => void) {
    if (this.closed || !this.identity || !this.requests.size) {
      this.close()
      return done()
    }
    this.draining = { timer: setTimeout(() => this.close(), 5000).unref(), done }
    this.start()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.unwatch?.()
    this.disconnect()
    this.identity = undefined
    const draining = this.draining
    this.draining = undefined
    clearTimeout(draining?.timer)
    for (const request of this.requests.values()) {
      request.reject?.(Error('Push session ended'))
      this.complete(request)
    }
    this.bindings.clear()
    this.byApp.clear()
    this.recent.clear()
    this.queues.clear()
    this.pending.clear()
    draining?.done()
  }

  private write(stream: Stream, bytes: Buffer) {
    if (stream.signal.aborted) return
    if (stream.socket.destroyed || stream.socket.writableLength > 65536) return this.disconnect()
    try {
      stream.socket.write(bytes)
    } catch {
      this.disconnect()
    }
  }

  private received(stream: Stream) {
    return stream.pending.size ? Math.min(...stream.pending) - 1 : stream.count
  }

  private receive(stream: Stream, tag: number, body: Buffer) {
    const sequence = ++stream.count
    if (!stream.ready) {
      if (tag !== 3) return this.disconnect()
      try {
        stream.interval = readLogin(body)
      } catch {
        this.renewAt = 0
        return this.disconnect()
      }
      stream.ready = true
      stream.since = Date.now()
      for (const request of this.requests.values()) this.sendRequest(request)
    } else if (tag === 3 || tag === 4 || tag === 10) return this.disconnect()
    clearTimeout(this.watchdog)
    this.watchdog = setTimeout(() => {
      this.watchdog = setTimeout(() => this.disconnect(), 15000).unref()
      this.write(stream, heartbeat(this.received(stream), false))
    }, stream.interval).unref()
    if (tag === 0) return this.write(stream, heartbeat(this.received(stream), true))
    if (tag !== 8) return

    const ack = () => this.write(stream, acknowledge(this.received(stream)))
    let packet
    try {
      packet = notification(body, this.byApp)
    } catch {
      // An invalid payload must not tear down delivery for other sites.
      return ack()
    }
    if (!packet || this.draining || this.recent.has(packet.id)) return ack()
    if (stream.pending.size >= 128 || this.pending.size >= 128) return this.disconnect()
    stream.pending.add(sequence)
    let task = this.pending.get(packet.id)
    if (!task) {
      const { binding, id, data, headers } = packet
      const previous = this.queues.get(binding.channel) ?? Promise.resolve()
      task = previous.then(async () => {
        if (this.bindings.get(binding.channel) !== binding) return
        await this.deliver(binding.channel, data, headers)
      }).catch(() => {}).finally(() => {
        this.pending.delete(id)
        if (this.queues.get(binding.channel) === task) this.queues.delete(binding.channel)
        if (this.closed) return
        this.recent.add(id)
        if (this.recent.size > 256) this.recent.delete(this.recent.values().next().value!)
      })
      this.queues.set(binding.channel, task)
      this.pending.set(id, task)
    }
    void task.then(() => {
      stream.pending.delete(sequence)
      if (!stream.signal.aborted) ack()
    })
  }
}
