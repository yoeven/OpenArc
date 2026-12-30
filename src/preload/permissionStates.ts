import { contextBridge, ipcRenderer } from 'electron'
import { tabInit } from './tabInit'

type State = 'granted' | 'denied' | 'prompt'
type Snapshot = Record<string, State>
type StagePermissions = (next: Snapshot) => (() => void) | undefined
const frameKey = Symbol.for('openarc.frame-permissions')
type IsolatedWindow = Window & { [frameKey]?: Snapshot }

function frameStates({ notifications, camera, microphone, geolocation }: Snapshot): Snapshot {
  return { notifications, camera, microphone, geolocation }
}

export function reportPermissionStates(updateMedia: ((camera: string, microphone: string) => void) | undefined): void {
  const child = window.top !== window
  const stage = permissionBridge()
  const receive = (_event: Electron.IpcRendererEvent, origin: string, next: Snapshot): void => {
    if (origin !== window.origin) return
    // An ended listener must see the new permission. A change listener must see every revoked track stopped.
    let notify
    try {
      notify = stage?.(next)
    } finally {
      updateMedia?.(next.camera, next.microphone)
    }
    notify?.()
  }
  if (!child || stage) ipcRenderer.on('permission-states', receive)
  if (child && updateMedia) ipcRenderer.on('openarc-frame-media', receive)
}

/**
 * Electron's permission checks are yes/no, so a site that was never asked sees "denied": Notification.permission
 * reads "denied", and navigator.permissions reports camera/microphone as denied, so Meet and Zoom show
 * "blocked" without ever asking. Chrome reports "default" / "prompt" until the user decides; this restores that.
 */
function permissionBridge(): StagePermissions | undefined {
  if (!window.isSecureContext || !/^https?:\/\//.test(window.origin) || !window.top) return
  const top = window.top as IsolatedWindow
  const child = top !== window
  let states: Snapshot
  if (child) {
    // Share only the mirrored keys in the isolated preload world. Avoid a blocking tab-init per iframe.
    if (!location.ancestorOrigins.length || Array.from(location.ancestorOrigins).some(origin => origin !== window.origin)) return
    try {
      const snapshot = top[frameKey]
      if (!snapshot) return
      states = frameStates(snapshot)
    } catch {
      return
    }
  } else {
    if (!/^https?:$/.test(location.protocol)) return
    const initial = tabInit().permissionStates
    if (!initial) return
    states = initial
    top[frameKey] = frameStates(states)
  }
  const update = contextBridge.executeInMainWorld({ func: installPromptStates, args: [states] })
  return next => {
    if (!child) top[frameKey] = frameStates(next)
    return update(next)
  }
}

/** Runs in the page's main world; must be self-contained. */
function installPromptStates(initial: Snapshot): StagePermissions {
  const states = { ...initial }
  if (typeof Notification !== 'undefined') {
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => (states.notifications === 'prompt' ? 'default' : states.notifications) })
    const request = Notification.requestPermission.bind(Notification)
    const normalize = (result: NotificationPermission): NotificationPermission => result === 'denied' && states.notifications === 'prompt' ? 'default' : result
    Notification.requestPermission = (callback?: NotificationPermissionCallback) => {
      // Let Blink validate and invoke the legacy callback. A thrown error is reported independently of the promise.
      if (typeof callback !== 'function') return request(callback).then(normalize)
      let answer: NotificationPermission | undefined
      return request((result) => {
        answer = normalize(result)
        callback(answer)
      }).then((result) => answer ?? normalize(result))
    }
  }
  const statuses = new Map<WeakRef<PermissionStatus>, string>()
  const cleanup = new FinalizationRegistry<WeakRef<PermissionStatus>>((ref) => statuses.delete(ref))
  const dispatch = EventTarget.prototype.dispatchEvent
  const ChangeEvent = Event
  const query = navigator.permissions?.query?.bind(navigator.permissions)
  if (query) navigator.permissions.query = (descriptor: PermissionDescriptor) => {
    if (!descriptor || (typeof descriptor !== 'object' && typeof descriptor !== 'function')) return query(descriptor)
    // Observe Blink's synchronous dictionary reads. Sites can reuse descriptors immediately or supply one-shot getters.
    let requested = ''
    let sysex = false
    const input = new Proxy({} as PermissionDescriptor, {
      get(_target, key) {
        const value = Reflect.get(descriptor, key)
        if (key === 'name' && !requested && typeof value === 'string') requested = value
        if (key === 'sysex') sysex = !!value
        return value
      }
    })
    return query(input).then((status) => {
      // Blink maps a supported user-visible push descriptor to notifications. Worker states follow the same durable site decision.
      const name = status.name === 'notifications' ? 'notifications'
        : requested === 'midi' && sysex ? 'midiSysex'
        : ['accelerometer', 'gyroscope', 'magnetometer', 'ambient-light-sensor'].includes(requested) ? 'sensors' : requested
      const policy = (document as Document & { featurePolicy?: { features(): string[]; allowsFeature(key: string): boolean } }).featurePolicy
      if (policy?.features().includes(requested) && !policy.allowsFeature(requested)) return status
      // Electron authorizes reaching the picker. No choice in that picker grants a subsequent capture.
      if (requested === 'display-capture' && status.state === 'granted') {
        return Object.defineProperty(status, 'state', { configurable: true, value: 'prompt' })
      }
      // Chromium accepts this descriptor without exposing a denied choice or enabling the top-level API.
      if (requested === 'top-level-storage-access' && status.state === 'denied') {
        return Object.defineProperty(status, 'state', { configurable: true, value: 'prompt' })
      }
      // The embedded-site rule does not describe the top document's existing first-party storage.
      if (requested === 'storage-access' && window === window.top && document.hasStorageAccess) {
        return document.hasStorageAccess().then(available => available
          ? Object.defineProperty(status, 'state', { configurable: true, value: 'granted' })
          : status, () => status)
      }
      if (!Object.hasOwn(states, name)) return status
      Object.defineProperty(status, 'state', { configurable: true, get: () => states[name] })
      const ref = new WeakRef(status)
      statuses.set(ref, name)
      cleanup.register(status, ref)
      return status
    })
  }
  return (next) => {
    const changed = new Set<string>()
    for (const key of Object.keys(states)) {
      if (!Object.hasOwn(next, key) || states[key] === next[key]) continue
      states[key] = next[key]
      changed.add(key)
    }
    if (!changed.size) return
    const pending: PermissionStatus[] = []
    for (const [ref, name] of statuses) {
      const status = ref.deref()
      if (!status) statuses.delete(ref)
      else if (changed.has(name)) pending.push(status)
    }
    if (!pending.length) return
    return () => {
      for (const status of pending) dispatch.call(status, new ChangeEvent('change'))
    }
  }
}
