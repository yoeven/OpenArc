import { app, ipcMain, Notification, type ServiceWorkerMain, type Session, type WebContents, type WebFrameMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import type { NotificationFields, NotificationReply, PostedNotification, WorkerDelivery, WorkerRequest } from '@shared/webPush'
import { decrypt, encrypt, finishBeforeQuit, oneAtATime } from './secrets'
import { isolatedTestVault } from './vaultIsolation'
import { PushSubscriptions } from './webPushSubscriptions'

type Notice = { notification: PostedNotification; scope: string; browserGenerated: boolean }
type Display = Notice & { native: Notification; restored: boolean }
type Delivery = { worker: ServiceWorkerMain; scope: string; activate: boolean; cancelOpen?(): void; finish(success: boolean): void }
type Refresh = 'ready' | 'system-off' | 'site-change' | 'pending'
export type NotificationChange = 'grant' | 'all' | string[]
type Hooks = {
  permission(origin: string, siteOnly?: boolean): PermissionState
  hasVisibleTab(origin: string): boolean
  open(url: string, target?: WebContents): WebContents | undefined
}

const sessions = new Map<Session, WebNotifications>()
const openedClients = new WeakMap<WebContents, (frame: WebFrameMain) => { scope: string; token: string } | undefined>()
const unavailable: NotificationReply = { error: 'InvalidStateError' }

export function notificationClientForFrame(target: WebContents, frame: WebFrameMain | null) {
  if (frame && !target.isDestroyed() && frame === target.mainFrame) return openedClients.get(target)?.(frame)
}

function originOf(scope: string): string | undefined {
  if (typeof scope !== 'string' || scope.length > 8192) return
  const url = URL.parse(scope)
  if (!url || url.href !== scope || url.username || url.password || scope.includes('#')) return
  if (url.protocol === 'https:' || (url.protocol === 'http:' && /^(?:(?:.*\.)?localhost\.?|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname))) return url.origin
}

function siteFrame(frame: WebFrameMain | null, origin: string): boolean {
  for (let current = frame; current; current = current.parent) {
    if (current.isDestroyed() || current.detached || current.origin !== origin) return false
  }
  return !!frame
}

function validNotice(n: NotificationFields): boolean {
  if (!n || ![n.title, n.body, n.tag, n.lang, n.dir, n.icon, n.image, n.badge].every(s => typeof s === 'string' && s.length <= 8192)) return false
  if (!Array.isArray(n.actions) || n.actions.length > 2 || !n.actions.every(a => a && typeof a.action === 'string' && typeof a.title === 'string' && typeof a.icon === 'string')) return false
  if (!Array.isArray(n.vibrate) || n.vibrate.length > 99 || !n.vibrate.every(Number.isFinite) || !Number.isFinite(n.timestamp)) return false
  return (n.silent === null || typeof n.silent === 'boolean') && typeof n.renotify === 'boolean' && typeof n.requireInteraction === 'boolean'
}

export function registerWebNotifications(): void {
  ipcMain.handle('openarc-web-notifications', async (event, request: WorkerRequest): Promise<NotificationReply> => {
    const { sender, senderFrame } = event
    const origin = originOf(request?.scope)
    if (!origin || sender.isDestroyed() || !siteFrame(senderFrame, origin) || senderFrame?.top !== sender.mainFrame) return unavailable
    const profile = sessions.get(sender.session)
    // Private pages may enter the silent denial path. There is no profile or provider to subscribe.
    if (request.op === 'canSubscribe' && !sender.session.isPersistent()) return { success: false }
    if (!profile) return request.op === 'list' || request.op === 'get' ? {} : { error: 'NotAllowedError' }
    if (request.op === 'open') {
      if (!request.focus || senderFrame !== sender.mainFrame || sender.getURL() !== request.url) return unavailable
      return profile.focusClient(request, sender)
    }
    return profile.request(request)
  })
  app.on('will-quit', event => {
    if (event?.defaultPrevented) return
    for (const profile of sessions.values()) profile.dispose()
    sessions.clear()
  })
}

export function setupWebNotifications(session: Session, profileId: string, hooks: Hooks): () => void {
  if (!session.isPersistent() || !/^[a-z0-9_-]+$/i.test(profileId)) return () => {}
  const profile = new WebNotifications(session, profileId, hooks)
  sessions.set(session, profile)
  return () => {
    sessions.delete(session)
    profile.remove()
  }
}

export async function refreshWebNotifications(session?: Session, mode: Refresh = 'ready', change?: NotificationChange): Promise<void> {
  if (session) {
    const profile = sessions.get(session)
    if (change) void profile?.applyChange(change)
    await profile?.refresh(mode)
  } else await Promise.all([...sessions.values()].map(profile => profile.refresh(mode)))
}

/** Before a quit. Only saves that failed earlier are tried again. */
export function retryNotificationSaves(): void {
  for (const profile of sessions.values()) profile.retrySave()
}

export function retryWebNotificationHistory(): void {
  for (const profile of sessions.values()) profile.restoreHistory()
}

export async function clearWebNotifications(session: Session, matches?: (origin: string) => boolean): Promise<void> {
  const profile = sessions.get(session)
  if (!profile) return
  if (!await profile.erase(matches ? scope => matches(new URL(scope).origin) : undefined)) throw Error('Could not clear saved notifications. Check storage access and try again.')
  profile.restoreHistory()
}

class WebNotifications {
  private readonly displayed = new Map<string, Display>()
  private readonly deliveries = new Map<string, Delivery>()
  private readonly unregistering = new Map<string, { scope: string; worker?: ServiceWorkerMain; finish(): void }>()
  private readonly hooked = new Map<number, () => void>()
  private readonly starting = new Set<{ scope: string; cancel(): void }>()
  private readonly recovering = new Map<string, Notice>()
  private readonly subscriptions: PushSubscriptions
  private readonly path: string
  private readonly resets = new Set<string>()
  private stopped = false
  private systemReady = false
  private loaded = false
  private loading?: Promise<void>
  private saving?: Promise<boolean>
  /** Only the newest save writes the file. It holds everything the ones before it did. */
  private turn = 0
  // Permission changes, resets and erasures keep their order. A worker's request waits for them.
  private readonly inTurn = oneAtATime()
  private unreadable = false
  private needsSave = false
  private restoring?: Promise<void>
  private cancelRestore?: () => void

  constructor(private session: Session, private profileId: string, private hooks: Hooks) {
    const directory = join(app.getPath('userData'), 'Profiles', profileId)
    this.path = join(directory, 'notifications.bin')
    this.subscriptions = new PushSubscriptions(join(directory, 'push.bin'), hooks.permission, (scope, delivery, signal) => this.deliver(scope, delivery, signal), session)
    // A scoped reset can outlive access to both encrypted stores. Replay it before a
    // worker can reconnect, even if the site has already been granted access again.
    if (app.isPackaged && !isolatedTestVault) {
      try {
        if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
          for (const file of readdirSync(directory)) {
            if (/^notification-reset-(?:all|[a-f0-9]{64})$/.test(file)) this.resets.add(file)
          }
        }
      } catch {
        // Do not start workers or expose history if we cannot inspect pending resets.
        this.stopped = true
        return
      }
      if (this.resets.size) void this.erase(() => false)
    }
    session.serviceWorkers.on('running-status-changed', this.running)
    for (const id of Object.keys(session.serviceWorkers.getAllRunning())) this.attach(Number(id))
  }

  private resetKey(origin: string): string {
    return 'notification-reset-' + createHash('sha256').update(this.profileId + '\0' + origin).digest('hex')
  }

  private resetting(origin: string): boolean {
    return this.resets.size > 0 && (this.resets.has('notification-reset-all') || this.resets.has(this.resetKey(origin)))
  }

  erase(matches?: (scope: string) => boolean): Promise<boolean> {
    return this.inTurn(() => this.clear(matches, 'erase'))
  }

  applyChange(change: NotificationChange): Promise<void> {
    return this.inTurn(() => this.change(change))
  }

  private async change(change: NotificationChange): Promise<void> {
    if (change === 'grant') {
      // A profile may have started locked even when nothing was revoked.
      if (this.resets.size || this.unreadable || this.needsSave || this.subscriptions.needsRetry) await this.clear(() => false, 'erase')
      return
    }
    const sites = change === 'all' ? undefined : new Set(change)
    if (await this.clear(sites ? scope => sites.has(new URL(scope).origin) : undefined, 'erase')) return
    // When the Keychain is locked we cannot rewrite a sibling's encrypted records.
    // Store empty markers only, without site names, notification text or endpoints.
    for (const key of sites ? [...sites].map(origin => this.resetKey(origin)) : ['notification-reset-all']) {
      if (this.resets.has(key)) continue
      this.resets.add(key)
      if (isolatedTestVault || !app.isPackaged) continue
      const directory = dirname(this.path)
      try {
        if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) writeFileSync(join(directory, key), '', { flag: 'wx', mode: 0o600 })
      } catch {
        // Keep the in-memory restriction if the profile itself is unwritable.
      }
    }
  }

  private running = ({ versionId, runningStatus }: { versionId: number; runningStatus: string }): void => {
    if (runningStatus === 'stopped' || runningStatus === 'stopping') {
      this.hooked.get(versionId)?.()
    } else this.attach(versionId)
  }

  private attach(id: number): void {
    const worker = this.session.serviceWorkers.getWorkerFromVersionID(id)
    if (!worker || worker.isDestroyed() || this.hooked.has(id) || worker.scope.startsWith('chrome-extension:')) return
    const origin = originOf(worker.scope)
    const ipc = worker.ipc
    const permission = (event: Electron.IpcMainServiceWorkerEvent) => {
      event.returnValue = origin && !this.stopped ? this.hooks.permission(origin) : null
    }
    const ack = (_event: Electron.IpcMainServiceWorkerEvent, token: string, handled: boolean) => {
      const active = this.deliveries.get(token)
      if (active?.worker === worker) active.finish(handled === true)
    }
    const unregistered = (_event: Electron.IpcMainServiceWorkerEvent, request: WorkerRequest) => {
      if (request?.op === 'unregistered' && !worker.isDestroyed() && request.scope === worker.scope) void this.request(request, worker)
    }
    this.hooked.set(id, () => {
      this.hooked.delete(id)
      for (const active of this.deliveries.values()) if (active.worker === worker) active.finish(false)
      for (const [token, pending] of this.unregistering) {
        if (pending.worker !== worker) continue
        // Blink can destroy the version before unregister() returns in a worker with no clients.
        // An ordinary worker stop retains the registration, so check it before retiring the scope.
        pending.worker = undefined
        if (this.stopped) pending.finish()
        else setImmediate(async () => {
          if (!this.unregistering.has(token)) return
          const current = (await this.startWorker(pending.scope))?.claim()
          if (!this.unregistering.has(token)) return
          pending.finish()
          if (!current && !this.stopped) await this.inTurn(() => this.clear(scope => scope === pending.scope))
        })
      }
      ipc.off('openarc-worker-permission', permission)
      ipc.off('openarc-notification-ack', ack)
      ipc.off('openarc-worker-unregistered', unregistered)
      if (origin) ipc.removeHandler('openarc-web-notifications')
    })
    ipc.on('openarc-worker-permission', permission)
    if (!origin) return
    ipc.handle('openarc-web-notifications', (_event, request: WorkerRequest) => {
      if (worker.isDestroyed() || request?.scope !== worker.scope) return unavailable
      return this.request(request, worker)
    })
    ipc.on('openarc-notification-ack', ack)
    ipc.on('openarc-worker-unregistered', unregistered)
  }

  // A reset can run between promise resolution and the caller resuming. Keep
  // the handoff cancellable until that caller claims the worker synchronously.
  private startWorker(scope: string, signal?: AbortSignal): Promise<{ claim(): ServiceWorkerMain | undefined } | undefined> {
    if (this.starting.size >= 128 || this.stopped || signal?.aborted) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const pending = { scope, cancel: () => { if (release()) resolve(undefined) } }
      const timer = setTimeout(pending.cancel, 10000)
      const release = () => {
        if (!this.starting.delete(pending)) return false
        clearTimeout(timer)
        signal?.removeEventListener('abort', pending.cancel)
        return true
      }
      this.starting.add(pending)
      signal?.addEventListener('abort', pending.cancel, { once: true })
      try {
        void this.session.serviceWorkers.startWorkerForScope(scope).then(worker => {
          resolve({ claim: () => release() && worker && !worker.isDestroyed() && worker.scope === scope ? worker : undefined })
        }, pending.cancel)
      } catch {
        pending.cancel()
      }
    })
  }

  refresh(mode: Refresh): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.systemReady = mode === 'ready'
    const settled = this.inTurn(async () => {
      if (this.stopped) return
      const started = mode === 'ready' && this.subscriptions.start()
      // macOS access suspends delivery. Only a site revocation retires its subscription,
      // and its alerts, including those waiting for Notification Center.
      if (mode !== 'pending') await this.clear(scope => this.hooks.permission(new URL(scope).origin, true) !== 'granted', 'refresh')
      // Alerts shown before macOS access was turned off can't be reconciled if it returns.
      if (mode === 'system-off' && this.release()) await this.save()
      await started
      this.restoreHistory()
    })
    for (const id of Object.keys(this.session.serviceWorkers.getAllRunning())) {
      const worker = this.session.serviceWorkers.getWorkerFromVersionID(Number(id))
      if (!worker || worker.isDestroyed()) continue
      const origin = originOf(worker.scope)
      if (!origin) continue
      try {
        worker.send('openarc-notification-event', this.hooks.permission(origin))
      } catch {
        // Idle workers can stop between the state change and this update.
      }
    }
    return settled
  }

  // Only the WindowClient receiving the worker's single-use click token can
  // claim it. A URL alone cannot identify a tab when two clients are identical.
  focusClient(request: WorkerRequest & { op: 'open' }, target: WebContents): NotificationReply {
    const active = this.deliveries.get(request.token)
    const origin = originOf(request.scope)
    if (this.stopped || !origin || !active?.activate || active.scope !== request.scope || this.hooks.permission(origin) !== 'granted') return { success: false }
    active.activate = false
    return { success: this.hooks.open(request.url, target) === target }
  }

  // Only the new tab's first top-level document can identify itself to the
  // worker. Its committed origin may differ from the URL given to openWindow().
  private async openClient(url: URL, origin: string, token: string, active: Delivery): Promise<NotificationReply> {
    const target = this.hooks.open(url.href)
    if (!target || target.isDestroyed() || target.session !== this.session) return { success: false }
    return new Promise(resolve => {
      const finish = (success: boolean) => {
        clearTimeout(timer)
        target.off('destroyed', cancel)
        target.off('render-process-gone', cancel)
        target.off('dom-ready', cancel)
        openedClients.delete(target)
        delete active.cancelOpen
        resolve({ success })
      }
      const cancel = () => finish(false)
      const timer = setTimeout(cancel, 10000)
      active.cancelOpen = cancel
      target.once('destroyed', cancel)
      target.once('render-process-gone', cancel)
      target.once('dom-ready', cancel)
      openedClients.set(target, frame => {
        const allowed = siteFrame(frame, origin) && this.deliveries.get(token) === active && this.hooks.permission(origin) === 'granted'
        finish(allowed)
        if (allowed) return { scope: active.scope, token }
      })
    })
  }

  async request(request: WorkerRequest, worker?: ServiceWorkerMain): Promise<NotificationReply> {
    const { op, scope } = request
    const origin = originOf(scope)
    if (this.stopped || !origin) return unavailable
    // A reset under way decides first. Without one there must be no gap, or a new reset could miss this request.
    const busy = this.inTurn.busy()
    if (busy) await busy
    if (this.stopped) return unavailable
    if (this.resetting(origin)) return op === 'list' || op === 'get' ? {} : { error: 'AbortError' }
    if (op === 'canSubscribe') {
      if (this.hooks.permission(origin) === 'denied') return { error: 'NotAllowedError' }
      return this.subscriptions.request(scope, request)
    }
    // A worker unregistering itself can disappear from first-party scope lookup
    // before Blink reports success. Check its partition while it is still active.
    if (op === 'prepareUnregister') {
      if (!worker) return unavailable
      const active = (await this.startWorker(scope))?.claim()
      if (worker.isDestroyed() || active !== worker || this.stopped || this.unregistering.size >= 128) return unavailable
      const token = randomUUID()
      const task = worker.startTask()
      const finish = () => {
        if (!this.unregistering.delete(token)) return
        clearTimeout(timer)
        if (!worker.isDestroyed()) task.end()
      }
      const timer = setTimeout(finish, 30000)
      this.unregistering.set(token, { worker, scope, finish })
      return { token }
    }
    if (op === 'unregistered') {
      if (worker) {
        const pending = request.token && this.unregistering.get(request.token)
        if (!pending || pending.worker !== worker) return unavailable
        pending.finish()
      }
      if (request.success === true) await this.inTurn(() => this.clear(target => target === scope))
      return {}
    }
    if (this.hooks.permission(origin) !== 'granted') {
      if (op === 'get' || op === 'list' || op === 'close' || op === 'unsubscribe') return {}
      return { error: op === 'show' ? 'TypeError' : 'NotAllowedError' }
    }
    // A third-party partition can have the same registration URL as the top site.
    // Verify the active first-party version before granting access to its data.
    if (worker || op === 'subscribe' || op === 'show') {
      const active = (await this.startWorker(scope))?.claim()
      if (!active || this.stopped || (worker && active !== worker) || this.hooks.permission(origin) !== 'granted') return unavailable
    }
    switch (op) {
      case 'list':
        if (this.restoring) await this.restoring
        if (this.stopped || this.hooks.permission(origin) !== 'granted') return {}
        return { notifications: [...this.displayed.values()].filter(d => !d.browserGenerated && d.scope === scope && (!request.tag || request.tag === d.notification.tag)).map(d => d.notification) }
      case 'close': {
        const display = this.displayed.get(request.id)
        if (display?.scope === scope && !display.browserGenerated) {
          this.retire(request.id)
          await this.save()
        }
        return {}
      }
      case 'show':
        return this.post(scope, request.notification)
      case 'open': {
        const active = this.deliveries.get(request.token)
        const url = typeof request.url === 'string' && request.url.length <= 8192 && URL.parse(request.url)
        if (request.focus || !active?.activate || active.worker !== worker || active.scope !== scope || !url || !/^https?:$/.test(url.protocol) || url.username || url.password) return { success: false }
        active.activate = false
        return this.openClient(url, origin, request.token, active)
      }
      case 'get':
      case 'subscribe':
      case 'unsubscribe':
        return this.subscriptions.request(scope, request)
      default:
        return unavailable
    }
  }

  private async post(scope: string, fields: NotificationFields, browserGenerated = false): Promise<NotificationReply> {
    // Apply the site quota once. The saved notification also has an ID, and V8
    // may encode arrays differently after deserialization.
    if (!validNotice(fields) || serialize(fields).length > 256 * 1024) return { error: 'TypeError' }
    if ((isolatedTestVault && app.isPackaged) || !Notification.isSupported()) return { error: 'NotSupportedError' }
    await this.load()
    // Posting while history is unreadable could duplicate a saved tag or exceed the profile quota.
    const origin = new URL(scope).origin
    if (this.stopped || this.unreadable || this.resetting(origin) || this.hooks.permission(origin) !== 'granted') return { error: 'AbortError' }
    const matching = [...this.displayed.values(), ...this.recovering.values()].filter(item => new URL(item.scope).origin === origin)
    // A browser fallback belongs to the registration, outside the site's tag namespace.
    const fallback = matching.find(d => d.browserGenerated && d.scope === scope)
    const old = !browserGenerated && fields.tag && matching.find(d => !d.browserGenerated && d.notification.tag === fields.tag)
    if (!old && !fallback && (matching.length >= 32 || this.displayed.size + this.recovering.size >= 128)) return { error: 'QuotaExceededError' }
    const id = 'web-' + randomUUID()
    const notification = { ...fields, id }
    try {
      const reply = fields.actions.find(a => a.type === 'text')
      const native = new Notification({
        id, title: fields.title, subtitle: new URL(scope).host, body: fields.body,
        silent: fields.silent === true || (!!old && !fields.renotify), timeoutType: fields.requireInteraction ? 'never' : 'default',
        hasReply: !!reply, replyPlaceholder: reply?.placeholder ?? reply?.title,
        actions: fields.actions.filter(a => a.type !== 'text').map(a => ({ type: 'button', text: a.title }))
      })
      this.track({ native, notification, scope, restored: false, browserGenerated })
      native.show()
      if (old) this.retire(old.notification.id)
      if (fallback) this.retire(fallback.notification.id)
      await this.save()
      return {}
    } catch {
      this.retire(id)
      return { error: 'AbortError' }
    }
  }

  private track(display: Display): void {
    const { native, notification, scope } = display
    this.displayed.set(notification.id, display)
    const interact = (type: 'notificationclick' | 'notificationclose', action = '', reply?: string) => {
      if (this.displayed.get(notification.id) !== display) return
      this.retire(notification.id, false)
      void this.save()
      if (display.browserGenerated) {
        const url = new URL('/', scope)
        if (type === 'notificationclick' && this.hooks.permission(url.origin) === 'granted') this.hooks.open(url.href)
        return
      }
      void this.deliver(scope, { type, action, notification, reply })
    }
    native.once('click', () => interact('notificationclick'))
    native.once('action', (event, index) => interact('notificationclick', notification.actions.filter(a => a.type !== 'text')[event.actionIndex ?? index]?.action))
    native.once('reply', (event, text) => interact('notificationclick', notification.actions.find(a => a.type === 'text')?.action, event.reply ?? text))
    native.once('close', () => interact('notificationclose'))
    native.once('failed', () => {
      this.retire(notification.id, false)
      void this.save()
    })
  }

  private retire(id: string, close = true): void {
    if (this.recovering.delete(id)) {
      if (close) Notification.remove(id)
      return
    }
    const item = this.displayed.get(id)
    if (!item) return
    this.displayed.delete(id)
    item.native.removeAllListeners()
    if (!close) return
    // On macOS close() only detaches a getHistory() wrapper from its banner.
    if (item.restored) Notification.remove(id)
    else item.native.close()
  }

  private async deliver(scope: string, delivery: WorkerDelivery, signal?: AbortSignal): Promise<boolean> {
    const origin = originOf(scope)
    if (this.stopped || !origin || this.hooks.permission(origin) !== 'granted') return false
    try {
      const worker = (await this.startWorker(scope, signal))?.claim()
      if (!worker || signal?.aborted || this.stopped || this.hooks.permission(origin) !== 'granted') return false
      const token = randomUUID()
      const task = worker.startTask()
      try {
        return await new Promise<boolean>((resolve) => {
          const cancel = () => finish(false)
          // A dispatched push that times out still needs the visibility check.
          // Explicit cancellation and losing the worker remain delivery failures.
          const timer = setTimeout(() => finish(delivery.type === 'push'), 30000)
          const finish = async (success: boolean) => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', cancel)
            const active = this.deliveries.get(token)
            this.deliveries.delete(token)
            active?.cancelOpen?.()
            // Foreground handlers can update an open page instead of showing a banner.
            if (success && delivery.type === 'push' && this.hooks.permission(origin) === 'granted' &&
                !this.hooks.hasVisibleTab(origin) && ![...this.displayed.values()].some(d => d.scope === scope)) {
              const result = await this.post(scope, {
                title: new URL(scope).host, body: 'This site has been updated in the background.', tag: 'openarc-web-push', dir: 'auto',
                lang: '', icon: '', badge: '', image: '', timestamp: Date.now(), silent: true, renotify: false, requireInteraction: false,
                actions: [], vibrate: [], data: null
              }, true)
              if (result.error) success = false
            }
            resolve(success)
          }
          this.deliveries.set(token, { worker, scope, activate: delivery.type === 'notificationclick', finish })
          signal?.addEventListener('abort', cancel, { once: true })
          try { worker.send('openarc-notification-event', 'granted', token, delivery) } catch { finish(false) }
        })
      } finally {
        if (!worker.isDestroyed()) task.end()
      }
    } catch {
      return false
    }
  }

  // Only identifiers created by this profile are candidates for re-attachment
  // to macOS Notification Center. Never search by a site-controlled title or tag.
  private async load(retry = false): Promise<void> {
    if (this.loading) await this.loading
    if (this.stopped || (this.loaded && !(retry && this.unreadable))) return
    this.loaded = true
    this.unreadable = false
    if (isolatedTestVault || process.platform !== 'darwin' || !app.isPackaged) return
    this.loading = this.read()
    await this.loading
    this.loading = undefined
  }

  private async read(): Promise<void> {
    try {
      const folder = lstatSync(dirname(this.path), { throwIfNoEntry: false })
      if (!folder) return
      if (!folder.isDirectory()) throw Error()
      const file = lstatSync(this.path, { throwIfNoEntry: false })
      if (!file) return
      if (!file.isFile() || file.size > 48 * 1024 * 1024) throw Error()
      const data = deserialize(Buffer.from(await decrypt(readFileSync(this.path)), 'base64'))
      if (data.profile !== this.profileId || !Array.isArray(data.items) || data.items.length > 128) throw Error()
      for (const { scope, notification, browserGenerated } of data.items) {
        const { id } = notification
        if (typeof id !== 'string' || !/^web-[a-f0-9-]{36}$/.test(id) || this.recovering.has(id)) throw Error()
        if (!originOf(scope) || !validNotice(notification) || (browserGenerated !== undefined && typeof browserGenerated !== 'boolean')) throw Error()
        this.recovering.set(id, { scope, notification, browserGenerated: browserGenerated === true })
      }
    } catch {
      // Retry on explicit Allow or deletion, never on routine permission refreshes.
      this.recovering.clear()
      this.unreadable = true
    }
  }

  restoreHistory(): void {
    if (this.stopped || !this.systemReady || !this.recovering.size || this.restoring) return
    this.restoring = this.restore().finally(() => { this.restoring = undefined })
  }

  private async restore(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const history = await Promise.race([
        Notification.getHistory(),
        new Promise<undefined>(resolve => {
          this.cancelRestore = () => resolve(undefined)
          timer = setTimeout(this.cancelRestore, 5000)
        })
      ])
      if (!history || this.stopped || !this.systemReady) return
      const byId = new Map<string, Notification>()
      for (const native of history) if (this.recovering.has(native.id)) byId.set(native.id, native)
      for (const [id, notice] of this.recovering) {
        this.recovering.delete(id)
        const origin = new URL(notice.scope).origin
        const native = byId.get(id)
        if (native && this.hooks.permission(origin) === 'granted') this.track({ ...notice, native, restored: true })
        else {
          this.needsSave = true
          if (native) Notification.remove(id)
        }
      }
      if (this.needsSave) await this.save()
    } catch {
      // Retry pending IDs on the next refresh without reopening the encrypted ledger.
    } finally {
      clearTimeout(timer)
      this.cancelRestore = undefined
    }
  }

  /** True once the file agrees. Removing it happens at once. */
  private save(): Promise<boolean> {
    // Closing emptied the lists. What was in them is saved already or on its way.
    if (this.stopped) return Promise.resolve(false)
    if (isolatedTestVault || !app.isPackaged || this.unreadable) return Promise.resolve(!this.needsSave)
    this.needsSave = true
    const saving = finishBeforeQuit(this.replaceFile(++this.turn))
    this.saving = saving
    return saving
  }

  private async replaceFile(turn: number): Promise<boolean> {
    const folder = dirname(this.path)
    try {
      if (!this.displayed.size && !this.recovering.size) {
        if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) return false
        rmSync(this.path, { force: true })
        this.needsSave = false
        return true
      }
      const items = [...this.displayed.values(), ...this.recovering.values()].map(({ scope, notification, browserGenerated }) => ({ scope, notification, browserGenerated }))
      const encrypted = await encrypt(serialize({ profile: this.profileId, items }).toString('base64'))
      if (turn !== this.turn) return this.saving!
      if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) return false
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const temp = this.path + '.' + randomUUID()
      try {
        writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 })
        renameSync(temp, this.path)
        this.needsSave = false
        return true
      } finally {
        rmSync(temp, { force: true })
      }
    } catch {
      // Do not persist notification contents unencrypted.
      return turn === this.turn ? false : this.saving!
    }
  }

  /** Ends worker events and alerts but keeps push subscriptions. True if an alert was retired. */
  private release(matches?: (scope: string) => boolean): boolean {
    const previous = this.displayed.size + this.recovering.size
    for (const pending of this.starting) if (!matches || matches(pending.scope)) pending.cancel()
    for (const pending of this.unregistering.values()) if (!matches || matches(pending.scope)) pending.finish()
    for (const [id, item] of this.recovering) if (!matches || matches(item.scope)) this.retire(id)
    for (const active of this.deliveries.values()) if (!matches || matches(active.scope)) active.finish(false)
    for (const [id, item] of this.displayed) if (!matches || matches(item.scope)) this.retire(id)
    return this.displayed.size + this.recovering.size !== previous
  }

  /** Within a turn, except when the profile goes. Clearing everything takes effect at once if the history was read. */
  private async clear(matches?: (scope: string) => boolean, reason: 'erase' | 'revoke' | 'refresh' = 'revoke'): Promise<boolean> {
    if (this.stopped) return false
    const resets = [...this.resets]
    if (reason === 'erase' && matches && resets.length) {
      const selected = matches
      matches = this.resets.has('notification-reset-all') ? undefined : scope => selected(scope) || this.resetting(new URL(scope).origin)
    }
    const erased = this.subscriptions.clear(matches, reason)
    const retry = reason === 'erase' && !!matches
    if (!this.loaded || this.loading || (retry && this.unreadable)) await this.load(retry)
    if (this.stopped) return false
    const released = this.release(matches)
    if (!matches) this.unreadable = false
    const saved = await (released || !matches || (this.needsSave && reason === 'erase') ? this.save() : this.saving ?? !this.needsSave)
    const cleared = await erased
    if (cleared && matches && reason === 'erase' && this.systemReady) await this.subscriptions.start()
    if (cleared === false || this.unreadable || !saved) return false
    if (reason === 'erase' || !matches) {
      for (const key of resets) {
        try {
          if (!isolatedTestVault && app.isPackaged) rmSync(join(dirname(this.path), key), { force: true })
          this.resets.delete(key)
        } catch {
          return false
        }
      }
    }
    return true
  }

  /** The profile is being deleted. Alerts it has not read yet are still in Notification Center. */
  remove(): void {
    const reading = !this.loaded || !!this.loading
    const cleared = this.clear()
    if (reading) void cleared.finally(() => this.dispose())
    else this.dispose()
  }

  retrySave(): void {
    if (this.needsSave && !this.unreadable) void this.save()
    this.subscriptions.retrySave()
  }

  dispose(): void {
    this.stopped = true
    this.cancelRestore?.()
    this.session.serviceWorkers.off('running-status-changed', this.running)
    this.subscriptions.dispose()
    for (const detach of this.hooked.values()) detach()
    for (const pending of this.unregistering.values()) pending.finish()
    for (const pending of this.starting) pending.cancel()
    this.recovering.clear()
    for (const delivery of this.deliveries.values()) delivery.finish(false)
    for (const item of this.displayed.values()) item.native.removeAllListeners()
    this.displayed.clear()
  }
}
