import { app, safeStorage, type Session } from 'electron'
import { createECDH, ECDH, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { decrypt } from 'http_ece'
import type { NotificationReply, PublicSubscription, WorkerDelivery, WorkerRequest } from '@shared/webPush'
import { isolatedTestVault } from './vaultIsolation'
import { PushTransport } from './webPushTransport'
import { ChromiumPushTransport } from './chromiumPushTransport'
import { instanceID, subtype, validEndpoint, validIdentity, validInstance } from './chromiumPushProtocol'

type Provider = { relay: string; origin: string; google?: true }
type Receiver = PushTransport | ChromiumPushTransport
declare const __OPENARC_PUSH__: Provider | null

type Entry = { scope: string; channel: string; subscription: PublicSubscription; receiver: ECDH; instance?: string }
type Stored = Omit<Entry, 'receiver'> & { receiver: string }
type Ledger = Provider & { version: 1; profile: string; identity: string; entries: Stored[] }
type Pending = { key: string; channel: string; result: Promise<NotificationReply> }
const limit = 256
const maxBytes = 4 * 1024 * 1024

function provider(): Provider | null {
  if (!isolatedTestVault) return __OPENARC_PUSH__
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop') return null
  if (process.env.OA_TEST_PUSH_ROUTE === 'google' && !process.env.OA_TEST_PUSH_URL && __OPENARC_PUSH__?.google) return __OPENARC_PUSH__
  const relay = URL.parse(process.env.OA_TEST_PUSH_URL ?? '')
  if (!relay || relay.protocol !== 'ws:' || relay.hostname !== '127.0.0.1' || !Number(relay.port) || relay.username || relay.password || relay.search || relay.hash) return null
  return { relay: relay.href, origin: 'http://' + relay.host }
}

// Packaged test profiles intentionally have no network provider, even in a service-enabled build.
export const webPushBuiltIn = !!__OPENARC_PUSH__

export function webPushConfigured(): boolean {
  return !!provider()
}

function scopeOrigin(scope: string): string | undefined {
  if (typeof scope !== 'string' || scope.length > 8192) return
  const url = URL.parse(scope)
  if (!url || url.href !== scope || url.username || url.password || scope.includes('#')) return
  if (url.protocol === 'https:' || (url.protocol === 'http:' && /^(?:(?:.*\.)?localhost\.?|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname))) return url.origin
}

function validKey(key: string): boolean {
  if (typeof key !== 'string' || !/^[\w-]{87}$/.test(key)) return false
  try {
    const bytes = Buffer.from(key, 'base64url')
    return bytes[0] === 4 && ECDH.convertKey(bytes, 'prime256v1', undefined, 'base64url', 'uncompressed') === key
  } catch {
    return false
  }
}

function endpointMatches(value: string, provider: Provider): boolean {
  const url = typeof value === 'string' && value.length <= 4096 && URL.parse(value)
  return !!url && /^https?:$/.test(url.protocol) && url.origin === provider.origin && value === url.href && !url.username && !url.password && !value.includes('#') &&
    (!provider.google || validEndpoint(value))
}

function payload(entry: Entry, data: string, headers: Record<string, string>): string {
  if (!data || data.length > 16384 || !/^[\w-]+={0,2}$/.test(data)) throw Error()
  const bytes = Buffer.from(data, 'base64url')
  if (bytes.toString('base64url') !== data.replace(/=+$/, '')) throw Error()
  const keys = { privateKey: entry.receiver, authSecret: Buffer.from(entry.subscription.auth, 'base64url') }
  if (headers.encoding === 'aes128gcm') {
    // RFC 8291 requires a single record and an uncompressed P-256 sender key.
    if (bytes.length < 103 || bytes[20] !== 65 || bytes[21] !== 4 || bytes.readUInt32BE(16) <= bytes.length - 86) throw Error()
    return decrypt(bytes, { ...keys, version: 'aes128gcm' }).toString('base64')
  }
  if (headers.encoding !== 'aesgcm') throw Error()
  const params = (s: string) => new URLSearchParams(s.replaceAll('"', '').split(';').map(p => p.trim()).join('&'))
  const enc = params(headers.encryption)
  const dh = headers.crypto_key.split(',').map(p => params(p.trim())).find(p => p.has('dh') && p.get('keyid') === enc.get('keyid'))?.get('dh')
  const salt = enc.get('salt')
  const rs = Number(enc.get('rs') ?? '4096')
  if (!dh || !validKey(dh.replace(/=+$/, '')) || !salt || !/^[\w-]{22}(?:==)?$/.test(salt) || !Number.isSafeInteger(rs) || rs < 18 || rs > 0xffffffff) throw Error()
  return decrypt(bytes, { ...keys, version: 'aesgcm', dh, salt, rs }).toString('base64')
}

/** One registry per persistent profile. Only public subscription fields cross the worker bridge. */
export class PushSubscriptions {
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, Pending>()
  private readonly deliveries = new Map<AbortController, string>()
  private transport?: Receiver
  private retiring?: Receiver
  private service?: Provider
  private identity?: string
  private stopped = false
  private started = false
  private unavailable = false
  private differentProvider = false
  private readonly unsavedRemovals = new Map<string, string>()

  constructor(
    private file: string,
    private permission: (origin: string, siteOnly?: boolean) => PermissionState,
    private dispatch: (scope: string, event: WorkerDelivery, signal?: AbortSignal) => Promise<boolean>,
    private session: Session
  ) {}

  start(): void {
    if (this.started || this.stopped) return
    this.load()
    if (!this.service || this.unavailable) return
    this.started = true
    this.clear(scope => this.permission(new URL(scope).origin, true) !== 'granted', 'refresh')
    if (this.entries.size) this.connect(this.service).start()
  }

  private readLedger(): Ledger | undefined {
    const folder = lstatSync(dirname(this.file), { throwIfNoEntry: false })
    if (!folder) return
    if (!folder.isDirectory()) throw Error()
    const info = lstatSync(this.file, { throwIfNoEntry: false })
    if (!info) return
    if (!info.isFile() || info.size > maxBytes || !safeStorage.isEncryptionAvailable()) throw Error()
    const state: Ledger = JSON.parse(safeStorage.decryptString(readFileSync(this.file)))
    if (state.version !== 1 || state.profile !== basename(dirname(this.file)) || !Array.isArray(state.entries) || state.entries.length > limit ||
      typeof state.identity !== 'string' || !/^[\w-]{1,128}$/.test(state.identity) || state.entries.some(entry => !scopeOrigin(entry.scope))) throw Error()
    return state
  }

  // Clearing browsing data can precede the asynchronous macOS permission check.
  // Read the store in that case without starting a connection.
  private load(): void {
    if (this.stopped || this.service) return
    const service = provider()
    if (!service) return
    this.service = service
    try {
      const state = this.readLedger()
      if (!state) return
      this.differentProvider = state.relay !== service.relay || state.origin !== service.origin || state.google !== service.google
      if (this.differentProvider) return
      if (service.google && !validIdentity(state.identity)) throw Error()
      this.identity = state.identity
      const channels = new Set<string>()
      const endpoints = new Set<string>()
      const apps = new Set<string>()
      for (const { scope, channel, subscription, receiver, instance } of state.entries) {
        const { endpoint, key, p256dh, auth } = subscription
        if (this.entries.has(scope) || typeof channel !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(channel) || channels.has(channel) ||
          !endpointMatches(endpoint, service) || endpoints.has(endpoint) || !validKey(key) || typeof auth !== 'string' || !/^[\w-]{22}$/.test(auth) ||
          typeof receiver !== 'string' || receiver.length > 43) throw Error()
        if (service.google) {
          const appId = subtype(new URL(scope).origin, channel)
          if (apps.has(appId) || !validInstance(instance)) throw Error()
          apps.add(appId)
        }
        channels.add(channel)
        endpoints.add(endpoint)
        const pair = createECDH('prime256v1')
        pair.setPrivateKey(receiver, 'base64url')
        if (pair.getPublicKey('base64url') !== p256dh) throw Error()
        this.entries.set(scope, { scope, channel, subscription: { endpoint, key, p256dh, auth }, receiver: pair, instance })
      }
    } catch {
      this.entries.clear()
      this.identity = undefined
      this.unavailable = true
    }
  }

  get needsRetry(): boolean {
    return this.unavailable || this.unsavedRemovals.size > 0
  }

  scopes(): string[] {
    this.load()
    return [...this.entries.keys(), ...this.pending.keys()]
  }

  private writeLedger(state?: Ledger): void {
    const folder = dirname(this.file)
    if (state?.entries.length) mkdirSync(folder, { recursive: true })
    const directory = lstatSync(folder, { throwIfNoEntry: false })
    if (!directory) return
    if (!directory.isDirectory()) throw Error()
    if (!state?.entries.length) {
      const info = lstatSync(this.file, { throwIfNoEntry: false })
      if (info && !info.isFile()) throw Error()
      return rmSync(this.file, { force: true })
    }
    if (!safeStorage.isEncryptionAvailable()) throw Error()
    const bytes = safeStorage.encryptString(JSON.stringify(state))
    if (!bytes.length || bytes.length > maxBytes) throw Error()
    const temp = this.file + '.' + randomUUID()
    try {
      writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 })
      renameSync(temp, this.file)
    } finally {
      rmSync(temp, { force: true })
    }
  }

  private save(): void {
    if (this.entries.size) {
      if (!this.identity || !this.service) throw Error()
      const entries = [...this.entries.values()].map(({ receiver, ...record }) => ({ ...record, receiver: receiver.getPrivateKey('base64url') }))
      this.writeLedger({ version: 1, profile: basename(dirname(this.file)), ...this.service, identity: this.identity, entries })
    } else this.writeLedger()
    this.differentProvider = false
    this.unsavedRemovals.clear()
  }

  private connect(service: Provider): Receiver {
    if (!this.transport) {
      const onIdentity = (id: string, changed: boolean) => {
        if (this.transport !== client) return
        this.identity = id
        if (!changed) return
        // A changed browser identity invalidates every old endpoint.
        const previous = [...this.entries.values()]
        this.retiring?.close()
        this.transport = undefined
        client.close()
        this.clear(() => true, 'refresh')
        for (const { scope, subscription } of previous) {
          if (this.permission(new URL(scope).origin) === 'granted') {
            void this.dispatch(scope, { type: 'pushsubscriptionchange', oldSubscription: subscription }).catch(() => false)
          }
        }
      }
      const deliver = async (channel: string, data: string | undefined, headers: Record<string, string>): Promise<100 | 101 | 102> => {
        if (this.transport !== client) return 102
        const entry = [...this.entries.values()].find(item => item.channel === channel)
        if (!entry || this.permission(new URL(entry.scope).origin) !== 'granted') return 102
        if (data === undefined && headers?.encoding) return 101
        let event: WorkerDelivery
        try {
          event = data === undefined ? { type: 'push' } : { type: 'push', payload: payload(entry, data, headers) }
        } catch {
          return 101
        }
        const controller = new AbortController()
        this.deliveries.set(controller, entry.scope)
        try {
          const success = await this.dispatch(entry.scope, event, controller.signal)
          return success && this.entries.get(entry.scope) === entry && this.permission(new URL(entry.scope).origin) === 'granted' ? 100 : 102
        } finally {
          this.deliveries.delete(controller)
        }
      }
      const client: Receiver = service.google
        ? new ChromiumPushTransport(this.identity, onIdentity, deliver, this.session, [...this.entries.values()].map(entry => ({
          channel: entry.channel, key: entry.subscription.key, origin: new URL(entry.scope).origin, instance: entry.instance!
        })))
        : new PushTransport(service.relay, this.identity, onIdentity, deliver, this.session)
      this.transport = client
    }
    return this.transport
  }

  async request(scope: string, request: WorkerRequest): Promise<NotificationReply> {
    const origin = scopeOrigin(scope)
    if (this.stopped || !origin || request.scope !== scope) return { error: 'InvalidStateError' }
    if (request.op === 'canSubscribe') {
      if (!validKey(request.key)) return { error: 'InvalidAccessError' }
      return provider() ? {} : { error: 'NotSupportedError' }
    }
    if (this.permission(origin) !== 'granted') {
      if (request.op === 'get') return {}
      return request.op === 'unsubscribe' ? { success: false } : { error: 'NotAllowedError' }
    }
    this.start()
    const current = this.entries.get(scope)?.subscription
    if (current && request.op !== 'unsubscribe') this.transport?.start()
    if (request.op === 'get') return current ? { subscription: current } : {}
    if (request.op === 'unsubscribe') {
      if (!request.endpoint || (current?.endpoint ?? this.unsavedRemovals.get(scope)) !== request.endpoint) return { success: false }
      // Retrying a failed write must leave a pending replacement for this scope alone.
      const cleared = current ? this.clear(s => s === scope) : this.clear(() => false)
      return cleared ? { success: true } : { error: 'AbortError' }
    }
    if (request.op !== 'subscribe') return { error: 'TypeError' }
    const key = request.key
    if (!validKey(key)) return { error: 'InvalidAccessError' }
    if (!this.service) return { error: 'NotSupportedError' }
    try {
      if (this.unavailable || !safeStorage.isEncryptionAvailable()) return { error: 'AbortError' }
    } catch {
      return { error: 'AbortError' }
    }
    if (current) return current.key === key ? { subscription: current } : { error: 'InvalidStateError' }
    const other = this.pending.get(scope)
    if (other) return other.key === key ? other.result : { error: 'InvalidStateError' }
    if (this.entries.size + this.pending.size >= limit) return { error: 'QuotaExceededError' }
    const channel = randomUUID()
    const result = this.register(scope, origin, key, channel, this.connect(this.service))
    this.pending.set(scope, { channel, key, result })
    return result
  }

  private async register(scope: string, origin: string, key: string, channel: string, client: Receiver): Promise<NotificationReply> {
    let registered = false
    try {
      const instance = this.service?.google ? instanceID() : undefined
      const endpoint = await client.register(channel, key, origin, instance ?? '')
      registered = true
      if (this.permission(origin) !== 'granted') return { error: 'NotAllowedError' }
      if (this.transport !== client || this.pending.get(scope)?.channel !== channel || !this.service || !endpointMatches(endpoint, this.service) ||
        [...this.entries.values()].some(entry => entry.subscription.endpoint === endpoint)) return { error: 'AbortError' }
      const receiver = createECDH('prime256v1')
      const subscription = { endpoint, key, p256dh: receiver.generateKeys('base64url'), auth: randomBytes(16).toString('base64url') }
      this.entries.set(scope, { scope, channel, subscription, receiver, instance })
      this.save()
      return { subscription }
    } catch {
      if (this.entries.get(scope)?.channel === channel) this.entries.delete(scope)
      return { error: 'AbortError' }
    } finally {
      if (this.pending.get(scope)?.channel === channel) {
        this.pending.delete(scope)
        // The transport handles rejected registrations. An extra unregister would reconnect after a 4774 close.
        if (registered && !this.entries.has(scope)) client.unregister(channel)
        this.closeIdle()
      }
    }
  }

  private closeIdle(): void {
    if (this.entries.size || this.pending.size) return
    const client = this.transport
    this.transport = undefined
    this.identity = undefined
    if (!client) return
    if (this.stopped) return client.close()
    this.retiring?.close()
    this.retiring = client
    client.drain(() => {
      if (this.retiring === client) this.retiring = undefined
    })
  }

  clear(matches?: (scope: string) => boolean, reason: 'erase' | 'revoke' | 'refresh' = 'erase'): boolean {
    if (this.stopped) return false
    const retry = reason === 'erase' && this.unavailable
    if (matches) this.load()
    for (const [controller, scope] of this.deliveries) if (!matches || matches(scope)) controller.abort()
    const count = this.entries.size
    for (const records of [this.pending, this.entries]) {
      for (const [scope, record] of records) {
        if (matches && !matches(scope)) continue
        if ('subscription' in record) this.unsavedRemovals.set(scope, record.subscription.endpoint)
        records.delete(scope)
        this.transport?.unregister(record.channel)
      }
    }
    this.closeIdle()
    try {
      if (!matches || this.entries.size !== count || (reason === 'erase' && this.unsavedRemovals.size)) {
        this.save()
        this.unavailable = false
      } else if (reason !== 'refresh' && (!this.service || this.differentProvider || this.unavailable)) {
        // A previous build's subscriptions must be erasable without activating its relay.
        if (this.unavailable && !retry) return false
        const state = this.readLedger()
        if (state) {
          const entries = state.entries.filter(entry => !matches(entry.scope))
          if (entries.length !== state.entries.length) this.writeLedger({ ...state, entries })
        }
        if (this.unavailable) {
          this.unavailable = false
          if (!this.started) this.service = undefined
        }
      }
      return true
    } catch {
      // Never discard another site's data to make a scoped deletion appear successful.
      if (!this.service || this.differentProvider) this.unavailable = true
      return false
    }
  }

  dispose(): void {
    if (this.unsavedRemovals.size) this.clear(() => false)
    this.stopped = true
    for (const controller of this.deliveries.keys()) controller.abort()
    this.pending.clear()
    this.unsavedRemovals.clear()
    this.entries.clear()
    this.retiring?.close()
    this.closeIdle()
  }
}
