import { ipcMain, webFrameMain, WebContentsView, type Session, type WebContents, type WebFrameMain } from 'electron'
import { isDeepStrictEqual } from 'node:util'
import { contentKey } from '../extensionAccess'
import type { ApiEvent, ExtApi } from './core'

/**
 * Events and storage that Electron leaves out for extension service workers.
 *
 * - Electron fires `storage.onChanged` and `alarms.onAlarm` into extension pages but never into a service worker
 *   (checked on a bare Electron 44 app). So each extension whose worker listens gets a hidden page of its own, its
 *   `manifest.json`, which hears them and passes them on. A made-up URL can't be served: `chrome-extension://` is not
 *   open to `protocol.handle` for navigations.
 * - `runtime.onInstalled` and `runtime.onStartup` are never fired by Electron at all.
 * - `storage.sync` and `storage.managed`: Electron has no backend. `sync` is a store of its own here, with Chrome's
 *   quotas, kept on this Mac only (OpenArc has no account to sync through).
 */

const relayHosts = new Map<number, (name: string, ...args: unknown[]) => void>()
let relayIpc = false

type Items = Record<string, unknown>

/**
 * chrome.storage.sync and chrome.storage.managed for content scripts. A content script has no way to the browser of its
 * own; the shim OpenArc puts in each extension (src/main/extensionAccess.ts) talks to the page's preload
 * (src/preload/tab.ts) over events named by the extension's key, and the preload asks here.
 */
interface ContentBridge {
  key(extensionId: string): string | null
  call(sender: WebContents, extensionId: string, area: string, method: string, args: unknown[]): unknown
  watch(frame: WebFrameMain | null, extensionId: string): void
  /** The extension's key and whether it holds `storage` now; the frame is told when that changes. */
  permissions(frame: WebFrameMain | null, extensionId: string): { key: string; storage: boolean } | null
}
const contentBridges = new Map<Session, ContentBridge>()
const CONTENT_METHODS: Record<string, string[]> = {
  sync: ['get', 'getKeys', 'getBytesInUse', 'set', 'remove', 'clear', 'setAccessLevel', 'seeded', 'seed'],
  managed: ['get', 'getKeys', 'getBytesInUse', 'set', 'remove', 'clear', 'setAccessLevel']
}
// A WebFrameMain wrapper can outlive its page or be collected while its frame is still live.
type FrameTargets = Map<number, { processId: number; frameToken: string }>
type ContentFrames = Map<string, FrameTargets>
function visitFrames(subscriptions: ContentFrames, id: string, send?: (frame: WebFrameMain) => void): void {
  const frames = subscriptions.get(id)
  if (!frames) return
  for (const [node, { processId, frameToken }] of frames) {
    try {
      const frame = webFrameMain.fromFrameToken(processId, frameToken)
      if (frame && !frame.isDestroyed() && !frame.detached && frame.frameTreeNodeId === node) {
        send?.(frame)
        continue
      }
    } catch {
      // A navigation can detach the frame before the send.
    }
    frames.delete(node)
  }
  if (!frames.size) subscriptions.delete(id)
}
function subscribeFrame(subscriptions: ContentFrames, id: string, frame: WebFrameMain): boolean {
  try {
    if (frame.isDestroyed() || frame.detached) return false
    const { frameTreeNodeId, processId, frameToken } = frame
    const frames: FrameTargets = subscriptions.get(id) ?? new Map()
    // Bound stale addresses even if the permission or storage never changes.
    if (frames.size && frames.size % 256 === 0 && !frames.has(frameTreeNodeId)) visitFrames(subscriptions, id)
    frames.set(frameTreeNodeId, { processId, frameToken })
    subscriptions.set(id, frames)
    return true
  } catch {
    return false
  }
}
let contentIpc = false
function listenForContentScripts(): void {
  if (contentIpc) return
  contentIpc = true
  ipcMain.handle('openarc-content-key', (event, extensionId: unknown) => contentBridges.get(event.sender.session)?.key(String(extensionId)) ?? null)
  ipcMain.handle('openarc-content-storage', (event, extensionId: unknown, area: unknown, method: unknown, args: unknown) => {
    const bridge = contentBridges.get(event.sender.session)
    if (!bridge) throw new Error(`"${String(area)}" is not available in this instance of Chrome`)
    return bridge.call(event.sender, String(extensionId), String(area), String(method), Array.isArray(args) ? args : [])
  })
  ipcMain.on('openarc-content-storage-watch', (event, extensionId: unknown) => contentBridges.get(event.sender.session)?.watch(event.senderFrame, String(extensionId)))
  // Answered at once: a content script's first line may read chrome.storage.
  ipcMain.on('openarc-content-permissions', (event, extensionId: unknown) => {
    try {
      event.returnValue = contentBridges.get(event.sender.session)?.permissions(event.senderFrame, String(extensionId)) ?? null
    } catch {
      event.returnValue = null
    }
  })
}
const SYNC = { QUOTA_BYTES: 102400, QUOTA_BYTES_PER_ITEM: 8192, MAX_ITEMS: 512 }

