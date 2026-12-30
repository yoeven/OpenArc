import { contextBridge, ipcRenderer } from 'electron'
import type { NotificationFields, NotificationReply, PostedNotification, PublicSubscription, WorkerDelivery, WorkerRequest } from '@shared/webPush'
import { tabInit } from './tabInit'

type Call = (request: WorkerRequest) => Promise<NotificationReply>
type Receiver = (state: PermissionState, token?: string, delivery?: WorkerDelivery) => Promise<boolean>

export function boundNotificationQueries(): void {
  const worker = process.type === 'service-worker'
  if (!worker && (!window.isSecureContext || !/^https?:\/\//.test(window.origin) ||
    Array.from(location.ancestorOrigins).some(origin => origin !== window.origin))) return
  try {
    const initial = worker ? ipcRenderer.sendSync('openarc-worker-permission') as PermissionState | null : null
    if (worker && !initial) return
    const call: Call = request => {
      // A worker can lose its IPC handler as soon as Blink removes its registration.
      if (worker && request.op === 'unregistered') {
        ipcRenderer.send('openarc-worker-unregistered', request)
        return Promise.resolve({})
      }
      return ipcRenderer.invoke('openarc-web-notifications', request)
    }
    const clientPrefix = 'openarc-opened-client:'
    const receive = contextBridge.executeInMainWorld({ func: installNotificationQueries, args: [call, initial, clientPrefix] })
    if (!worker && process.isMainFrame && navigator.serviceWorker) {
      const client = tabInit().notificationClient
      if (client && new URL(client.scope).origin === location.origin) {
        void navigator.serviceWorker.getRegistration(client.scope).then(registration => {
          if (registration?.scope === client.scope) registration.active?.postMessage(clientPrefix + client.token)
        }).catch(() => undefined)
      }
      navigator.serviceWorker.addEventListener('message', event => {
        if (!event.isTrusted || !(event.source instanceof ServiceWorker) || event.origin !== location.origin || event.ports.length !== 1) return
        const data = event.data
        if (data?.kind !== 'openarc-activate-client' || typeof data.token !== 'string' || typeof data.scope !== 'string') return
        event.stopImmediatePropagation()
        const port = event.ports[0]
        void call({ op: 'open', scope: data.scope, token: data.token, url: location.href, focus: true })
          .then(result => port.postMessage(!!result.success), () => port.postMessage(false)).finally(() => port.close())
      }, true)
    }
    if (!receive || !worker) return
    ipcRenderer.on('openarc-notification-event', (_event, state: PermissionState, token?: string, delivery?: WorkerDelivery) => {
      void receive(state, token, delivery).then(
        (handled: boolean) => { if (token) ipcRenderer.send('openarc-notification-ack', token, handled) },
        () => { if (token) ipcRenderer.send('openarc-notification-ack', token, false) }
      )
    })
  } catch {
    // An extension worker or detached document has no website bridge.
  }
}

interface WorkerGlobal {
  registration: ServiceWorkerRegistration
  clients: { openWindow(url: string): Promise<unknown> }
  WindowClient?: { prototype: { focus(): Promise<unknown>; postMessage(message: unknown, transfer: Transferable[]): void; url: string } }
  PushEvent?: new(type: string, init?: { data: ArrayBuffer }) => Event
  ExtendableEvent?: new(type: string) => Event
  ExtendableMessageEvent?: { prototype: Event }
  NotificationEvent?: { prototype: Event }
  PushSubscriptionChangeEvent?: { prototype: Event }
}

