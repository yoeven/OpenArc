import { contextBridge, ipcRenderer } from 'electron'

// Incognito workers can observe a pending decision, but keep Blink's native denial
// of notification delivery. They never receive a subscription or extension bridge.
function undecidedWorker(): () => void {
  let state: PermissionState = 'prompt'
  const statuses = new Set<WeakRef<PermissionStatus>>()
  const cleanup = new FinalizationRegistry<WeakRef<PermissionStatus>>(ref => statuses.delete(ref))
  const apply = Reflect.apply
  const dispatch = EventTarget.prototype.dispatchEvent
  const own = Object.defineProperty
  if (navigator.permissions) navigator.permissions.query = new Proxy(navigator.permissions.query, {
    async apply(native, target, args) {
      const status = await apply(native, target, args) as PermissionStatus
      if (state === 'prompt' && status.name === 'notifications') {
        own(status, 'state', { configurable: true, get: () => state })
        const ref = new WeakRef(status)
        statuses.add(ref)
        cleanup.register(status, ref)
      }
      return status
    }
  })
  if (typeof PushManager !== 'undefined') PushManager.prototype.permissionState = new Proxy(PushManager.prototype.permissionState, {
    async apply(native, target, args) {
      await apply(native, target, args)
      return state
    }
  })
  return () => {
    state = 'denied'
    for (const ref of statuses) {
      const status = ref.deref()
      if (status) dispatch.call(status, new Event('change'))
    }
    statuses.clear()
  }
}

if (process.type === 'service-worker' && ipcRenderer.sendSync('openarc-private-undecided') === true) {
  const deny = contextBridge.executeInMainWorld({ func: undecidedWorker, args: [] })
  ipcRenderer.once('openarc-private-denied', () => deny())
}
