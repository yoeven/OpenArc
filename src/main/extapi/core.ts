import { app, ipcMain, type BaseWindow, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronChromeExtensions } from 'electron-chrome-extensions'
import type { ExtensionSiteAccess } from '@shared/actions'
import { declaredPermissions } from '../extensionAccess'

/**
 * What every extension API module in this folder is given.
 *
 * Calls arrive over electron-chrome-extensions' router: `chrome.tabs.get(1)` in an extension is `handle('tabs.get', …)`
 * here, under Chrome's own name, and an error thrown here is the promise rejection (or `runtime.lastError`) there.
 * Events go the other way with `send`.
 */

export interface ApiEvent {
  type: 'frame' | 'service-worker'
  /** The page's webContents, or the service worker. */
  sender: WebContents | Electron.ServiceWorkerMain
  extension: Electron.Extension
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (event: ApiEvent, ...args: any[]) => unknown

interface Listener {
  type: 'frame' | 'service-worker'
  extensionId: string
  host?: WebContents
}
interface Router {
  handlers: Map<string, { callback: Handler }>
  listeners: Map<string, Listener[]>
  handle(name: string, callback: Handler, opts?: { extensionContext?: boolean; allowRemote?: boolean; permission?: string }): void
  getHandler(name: string): { callback: Handler }
  sendEvent(extensionId: string | undefined, name: string, ...args: unknown[]): void
  addListener(listener: Listener, extensionId: string, eventName: string): void
}
interface LibraryInternals {
  ctx: {
    router: Router
    store: {
      tabs: Set<WebContents>
      on(event: 'tab-added', listener: (wc: WebContents) => void): void
      getTabById(id: number): WebContents | undefined
      getWindowById(id: number): BaseWindow | undefined
      getCurrentWindow(): BaseWindow | undefined
      getLastFocusedWindow(): BaseWindow | undefined
      getActiveTabFromWindow(win: BaseWindow): WebContents | undefined
      getActiveTabOfCurrentWindow(): WebContents | undefined
      tabDetailsCache: Map<number, Record<string, unknown>>
      lastFocusedWindowId?: number
    }
  }
  api: { tabs: { getTabDetails(wc: WebContents): Record<string, unknown> }; contextMenus: Record<string, unknown>; browserAction: Record<string, unknown>; notifications: Record<string, unknown> }
}

export interface ExtApi {
  readonly disposed: boolean
  onDispose(cleanup: () => void): void
  track<T>(registry: Set<T>, item: T): void
  dispose(): void
  profileId: string
  ses: Session
  library: ElectronChromeExtensions
  internals: LibraryInternals
  handle(name: string, callback: Handler): void
  /** Answers every call whose name starts with `prefix`; the handler gets the rest of the name first. */
  handleUnder(prefix: string, callback: (event: ApiEvent, rest: string, ...args: unknown[]) => unknown): void
  /** The handler registered under `name`, to wrap it. */
  handlerFor(name: string): Handler | undefined
  /** To every context of one extension that listens for the event; to all extensions when the id is undefined. */
  send(extensionId: string | undefined, name: string, ...args: unknown[]): void
  /** The same event with arguments made for each listening extension (what it may see differs with its permissions). */
  sendEach(name: string, build: (extension: Electron.Extension) => unknown[] | null): void
  /** Events under this prefix are OpenArc's to send: the library's own are dropped. */
  own(prefix: string): void
  /** Rewrites the arguments of an event the library sends. */
  mapEvent(name: string, map: (args: unknown[], extensionId: string | undefined) => unknown[]): void
  /** True when any extension listens for an event under the prefix. */
  listened(prefix: string): boolean
  /** Ids of the extensions with a listener for the event. */
  listening(name: string): string[]
  /** Called whenever a context starts listening for the event. */
  onListen(name: string, callback: (extensionId: string) => void): void
  /** `replace` commits before publishing a change and propagates write failures to the caller. */
  file<T>(name: string, initial: T): { data: T; save(): void; replace(next: T): void; readonly unreadable: boolean }
  extension(id: string): Electron.Extension | undefined
  /** True when the extension holds the permission: its manifest requires it, or lists it as optional and the user has granted it. */
  has(extension: Electron.Extension, permission: string): boolean
  /** Replaced by extensionApis.ts with the optional API permissions the user has granted an extension. */
  granted(extension: Electron.Extension): string[]
  /** True when the extension holds host access to the URL (its manifest's, and what the user granted since). */
  canAccess(extension: Electron.Extension, url: string): boolean
  /**
   * True when the extension may touch this address in this tab: it holds host access to it, or it asks for `activeTab`,
   * the user has used it on the tab since the tab came to this site, and the address belongs to that site.
   */
  canAccessIn(extension: Electron.Extension, wc: WebContents, url: string): boolean
  /** What the user has granted an extension (or all of them) changed: what `canAccess` remembered is dropped, and those who asked with `onAccessChanged` are told. */
  accessChanged(extensionId?: string): void
  onAccessChanged(callback: (extensionId?: string) => void): void
  /** Replaced by extensionApis.ts with the host patterns an extension holds now. */
  origins(extension: Electron.Extension): string[]
  siteAccess(extension: Electron.Extension): ExtensionSiteAccess | undefined
  /** Includes required and previously approved hosts, never unapproved optional declarations. */
  requestedOrigins(extension: Electron.Extension): string[]
  onInvoked(callback: (id: string, wc: WebContents) => void): void
  /** Called when an extension is uninstalled, to drop what was kept for it. */
  onForget(callback: (extensionId: string) => void): void
}

const apis = new Map<string, { forget: ((extensionId: string) => void)[] }>()

// ---------------------------------------------------------------------------
// User gestures
// ---------------------------------------------------------------------------

/** Chrome's transient activation lasts this long. */
const GESTURE_MS = 5000
const lastGesture = new WeakMap<Session, { at: number; extensionId?: string }>()
let gestureIpc = false

/**
 * The user just did something an extension may act on: clicked its button, a menu item of its, a notification, used a
 * shortcut, or clicked or typed in a page (reported by the preloads, at most once a second).
 */
export function noteUserGesture(ses: Session, extensionId?: string): void {
  lastGesture.set(ses, { at: Date.now(), extensionId })
}

/**
 * Chrome lets some calls through only "during a user gesture" (permissions.request, sidePanel.open), and carries the
 * gesture from the click through messages to the worker that makes the call. That path can't be followed here (the
 * messaging is Chromium's own). A page gesture stays in its session, an extension gesture in that extension.
 */
export function duringUserGesture(ses: Session, extensionId: string): boolean {
  const gesture = lastGesture.get(ses)
  return !!gesture && (!gesture.extensionId || gesture.extensionId === extensionId) && Date.now() - gesture.at < GESTURE_MS
}

const invoked = new WeakMap<WebContents, Map<string, string>>()
const onInvoke = new WeakMap<Session, (id: string, wc: WebContents) => void>()
const leftFor = new WeakMap<WebContents, Map<string, string>>()
const originOf = (wc: WebContents): string => {
  try {
    return new URL(wc.getURL()).origin
  } catch {
    return ''
  }
}
/** Chrome ends the grant when the tab goes to another site, and going back there does not bring it back. */
const endGrants = (wc: WebContents): void => {
  const made = invoked.get(wc)
  if (!made?.size) return
  const origin = originOf(wc)
  for (const [id, grantedOn] of made) {
    if (grantedOn === origin) continue
    made.delete(id)
    let to = leftFor.get(wc)
    if (!to) leftFor.set(wc, (to = new Map()))
    to.set(id, wc.getURL())
  }
}

/** The user used the extension on this tab: clicked its button there, an item of its in the page's menu, or pressed a shortcut of its. */
export function noteInvoked(extensionId: string, wc: WebContents | null | undefined): void {
  if (!wc || wc.isDestroyed()) return
  let byExtension = invoked.get(wc)
  if (!byExtension) {
    invoked.set(wc, (byExtension = new Map()))
    wc.on('did-navigate', () => endGrants(wc))
    wc.on('render-process-gone', () => {
      invoked.get(wc)?.clear()
      leftFor.delete(wc)
    })
  }
  byExtension.set(extensionId, originOf(wc))
  leftFor.get(wc)?.delete(extensionId)
  onInvoke.get(wc.session)?.(extensionId, wc)
}

/** Chrome's `activeTab` grant: it holds until the tab goes to another site. */
export function wasInvoked(extensionId: string, wc: WebContents): boolean {
  // Whoever asks may be hearing of the navigation before the listener above does.
  endGrants(wc)
  return !!invoked.get(wc)?.has(extensionId)
}

/**
 * Chrome 152 still tells the extension where the tab went in the update that ends its grant (`tabs.onUpdated` with the
 * new address), and nothing after it. True once, for that address.
 */
export function sawLeaving(extensionId: string, wc: WebContents, url: string): boolean {
  endGrants(wc)
  const to = leftFor.get(wc)
  if (to?.get(extensionId) !== url) return false
  to.delete(extensionId)
  return true
}

/** A frame's address as Chrome judges access to it: an empty or inline frame counts as the page that made it. */
export function frameAddress(frame: { url: string; origin: string }): string {
  return /^(about|blob|data):/i.test(frame.url) || !frame.url ? `${frame.origin}/` : frame.url
}

/** An extension was uninstalled from a profile: nothing kept for it may meet a later install of it. */
export function forgetExtension(profileId: string, extensionId: string): void {
  for (const callback of apis.get(profileId)?.forget ?? []) {
    try {
      callback(extensionId)
    } catch (err) {
      console.warn(`Extension data not dropped: ${(err as Error).message}`)
    }
  }
}

export function createExtApi(profileId: string, ses: Session, library: ElectronChromeExtensions): ExtApi {
  const internals = library as unknown as LibraryInternals
  const { router } = internals.ctx
  const dir = join(app.getPath('userData'), 'Profiles', profileId)

  const prefixes: [string, (event: ApiEvent, rest: string, ...args: unknown[]) => unknown][] = []
  const getHandler = router.getHandler.bind(router)
  router.getHandler = (name) => {
    if (router.handlers.has(name)) return getHandler(name)
    const under = prefixes.find(([prefix]) => name.startsWith(prefix))
    if (!under) return getHandler(name)
    return { callback: (event, ...args) => under[1](event, name.slice(under[0].length), ...args), extensionContext: true, allowRemote: false } as { callback: Handler }
  }

  // The library speaks of `browserAction`; extensions are given Chrome's current name.
  const sendEvent = router.sendEvent.bind(router)
  const owned: string[] = []
  const maps = new Map<string, (args: unknown[], extensionId: string | undefined) => unknown[]>()
  router.sendEvent = (extensionId, raw, ...args) => {
    const name = raw.startsWith('browserAction.') ? `action.${raw.slice(14)}` : raw
    if (owned.some((prefix) => name.startsWith(prefix))) return
    const map = maps.get(name)
    sendEvent(extensionId, name, ...(map ? map(args, extensionId) : args))
  }

  for (const [name, handler] of [...router.handlers]) if (name.startsWith('browserAction.')) router.handlers.set(`action.${name.slice(14)}`, handler)

  const watchers = new Map<string, ((extensionId: string) => void)[]>()
  const addListener = router.addListener.bind(router)
  router.addListener = (listener, extensionId, eventName) => {
    // The extension can go away while its registration is in flight. The library throws for one that is gone.
    if (!ses.extensions.getExtension(extensionId)) return
    addListener(listener, extensionId, eventName)
    for (const callback of watchers.get(eventName) ?? []) callback(extensionId)
  }

  if (!gestureIpc) {
    gestureIpc = true
    ipcMain.on('openarc-user-gesture', ({ sender, senderFrame }) => {
      if (!senderFrame || sender.isDestroyed()) return
      const url = senderFrame.url
      const extension = /^chrome-extension:\/\/([a-p]{32})\//.exec(url)?.[1]
      if (extension || /^(https?|file):/.test(url)) noteUserGesture(sender.session, extension)
    })
  }

  const forget: ((extensionId: string) => void)[] = []
  const accessWatchers: ((extensionId?: string) => void)[] = []
  apis.set(profileId, { forget })
  const access = new Map<string, ((url: string) => boolean)[]>()

  const cleanup = new Set<() => void>()
  let disposed = false
  const api: ExtApi = {
    get disposed() { return disposed },
    onDispose: fn => { cleanup.add(fn) },
    track: (registry, item) => {
      registry.add(item)
      cleanup.add(() => registry.delete(item))
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      apis.delete(profileId)
      lastGesture.delete(ses)
      onInvoke.delete(ses)
      for (const release of cleanup) {
        try { release() } catch (err) { console.warn('Extension cleanup failed', err) }
      }
      cleanup.clear()
    },
    profileId,
    ses,
    library,
    internals,
    handle: (name, callback) => router.handle(name, callback),
    handleUnder: (prefix, callback) => void prefixes.push([prefix, callback]),
    handlerFor: (name) => router.handlers.get(name)?.callback,
    send: (extensionId, name, ...args) => sendEvent(extensionId, name, ...args),
    sendEach: (name, build) => {
      for (const id of new Set((router.listeners.get(name) ?? []).map((l) => l.extensionId))) {
        const extension = ses.extensions.getExtension(id)
        const args = extension && build(extension)
        if (args) sendEvent(id, name, ...args)
      }
    },
    own: (prefix) => void owned.push(prefix),
    mapEvent: (name, map) => void maps.set(name, map),
    listened: (prefix) => {
      for (const [name, list] of router.listeners) if (list.length && name.startsWith(prefix)) return true
      return false
    },
    listening: (name) => [...new Set((router.listeners.get(name) ?? []).map((l) => l.extensionId))],
    onListen: (name, callback) => void watchers.set(name, [...(watchers.get(name) ?? []), callback]),
    file: <T>(name: string, initial: T) => {
      const path = join(dir, name)
      const box = {
        data: initial,
        unreadable: false,
        replace: (next: T): void => {
          if (disposed || box.unreadable) throw new Error('Extension storage is unavailable.')
          const temp = path + '.' + randomUUID()
          try {
            mkdirSync(dir, { recursive: true })
            writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
            renameSync(temp, path)
            box.data = next
          } catch {
            try { rmSync(temp, { force: true }) } catch {}
            throw new Error('Could not save extension storage.')
          }
        },
        save: (): void => {
          if (disposed) return
          const temp = path + '.' + randomUUID()
          try {
            mkdirSync(dir, { recursive: true })
            writeFileSync(temp, JSON.stringify(box.data), { flag: 'wx', mode: 0o600 })
            renameSync(temp, path)
          } catch (err) {
            try { rmSync(temp, { force: true }) } catch {}
            console.warn(`${name} not saved: ${(err as Error).message}`)
          }
        }
      }
      try {
        box.data = JSON.parse(readFileSync(path, 'utf8')) as T
      } catch (err) {
        box.unreadable = (err as NodeJS.ErrnoException).code !== 'ENOENT'
      }
      return box
    },
    extension: (id) => ses.extensions.getExtension(id) ?? undefined,
    has: (extension, permission) => {
      // As published: an optional permission is loaded as a required one when its API is Electron's own (extensionAccess.ts).
      const declared = declaredPermissions(extension)
      return declared.permissions.includes(permission) || (declared.optionalPermissions.includes(permission) && api.granted(extension).includes(permission))
    },
    granted: () => [],
    canAccess: (extension, url) => {
      if (url.startsWith(extension.url)) return true
      let tests = access.get(extension.id)
      if (!tests) {
        tests = api.origins(extension).map((pattern) => patternTest(pattern)).filter((test): test is (url: string) => boolean => !!test)
        access.set(extension.id, tests)
      }
      return tests.some((test) => test(url))
    },
    canAccessIn: (extension, wc, url) => {
      if (wc.session !== ses) return false
      if (api.canAccess(extension, url)) return true
      if (!wasInvoked(extension.id, wc)) return false
      try {
        const origin = originOf(wc)
        if (origin === 'null' || new URL(url).origin !== origin) return false
        if (declaredPermissions(extension).activeTab) return true
        const choice = api.siteAccess(extension)
        return !!choice && choice.mode !== 'all' && /^https?:\/\//.test(url) && matchesAny(api.requestedOrigins(extension), url)
      } catch {
        return false
      }
    },
    accessChanged: (extensionId) => {
      if (extensionId) access.delete(extensionId)
      else access.clear()
      for (const callback of accessWatchers) callback(extensionId)
    },
    onAccessChanged: (callback) => void accessWatchers.push(callback),
    siteAccess: () => undefined,
    requestedOrigins: extension => declaredPermissions(extension).origins,
    onInvoked: callback => onInvoke.set(ses, callback),
    origins: (extension) => {
      const manifest = extension.manifest as { manifest_version?: number; permissions?: unknown[]; host_permissions?: unknown[] }
      return ((manifest.manifest_version === 3 ? manifest.host_permissions : manifest.permissions) ?? []).filter((p): p is string => typeof p === 'string' && (p === '<all_urls>' || p.includes('://')))
    },
    onForget: (callback) => void forget.push(callback)
  }
  ses.extensions.on('extension-loaded', (_e, extension) => void access.delete(extension.id))
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    access.delete(extension.id)
    if (lastGesture.get(ses)?.extensionId === extension.id) lastGesture.delete(ses)
    for (const wc of internals.ctx.store.tabs) {
      invoked.get(wc)?.delete(extension.id)
      leftFor.get(wc)?.delete(extension.id)
    }
  })
  return api
}