// Runs in a web document or the service worker's main world. The only callable
// capability is scoped to this document/worker again by the main process.
function installNotificationQueries(call: Call, initial: PermissionState | null, clientPrefix: string): Receiver | undefined {
  if (!self.isSecureContext || !/^https?:\/\//.test(self.origin) || typeof ServiceWorkerRegistration === 'undefined' || typeof Notification === 'undefined') return
  const worker = initial ? self as unknown as WorkerGlobal : undefined
  const prototype = ServiceWorkerRegistration.prototype
  const scopeOf = Object.getOwnPropertyDescriptor(prototype, 'scope')!.get!
  const registrationActive = Object.getOwnPropertyDescriptor(prototype, 'active')!.get!
  const apply = Reflect.apply
  const define = Object.defineProperty
  const setPrototype = Object.setPrototypeOf
  const create = Object.create
  const freeze = Object.freeze
  const Exception = DOMException
  const clone = structuredClone
  const dispatch = EventTarget.prototype.dispatchEvent
  const decode = (s: string): ArrayBuffer => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)).buffer
  const invoke = async (request: WorkerRequest): Promise<NotificationReply> => {
    let result: NotificationReply
    try {
      result = await call(request)
    } catch {
      throw new Exception('The worker is no longer available.', 'AbortError')
    }
    if (result.error === 'TypeError') throw new TypeError('The operation requires an active worker and permission to display notifications.')
    if (result.error) throw new Exception(result.error === 'NotSupportedError' ? 'This build has no configured push service.' : 'This operation could not be completed.', result.error)
    return result
  }
  let state = initial
  const permission = (): PermissionState => state || (Notification.permission === 'default' ? 'prompt' : Notification.permission as PermissionState)
  const statuses = new Set<WeakRef<PermissionStatus>>()
  if (worker) {
    // A worker can't ask for permission. Only the permission queries expose prompt here.
    define(Notification, 'permission', { configurable: true, get: () => state === 'granted' ? 'granted' : 'denied' })
    const permissions = navigator.permissions
    const cleanup = new FinalizationRegistry<WeakRef<PermissionStatus>>(ref => statuses.delete(ref))
    if (permissions) permissions.query = new Proxy(permissions.query, {
      apply: async (native, target, args) => {
        const status = await apply(native, target, args) as PermissionStatus
        if (status.name === 'notifications' || String(status.name) === 'push') {
          define(status, 'state', { configurable: true, get: permission })
          const ref = new WeakRef(status)
          statuses.add(ref)
          cleanup.register(status, ref)
        }
        return status
      }
    })
  }
  const field = (object: object, key: string, value: unknown): void => {
    define(object, key, { value, enumerable: true, configurable: true })
  }
  // IPC has no Blob representation. Replace only Blob/File leaves in the
  // cloned graph and carry their bytes separately without reserving site keys.
  const transform = (data: unknown, replacements: Map<object, unknown>, pack?: (file: Blob) => object): unknown => {
    if (!data || typeof data !== 'object') return data
    if (replacements.has(data)) return replacements.get(data)
    if (pack && data instanceof Blob) {
      const ref = pack(data)
      replacements.set(data, ref)
      return ref
    }
    replacements.set(data, data)
    const visit = (value: unknown) => transform(value, replacements, pack)
    if (data instanceof Map) {
      const entries = [...data]
      data.clear()
      for (const [k, v] of entries) data.set(visit(k), visit(v))
    } else if (data instanceof Set) {
      const values = [...data]
      data.clear()
      for (const v of values) data.add(visit(v))
    } else if (Array.isArray(data) || Object.getPrototypeOf(data) === Object.prototype) {
      for (const [k, v] of Object.entries(data)) Reflect.set(data, k, visit(v))
    }
    return data
  }
  const handles = new WeakMap<Notification, { scope: string; id: string } | null>()
  Notification.prototype.close = new Proxy(Notification.prototype.close, {
    apply(native, target, args) {
      const handle = handles.get(target)
      if (handle === undefined) return apply(native, target, args)
      if (handle === null) return
      handles.set(target, null)
      void invoke({ op: 'close', ...handle }).catch(() => undefined)
    }
  })
  const restore = (scope: string, record: PostedNotification): Notification => {
    const notification = setPrototype(new EventTarget(), Notification.prototype) as Notification
    const { id, blobs, ...fields } = clone(record)
    handles.set(notification, { scope, id })
    if (blobs) {
      const replacements = new Map<object, Blob>()
      for (const { ref, bytes, type, name, lastModified } of blobs) {
        replacements.set(ref, name === undefined ? new Blob([bytes], { type }) : new File([bytes], name, { type, lastModified }))
      }
      fields.data = transform(fields.data, replacements)
    }
    for (const action of fields.actions) freeze(action)
    freeze(fields.actions)
    freeze(fields.vibrate)
    for (const [key, value] of Object.entries(fields)) field(notification, key, value)
    return notification
  }
  prototype.getNotifications = new Proxy(prototype.getNotifications, {
    async apply(_native, target, args) {
      const scope: string = apply(scopeOf, target, [])
      const options = args[0]
      if (options != null && !['object', 'function'].includes(typeof options)) throw new TypeError('Expected notification filter options.')
      const tag = options?.tag
      const result = await invoke({ op: 'list', scope, tag: tag === undefined ? '' : String(tag) })
      return result.notifications?.map(n => restore(scope, n)) ?? []
    }
  })
  const resource = (input?: string) => {
    if (!input) return ''
    try { return new URL(input, worker ? location.href : document.baseURI).href } catch { return '' }
  }
  const pendingShows = new Set<Promise<NotificationReply>>()
  prototype.showNotification = new Proxy(prototype.showNotification, {
    async apply(_native, target, args) {
      const scope: string = apply(scopeOf, target, [])
      if (!args.length || !apply(registrationActive, target, []) || permission() !== 'granted') throw new TypeError('An active worker, title and notification permission are required.')
      const options = args[1] ?? {}
      if (!['object', 'function'].includes(typeof options)) throw new TypeError('Expected notification options.')
      const { actions = [], badge, body = '', data = null, dir = 'auto', icon, image, lang = '', renotify, requireInteraction,
        silent = false, tag = '', timestamp = Date.now(), vibrate } = options
      if ((renotify && !tag) || (silent && vibrate !== undefined) || !['auto', 'rtl', 'ltr'].includes(dir)) throw new TypeError('Invalid notification options.')
      const vibration = vibrate === undefined ? [] : (typeof vibrate === 'number' ? [vibrate] : Array.from(vibrate as Iterable<number>))
      const notification: NotificationFields = {
        title: String(args[0]), body: String(body), tag: String(tag), lang: String(lang), dir, silent: !!silent,
        icon: resource(icon), image: resource(image), badge: resource(badge), timestamp: Number(timestamp), renotify: !!renotify,
        requireInteraction: !!requireInteraction, vibrate: vibration.slice(0, Math.min(99, vibration.length - (vibration.length % 2 === 0 ? 1 : 0))).map(n => Math.min(10000, n >>> 0)),
        actions: Array.from(actions as NotificationFields['actions'], action => {
          const { title, action: name, icon, type = 'button', placeholder = null } = action
          if (name === undefined || title === undefined) throw new TypeError('A notification action needs an action and a title.')
          if ((type !== 'button' && type !== 'text') || (type === 'button' && placeholder !== null)) throw new TypeError('Invalid notification action.')
          return { title: String(title), action: String(name), icon: resource(icon), type, placeholder: placeholder === null ? null : String(placeholder) }
        }).slice(0, 2),
        data: clone(data)
      }
      const blobs: { file: Blob; ref: object }[] = []
      let total = 0
      notification.data = transform(notification.data, new Map(), file => {
        total += file.size
        if (total > 256 * 1024 || blobs.length >= 128) throw new Exception('Notification data too large.', 'DataCloneError')
        const ref = {}
        blobs.push({ file, ref })
        return ref
      })
      const post = async () => {
        if (blobs.length) notification.blobs = await Promise.all(blobs.map(async ({ file, ref }) => ({
          ref, bytes: await file.arrayBuffer(), type: file.type, ...(file instanceof File ? { name: file.name, lastModified: file.lastModified } : {})
        })))
        return invoke({ op: 'show', scope, notification })
      }
      const result = post()
      if (worker) pendingShows.add(result)
      try {
        await result
      } finally {
        if (worker) pendingShows.delete(result)
      }
    }
  })
  prototype.unregister = new Proxy(prototype.unregister, {
    async apply(native, target, args) {
      const scope: string = apply(scopeOf, target, [])
      const token = worker ? await invoke({ op: 'prepareUnregister', scope }).then(reply => reply.token, () => undefined) : undefined
      let success = false
      try {
        success = await apply(native, target, args)
        return success
      } finally {
        // Blink may stop this worker as soon as its last registration is removed.
        if (token) void invoke({ op: 'unregistered', scope, token, success }).catch(() => undefined)
        else if (!worker && success) await invoke({ op: 'unregistered', scope, success }).catch(() => undefined)
      }
    }
  })

  const subscriptions = new WeakMap<PushSubscription, { scope: string; endpoint: string; expirationTime: null; options: PushSubscriptionOptions; auth: string; p256dh: string }>()
  const subscriptionOptions = new WeakMap<PushSubscriptionOptions, PushSubscriptionOptions>()
  const subscription = (scope: string, { endpoint, key, auth, p256dh }: PublicSubscription): PushSubscription => {
    const result = create(PushSubscription.prototype)
    const options = create(PushSubscriptionOptions.prototype)
    subscriptionOptions.set(options, { userVisibleOnly: true, applicationServerKey: decode(key) })
    subscriptions.set(result, { scope, endpoint, expirationTime: null, options, auth, p256dh })
    return result
  }
  const nativeManager = Object.getOwnPropertyDescriptor(prototype, 'pushManager')
  if (nativeManager?.get && typeof PushManager !== 'undefined' && typeof PushSubscription !== 'undefined' && typeof PushSubscriptionOptions !== 'undefined') {
    // Methods can be borrowed from the prototype or another subscription. Use the
    // actual receiver and let Blink handle native objects and illegal invocations.
    const getters = <T extends object, V extends object>(proto: T, records: WeakMap<T, V>, names: (keyof V)[]) => {
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, name)!
        define(proto, name, { ...descriptor, get: new Proxy(descriptor.get!, {
          apply(native, target, args) {
            const record = records.get(target)
            return record ? record[name] : apply(native, target, args)
          }
        }) })
      }
    }
    const proto = PushSubscription.prototype
    getters(proto, subscriptions, ['endpoint', 'expirationTime', 'options'])
    getters(PushSubscriptionOptions.prototype, subscriptionOptions, ['userVisibleOnly', 'applicationServerKey'])
    proto.getKey = new Proxy(proto.getKey, {
      apply(native, target, args) {
        const record = subscriptions.get(target)
        if (!record) return apply(native, target, args)
        const name = String(args[0])
        if (name !== 'p256dh' && name !== 'auth') throw new TypeError('Unknown push key name.')
        return decode(record[name])
      }
    })
    proto.toJSON = new Proxy(proto.toJSON, {
      apply(native, target, args) {
        const record = subscriptions.get(target)
        if (!record) return apply(native, target, args)
        const { endpoint, expirationTime, p256dh, auth } = record
        return { endpoint, expirationTime, keys: { p256dh, auth } }
      }
    })
    proto.unsubscribe = new Proxy(proto.unsubscribe, {
      async apply(native, target, args) {
        const record = subscriptions.get(target)
        if (!record) return apply(native, target, args)
        const { scope, endpoint } = record
        return !!(await invoke({ op: 'unsubscribe', scope, endpoint })).success
      }
    })
    const registrations = new WeakMap<PushManager, ServiceWorkerRegistration>()
    define(prototype, 'pushManager', { ...nativeManager, get: new Proxy(nativeManager.get, {
      apply(native, registration, args) {
        const manager = apply(native, registration, args)
        registrations.set(manager, registration)
        return manager
      }
    }) })
    const methods = PushManager.prototype
    methods.permissionState = new Proxy(methods.permissionState, {
      async apply(native, target, args) {
        // Blink validates the dictionary and rejects unsupported silent push.
        const result = await apply(native, target, args)
        return registrations.has(target) ? permission() : result
      }
    })
    methods.getSubscription = new Proxy(methods.getSubscription, {
      async apply(native, target, args) {
        const registration = registrations.get(target)
        if (!registration) return apply(native, target, args)
        if (permission() !== 'granted') return null
        const scope: string = apply(scopeOf, registration, [])
        const result = await invoke({ op: 'get', scope })
        return result.subscription ? subscription(scope, result.subscription) : null
      }
    })
    const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')!.get!
    const applicationKey = (value: unknown): string | Uint8Array | null => {
      if (value == null) return null
      if (typeof value !== 'object') return `${value}`
      // The intrinsic accepts ArrayBuffers from other frames and rejects shared views.
      const view = ArrayBuffer.isView(value)
      const buffer = view ? value.buffer : value
      let variable: boolean
      try {
        variable = apply(resizable, buffer, [])
      } catch {
        if (view || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) throw new TypeError('Shared application server key.')
        return `${value}`
      }
      if (variable) throw new TypeError('Resizable application server key.')
      return view ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(buffer as ArrayBuffer)
    }
    methods.subscribe = new Proxy(methods.subscribe, {
      async apply(native, target, args) {
        const registration = registrations.get(target)
        if (!registration) return apply(native, target, args)
        const scope: string = apply(scopeOf, registration, [])
        const options = args[0] ?? {}
        if (typeof options !== 'object' && typeof options !== 'function') throw new TypeError('Expected push subscription options.')
        let bytes = applicationKey(options.applicationServerKey)
        const userVisibleOnly = options.userVisibleOnly
        if (!apply(registrationActive, registration, [])) throw new Exception('No active service worker.', 'AbortError')
        if (typeof bytes === 'string') {
          if (/[^A-Za-z0-9_-]/.test(bytes) || bytes.length % 4 === 1) throw new Exception('Invalid public key.', 'InvalidCharacterError')
          if (bytes.length !== 87) throw new Exception('Invalid application server key.', 'InvalidAccessError')
          bytes = new Uint8Array(decode(bytes))
        }
        if (bytes && (bytes.length !== 65 || bytes[0] !== 4)) throw new Exception('Invalid application server key.', 'InvalidAccessError')
        if (!bytes) throw new Exception('A public application server key is required.', 'AbortError')
        const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        if (!worker && window.top === window && permission() !== 'granted') {
          const ready = await invoke({ op: 'canSubscribe', scope, key: encoded })
          if (userVisibleOnly && permission() === 'prompt') await Notification.requestPermission()
          if (ready.success === false) throw new Exception('Registration failed - permission denied.', 'AbortError')
        }
        if (!userVisibleOnly) throw new Exception('Only visible notifications are supported.', 'NotAllowedError')
        if (permission() !== 'granted') throw new Exception('Permission denied.', 'NotAllowedError')
        const { subscription: saved } = await invoke({ op: 'subscribe', scope, key: encoded })
        if (!saved) throw new Exception('Registration failed.', 'AbortError')
        return subscription(scope, saved)
      }
    })
  }
  if (!worker) return
  // Blink pools window activations across overlapping notificationclick events.
  // Keep their browser tokens in arrival order until consumed or expired.
  const clicks = create(null) as Record<string, true>
  const nextClick = () => {
    for (const token in clicks) return token
  }
  // Chromium supplies the actual WindowClient as the source, including after a
  // redirect. Read and consume the private receipt before site listeners run.
  const opened = create(null) as Record<string, (client: unknown) => void>
  const message = worker.ExtendableMessageEvent?.prototype
  const data = message && Object.getOwnPropertyDescriptor(message, 'data')?.get
  const source = message && Object.getOwnPropertyDescriptor(message, 'source')?.get
  const stop = Event.prototype.stopImmediatePropagation
  if (data && source) self.addEventListener('message', event => {
    if (!event.isTrusted) return
    const value = apply(data, event, [])
    const resolve = typeof value === 'string' && opened[value]
    if (!resolve) return
    apply(stop, event, [])
    resolve(apply(source, event, []))
  }, true)
  const open = async (input: string, token: string) => {
    const url = new URL(input, location.href)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new TypeError('Invalid window URL')
    if (!clicks[token]) throw new Exception('Window activation requires a notification click.', 'InvalidAccessError')
    delete clicks[token]
    const key = clientPrefix + token
    const client = new Promise(resolve => { opened[key] = resolve })
    let timer
    try {
      const result = await invoke({ op: 'open', scope: worker.registration.scope, token, url: url.href, focus: false })
      if (!result.success) return null
      timer = setTimeout(() => opened[key]?.(null), 4000)
      return await client
    } finally {
      clearTimeout(timer)
      delete opened[key]
    }
  }
  if (worker.clients?.openWindow) worker.clients.openWindow = new Proxy(worker.clients.openWindow, {
    apply(native, receiver, args) {
      const token = nextClick()
      return token && receiver === worker.clients && args.length ? open(args[0], token) : apply(native, receiver, args)
    }
  })
  if (worker.WindowClient) {
    const clients = worker.WindowClient.prototype
    const focused = Object.getOwnPropertyDescriptor(clients, 'focused')?.get
    const post = clients.postMessage
    clients.focus = new Proxy(clients.focus, {
      apply(native, receiver, args) {
        const token = nextClick()
        if (!token || !focused) return apply(native, receiver, args)
        try {
          apply(focused, receiver, [])
        } catch {
          return apply(native, receiver, args)
        }
        delete clicks[token]
        return new Promise((resolve, reject) => {
          const channel = new MessageChannel()
          const finish = (success: boolean) => {
            clearTimeout(timeout)
            channel.port1.close()
            if (success) resolve(receiver)
            else reject(new Exception('Could not focus this window.', 'InvalidAccessError'))
          }
          const timeout = setTimeout(() => finish(false), 4000)
          channel.port1.onmessage = event => finish(event.data === true)
          try {
            apply(post, receiver, [{ kind: 'openarc-activate-client', token, scope: worker.registration.scope }, [channel.port2]])
          } catch {
            finish(false)
          }
        })
      }
    })
  }
  return async (next, token, delivery) => {
    if (state !== next) {
      state = next
      if (state !== 'granted') for (const token in clicks) delete clicks[token]
      for (const ref of statuses) {
        const status = ref.deref()
        if (status) dispatch.call(status, new Event('change'))
        else statuses.delete(ref)
      }
    }
    if (!delivery || !token || state !== 'granted') return false
    const scope = worker.registration.scope
    let event: Event
    if (delivery.type === 'push' && worker.PushEvent) {
      event = new worker.PushEvent('push', delivery.payload === undefined ? undefined : { data: decode(delivery.payload) })
    } else {
      event = worker.ExtendableEvent ? new worker.ExtendableEvent(delivery.type) : new Event(delivery.type)
      if (delivery.type === 'pushsubscriptionchange') {
        if (worker.PushSubscriptionChangeEvent) setPrototype(event, worker.PushSubscriptionChangeEvent.prototype)
        field(event, 'oldSubscription', subscription(scope, delivery.oldSubscription))
        field(event, 'newSubscription', null)
      } else if (delivery.type !== 'push') {
        if (worker.NotificationEvent) setPrototype(event, worker.NotificationEvent.prototype)
        field(event, 'notification', restore(scope, delivery.notification))
        field(event, 'action', delivery.action)
        field(event, 'reply', delivery.reply ?? null)
      } else return false
    }
    // Chromium's waitUntil only accepts native events. Hold the Electron task until
    // all promises, including work added by other pending promises, have settled.
    const tasks: Promise<unknown>[] = []
    let alive = true
    let expiry: ReturnType<typeof setTimeout> | undefined
    field(event, 'waitUntil', (value: unknown) => {
      if (!alive) throw new Exception('This event has finished.', 'InvalidStateError')
      if (clicks[token]) {
        clearTimeout(expiry)
        expiry = setTimeout(() => { delete clicks[token] }, 10000)
      }
      const pending = Promise.resolve(value)
      pending.catch(() => undefined)
      tasks.push(pending)
    })
    if (delivery.type === 'notificationclick') clicks[token] = true
    try {
      dispatch.call(self, event)
      let ok = true
      while (tasks.length) if ((await Promise.allSettled(tasks.splice(0))).some(t => t.status === 'rejected')) ok = false
      alive = false
      if (delivery.type !== 'push') return ok
      // A failed request in Promise.all can reject waitUntil while the site's
      // showNotification is still running. Finish those posts before checking visibility.
      if (pendingShows.size) await Promise.allSettled(pendingShows)
      return true
    } finally {
      alive = false
      clearTimeout(expiry)
      delete clicks[token]
    }
  }
}