export function setupEvents(api: ExtApi): { loaded(): void } {
  const { ses } = api

  // -------------------------------------------------------------------------
  // The relay page
  // -------------------------------------------------------------------------

  if (!relayIpc) {
    relayIpc = true
    ipcMain.on('openarc-extension-relay', (event, name: string, ...args: unknown[]) => relayHosts.get(event.sender.id)?.(name, ...args))
  }
  // A relay owns either a live view or a pending retry. Its disposer also identifies the current attempt.
  const relays = new Map<string, () => void>()
  const retryDelays = [500, 2000]
  const wanted = api.file<string[]>('extension-relays.json', [])
  const closeRelay = (id: string): void => {
    const close = relays.get(id)
    relays.delete(id)
    close?.()
  }
  api.onDispose(() => {
    contentBridges.delete(ses)
    watchers.clear()
    gated.clear()
    for (const id of relays.keys()) closeRelay(id)
  })
  const openRelay = (extension: Electron.Extension, attempt = 0): void => {
    const { id } = extension
    if (api.disposed || relays.has(id) || !api.extension(id)) return
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true } })
    const wc: WebContents = view.webContents
    const host = wc.id
    const close = (): void => {
      clearTimeout(ready)
      relayHosts.delete(host)
      if (!wc.isDestroyed()) view.webContents.close()
    }
    const failed = (reason: string): void => {
      if (relays.get(id) !== close) return
      closeRelay(id)
      if (api.disposed || !api.extension(id)) return
      if (attempt >= retryDelays.length) return console.warn(`Extension event relay for ${extension.name} did not load: ${reason}`)
      const timer = setTimeout(() => {
        if (relays.get(id) !== cancel) return
        relays.delete(id)
        const current = !api.disposed && api.extension(id)
        if (current) openRelay(current, attempt + 1)
      }, retryDelays[attempt])
      const cancel = (): void => clearTimeout(timer)
      relays.set(id, cancel)
    }
    const ready = setTimeout(() => failed('No response from the extension page'), 10000)
    relays.set(id, close)
    relayHosts.set(host, (name, ...args) => {
      if (name === 'ready') return clearTimeout(ready)
      // Electron loads these optional permissions as required, so the relay still hears events after revocation.
      const current = api.extension(id)
      if (!current) return
      if (name === 'storage.onChanged' && api.has(current, 'storage')) api.send(id, 'storage.relayed', ...args)
      else if (name === 'alarms.onAlarm' && api.has(current, 'alarms')) api.send(id, 'alarms.onAlarm', ...args)
    })
    wc.setAudioMuted(true)
    wc.once('render-process-gone', () => failed('Renderer exited'))
    wc.once('destroyed', () => failed('Page closed'))
    wc.loadURL(`${extension.url}manifest.json#openarc-relay`).catch((err: Error) => failed(err.message))
  }
  api.handle('events.relay', ({ extension }) => {
    if (!wanted.data.includes(extension.id)) {
      wanted.data.push(extension.id)
      wanted.save()
    }
    openRelay(extension)
  })
  ses.extensions.on('extension-unloaded', (_e, extension) => closeRelay(extension.id))
  ses.extensions.on('extension-ready', (_e, extension) => {
    if (wanted.data.includes(extension.id)) openRelay(extension)
  })

  // -------------------------------------------------------------------------
  // runtime.onInstalled / onStartup
  // -------------------------------------------------------------------------

  const known = api.file<{ versions: Record<string, string> } | null>('extension-versions.json', null)
  // The first launch with this record: what is already installed was installed long ago, and must not be told "install" again
  // (every extension would open its welcome page).
  const adopting = known.data === null
  const versions = (known.data ??= { versions: {} }).versions
  let starting = true
  const pending = new Map<string, { installed?: Record<string, unknown>; startup?: boolean }>()
  /** Extensions whose `sync` storage was an alias of `local` before OpenArc kept it apart: theirs is copied over once. */
  const legacySync = api.file<string[]>('extension-sync-legacy.json', [])

  ses.extensions.on('extension-loaded', (_e, extension) => {
    const before = versions[extension.id]
    const entry: { installed?: Record<string, unknown>; startup?: boolean } = { startup: starting }
    if (before === undefined && adopting && starting) {
      versions[extension.id] = extension.version
      known.save()
      if (!legacySync.data.includes(extension.id)) {
        legacySync.data.push(extension.id)
        legacySync.save()
      }
    } else if (before === undefined) entry.installed = { reason: 'install' }
    else if (before !== extension.version) entry.installed = { reason: 'update', previousVersion: before }
    pending.set(extension.id, entry)
  })
  // Delivered when the extension's background starts listening, so it can't be missed; kept for the next launch if it never does.
  api.onListen('runtime.onInstalled', (id) => {
    const entry = pending.get(id)
    const extension = api.extension(id)
    if (!entry?.installed || !extension) return
    const details = entry.installed
    entry.installed = undefined
    versions[id] = extension.version
    known.save()
    setTimeout(() => api.send(id, 'runtime.onInstalled', details), 0)
  })
  api.onListen('runtime.onStartup', (id) => {
    const entry = pending.get(id)
    if (!entry?.startup) return
    entry.startup = false
    setTimeout(() => api.send(id, 'runtime.onStartup'), 0)
  })

  // -------------------------------------------------------------------------
  // storage.sync and storage.managed
  // -------------------------------------------------------------------------

  const sync = api.file<Record<string, Items>>('extension-sync-storage.json', {})
  const restricted = api.file<Record<string, string[]>>('extension-storage-access.json', {})
  const dictionary = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value)
  const accessReady = !restricted.unreadable && dictionary(restricted.data) &&
    Object.values(restricted.data).every(areas => Array.isArray(areas) && areas.every(area => area === 'sync' || area === 'managed'))
  const contentAllowed = (id: string, area: string): boolean => accessReady && !restricted.data[id]?.includes(area)
  const handle = (name: string, run: Parameters<ExtApi['handle']>[1]): void => {
    api.handle(name, (event, ...args) => {
      const current = api.extension(event.extension.id)
      if (api.disposed || !current || !api.has(current, 'storage')) throw new Error(`'${name}' is not available in this context.`)
      if (name.startsWith('storage.sync.') && (sync.unreadable || !dictionary(sync.data) || (Object.hasOwn(sync.data, current.id) && !dictionary(sync.data[current.id])))) {
        throw new Error('Extension storage is unavailable.')
      }
      return run(event, ...args)
    })
  }
  for (const area of ['sync', 'managed']) {
    handle(`storage.${area}.setAccessLevel`, ({ extension: { id } }, options?: { accessLevel?: string }) => {
      const level = options?.accessLevel
      if (level !== 'TRUSTED_CONTEXTS' && level !== 'TRUSTED_AND_UNTRUSTED_CONTEXTS') throw new Error('Invalid storage access level.')
      if (!accessReady) throw new Error('Extension storage is unavailable.')
      if (contentAllowed(id, area) === (level === 'TRUSTED_AND_UNTRUSTED_CONTEXTS')) return
      const areas = new Set(restricted.data[id])
      if (level === 'TRUSTED_CONTEXTS') areas.add(area)
      else areas.delete(area)
      const next = { ...restricted.data }
      if (areas.size) next[id] = [...areas]
      else delete next[id]
      restricted.replace(next)
    })
  }
  const size = (key: string, value: unknown): number => Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value))
  const pick = (items: Items, keys: unknown): Items => {
    if (keys === null || keys === undefined) return { ...items }
    if (typeof keys === 'string') return Object.hasOwn(items, keys) ? { [keys]: items[keys] } : {}
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => typeof k === 'string' && Object.hasOwn(items, k)).map((k) => [k, items[k]]))
    if (typeof keys === 'object') return Object.fromEntries(Object.entries(keys as Items).map(([k, fallback]) => [k, Object.hasOwn(items, k) ? items[k] : fallback]))
    throw new Error('Error in invocation of storage.get(optional [string|array|object] keys, function callback): No matching signature.')
  }
  const names = (keys: unknown): string[] => (typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [])
  /** Frames whose content scripts listen for changes, by extension. */
  const watchers: ContentFrames = new Map()
  const commit = (id: string, next: Items, changes: Record<string, { oldValue?: unknown; newValue?: unknown }>): void => {
    if (!Object.keys(changes).length) return
    sync.replace({ ...sync.data, [id]: next })
    api.send(id, 'storage.onChanged', changes, 'sync')
    if (contentAllowed(id, 'sync')) visitFrames(watchers, id, frame => frame.send(`openarc-content-storage-changed-${id}`, changes, 'sync'))
  }
  /** Frames whose content scripts wait to hear of a granted or removed `storage`, by extension. */
  const gated: ContentFrames = new Map()
  listenForContentScripts()
  const keys = new Map<string, string | null>()
  ses.extensions.on('extension-loaded', (_e, extension) => void keys.delete(extension.id))
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    watchers.delete(extension.id)
    gated.delete(extension.id)
    keys.delete(extension.id)
  })
  contentBridges.set(ses, {
    key: (id) => {
      const extension = api.extension(id)
      if (!extension) return null
      if (!keys.has(id)) keys.set(id, contentKey(extension.path))
      return keys.get(id) ?? null
    },
    call: (sender, id, area, method, args) => {
      const extension = api.extension(id)
      const handler = extension && Object.hasOwn(CONTENT_METHODS, area) && CONTENT_METHODS[area].includes(method) && api.has(extension, 'storage') ? api.handlerFor(`storage.${area}.${method}`) : undefined
      if (!extension || !handler) throw new Error(`"${area}" is not available in this instance of Chrome`)
      if (!contentAllowed(id, area)) throw new Error('Access to storage is not allowed from this context.')
      if (method === 'setAccessLevel') throw new Error('Context cannot set the storage access level')
      return handler({ type: 'frame', sender, extension } satisfies ApiEvent, ...args)
    },
    watch: (frame, id) => {
      if (!frame || !api.extension(id)) return
      subscribeFrame(watchers, id, frame)
    },
    permissions: (frame, id) => {
      const extension = api.extension(id)
      const key = extension && contentBridges.get(ses)?.key(id)
      if (!extension || !key || !frame || !subscribeFrame(gated, id, frame)) return null
      return { key, storage: api.has(extension, 'storage') }
    }
  })
  // `storage` as an optional permission: Chrome gives a running content script chrome.storage when it is granted, and
  // refuses its calls once it is removed. The shim in the extension does both, told from here.
  api.onAccessChanged((changed) => {
    for (const id of gated.keys()) {
      const extension = changed === undefined || changed === id ? api.extension(id) : undefined
      if (!extension) continue
      const storage = api.has(extension, 'storage')
      visitFrames(gated, id, frame => frame.send(`openarc-content-permissions-${id}`, storage))
    }
  })
  handle('storage.sync.seeded', ({ extension }) => !legacySync.data.includes(extension.id))
  handle('storage.sync.seed', ({ extension }, items: Items) => {
    if (!legacySync.data.includes(extension.id)) return
    const next = { ...(items && typeof items === 'object' ? items : {}), ...sync.data[extension.id] }
    sync.replace({ ...sync.data, [extension.id]: next })
    legacySync.replace(legacySync.data.filter((id) => id !== extension.id))
  })
  handle('storage.sync.get', ({ extension }, keys?: unknown) => pick(sync.data[extension.id] ?? {}, keys))
  handle('storage.sync.getKeys', ({ extension }) => Object.keys(sync.data[extension.id] ?? {}))
  handle('storage.sync.getBytesInUse', ({ extension }, keys?: unknown) => {
    const items = sync.data[extension.id] ?? {}
    return (keys === null || keys === undefined ? Object.keys(items) : names(keys)).reduce((n, k) => n + (Object.hasOwn(items, k) ? size(k, items[k]) : 0), 0)
  })
  handle('storage.sync.set', ({ extension }, items: Items) => {
    if (!items || typeof items !== 'object' || Array.isArray(items)) throw new Error('Error in invocation of storage.set(object items, optional function callback): No matching signature.')
    const now = sync.data[extension.id] ?? {}
    const updates = JSON.parse(JSON.stringify(items)) as Items
    const next = { ...now, ...updates }
    // Chrome 152's own wording, enum names and all.
    for (const key of Object.keys(updates)) if (size(key, next[key]) > SYNC.QUOTA_BYTES_PER_ITEM) throw new Error('Resource::kQuotaBytesPerItem quota exceeded')
    if (Object.keys(next).length > SYNC.MAX_ITEMS) throw new Error('Resource::kMaxItems quota exceeded')
    if (Object.entries(next).reduce((n, [k, v]) => n + size(k, v), 0) > SYNC.QUOTA_BYTES) throw new Error('Resource::kQuotaBytes quota exceeded')
    const changed = Object.keys(updates).filter(key => !Object.hasOwn(now, key) || !isDeepStrictEqual(now[key], next[key]))
    commit(extension.id, next, Object.fromEntries(changed.map(key => [key, Object.hasOwn(now, key) ? { oldValue: now[key], newValue: next[key] } : { newValue: next[key] }])))
  })
  handle('storage.sync.remove', ({ extension }, keys: unknown) => {
    const now = sync.data[extension.id] ?? {}
    const removed = names(keys).filter(key => Object.hasOwn(now, key))
    const next = { ...now }
    for (const key of removed) delete next[key]
    commit(extension.id, next, Object.fromEntries(removed.map(key => [key, { oldValue: now[key] }])))
  })
  handle('storage.sync.clear', ({ extension }) => {
    const now = sync.data[extension.id] ?? {}
    commit(extension.id, {}, Object.fromEntries(Object.entries(now).map(([k, v]) => [k, { oldValue: v }])))
  })

  // No administrator sets policies for extensions here: the managed area is empty and, as everywhere, read-only.
  handle('storage.managed.get', (_event, keys?: unknown) => pick({}, keys))
  handle('storage.managed.getKeys', () => [])
  handle('storage.managed.getBytesInUse', () => 0)
  for (const method of ['set', 'remove', 'clear']) {
    handle(`storage.managed.${method}`, () => {
      throw new Error('This is a read-only store.')
    })
  }

  // A later install of the same extension starts as new: it is told "install", and finds no settings of the old one.
  api.onForget((id) => {
    closeRelay(id)
    pending.delete(id)
    delete versions[id]
    known.save()
    watchers.delete(id)
    gated.delete(id)
    keys.delete(id)
    if (wanted.data.includes(id)) {
      wanted.data = wanted.data.filter((x) => x !== id)
      wanted.save()
    }
    if (sync.data?.[id]) {
      delete sync.data[id]
      sync.replace(sync.data)
    }
    if (legacySync.data.includes(id)) {
      legacySync.replace(legacySync.data.filter(x => x !== id))
    }
    if (accessReady && restricted.data[id]) {
      const next = { ...restricted.data }
      delete next[id]
      restricted.replace(next)
    }
  })

  return {
    loaded: () => {
      starting = false
    }
  }
}