// ---------------------------------------------------------------------------
// Match patterns (https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns)
// ---------------------------------------------------------------------------

const compiled = new Map<string, ((url: string) => boolean) | null>()
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A test for one match pattern, or null when the pattern is not a valid one. */
export function patternTest(pattern: string): ((url: string) => boolean) | null {
  if (compiled.has(pattern)) return compiled.get(pattern)!
  let test: ((url: string) => boolean) | null = null
  if (pattern === '<all_urls>') test = (url) => /^(https?|wss?|file|ftp|chrome-extension):/i.test(url)
  else {
    const m = /^(\*|https?|wss?|file|ftp|chrome-extension|chrome|data|urn|uuid-in-package):\/\/(\*|(?:\*\.)?(?:\[[^\]/]+\]|[^/*:]+))?(?::(\d+|\*))?(\/.*)$/i.exec(pattern)
    if (m && (m[2] !== undefined || m[1].toLowerCase() === 'file')) {
      const scheme = m[1].toLowerCase()
      const host = (m[2] ?? '').toLowerCase()
      const port = m[3]
      const path = new RegExp(`^${m[4].split('*').map(literal).join('.*')}$`)
      test = (raw) => {
        let u: URL
        try {
          u = new URL(raw)
        } catch {
          return false
        }
        const s = u.protocol.slice(0, -1)
        if (scheme === '*' ? !['http', 'https', 'ws', 'wss'].includes(s) : s !== scheme) return false
        if (scheme !== 'file') {
          const h = u.hostname.toLowerCase()
          if (host !== '*' && !(host.startsWith('*.') ? h === host.slice(2) || h.endsWith(host.slice(1)) : h === host)) return false
          if (port && port !== '*' && (u.port || (s === 'https' || s === 'wss' ? '443' : '80')) !== port) return false
        }
        return path.test(u.pathname + u.search)
      }
    }
  }
  // Extensions can supply new URL patterns on every query.
  if (compiled.size >= 4096) compiled.clear()
  compiled.set(pattern, test)
  return test
}

export function matchesAny(patterns: string[], url: string): boolean {
  return patterns.some((pattern) => patternTest(pattern)?.(url))
}
