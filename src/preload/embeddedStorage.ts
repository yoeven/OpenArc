import { contextBridge, ipcRenderer } from 'electron'

// Chromium skips DevTools overrides for Cookie Store change events. Check access
// in the isolated world before forwarding changes to a private embedded page.
function filterCookieChanges(available: () => Promise<boolean>): void {
  const partitioned = (item: CookieListItem) => (item as CookieListItem & { partitioned?: boolean }).partitioned === true
  window.cookieStore?.addEventListener('change', event => {
    if (!event.isTrusted || (event.changed.every(partitioned) && event.deleted.every(partitioned))) return
    event.stopImmediatePropagation()
    void document.hasStorageAccess().then(ok => ok && available()).then(allowed => {
      if (allowed) return void window.cookieStore.dispatchEvent(event)
      const changed = event.changed.filter(partitioned)
      const deleted = event.deleted.filter(partitioned)
      if (changed.length || deleted.length) window.cookieStore.dispatchEvent(new CookieChangeEvent('change', { changed, deleted }))
    }).catch(() => {})
  }, true)
}

/** Blink cannot see the session's network filter. Never override a native refusal or expose other sites' choices. */
export function provideEmbeddedStorage(): void {
  if (process.isMainFrame || !/^https?:\/\//.test(window.origin)) return
  let pending: Promise<boolean> | undefined
  const available = (): Promise<boolean> => pending ??= ipcRenderer.invoke('embedded-cookie-access').then(Boolean, () => false).finally(() => { pending = undefined })
  if (process.argv.includes('--openarc-private')) {
    if (window.isSecureContext) filterCookieChanges(available)
    ipcRenderer.send('private-cookie-frame-ready')
  }
  if (!window.isSecureContext) return
  const update = contextBridge.executeInMainWorld({
    func: (permitted: typeof available) => {
      const doc = Document.prototype as Document & { hasUnpartitionedCookieAccess?: () => Promise<boolean> }
      const hasAccess = doc.hasStorageAccess
      if (hasAccess) {
        const check = function(this: Document): Promise<boolean> {
          return hasAccess.call(this).then(ok => ok && this === document ? permitted() : ok)
        }
        doc.hasStorageAccess = check
        if (doc.hasUnpartitionedCookieAccess) doc.hasUnpartitionedCookieAccess = check
      }
      // Electron doesn't notify live PermissionStatus objects about changes to our per-site rules.
      const statuses = new Set<WeakRef<PermissionStatus>>()
      const cleanup = new FinalizationRegistry<WeakRef<PermissionStatus>>(ref => statuses.delete(ref))
      const dispatch = EventTarget.prototype.dispatchEvent
      const ChangeEvent = Event
      let granted = false
      let revision = 0
      const query = navigator.permissions?.query?.bind(navigator.permissions)
      if (query) navigator.permissions.query = descriptor => {
        const started = revision
        return query(descriptor).then(status => {
          // Denied and undecided pairs are indistinguishable to the embedded site.
          const name: string = status.name
          if (name === 'top-level-storage-access' && status.state === 'denied') {
            Object.defineProperty(status, 'state', { configurable: true, value: 'prompt' })
          } else if (name === 'storage-access') {
            if (started === revision) granted = status.state === 'granted'
            Object.defineProperty(status, 'state', { configurable: true, get: () => granted ? 'granted' : 'prompt' })
            const ref = new WeakRef(status)
            statuses.add(ref)
            cleanup.register(status, ref)
          }
          return status
        })
      }
      return async () => {
        if (!statuses.size) return
        const started = ++revision
        const current = await query({ name: 'storage-access' as PermissionName })
        const allowed = current.state === 'granted'
        if (started !== revision || granted === allowed) return
        granted = allowed
        for (const ref of [...statuses]) {
          const status = ref.deref()
          if (status) dispatch.call(status, new ChangeEvent('change'))
        }
      }
    },
    args: [available]
  })
  ipcRenderer.on('embedded-storage-refresh', (_event, origin: string) => {
    if (origin === window.origin) void update().catch(() => {})
  })
}
