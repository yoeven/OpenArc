import { app, ipcMain, type Extension, type IpcMainEvent, type IpcMainInvokeEvent, type Session, type WebContents, type WebFrameMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { allowedSites, declaredPermissions, hostPattern } from '../extensionAccess'
import { frameAddress, matchesAny, patternTest, wasInvoked, type ExtApi } from './core'
import type { TabsApi } from './tabs'
import { extensionFile } from './ui'

type RunAt = 'document_start' | 'document_end' | 'document_idle'
interface Script {
  id: string
  matches: string[]
  excludeMatches?: string[]
  js?: string[]
  css?: string[]
  allFrames?: boolean
  world?: 'MAIN' | 'ISOLATED'
  runAt?: RunAt
  persistAcrossSessions?: boolean
  matchOriginAsFallback?: boolean
}
interface Target {
  tabId: number
  frameIds?: number[]
  allFrames?: boolean
  documentIds?: string[]
}
interface Injection {
  target: Target
  kind: 'executeScript' | 'insertCSS' | 'removeCSS'
  files?: string[]
  func?: string
  args?: unknown[]
  code?: string
  css?: string
  origin?: 'USER' | 'AUTHOR'
  world?: Script['world']
}
interface ManifestScript {
  matches: string[]
  run_at?: RunAt
  exclude_matches?: string[]
  include_globs?: string[]
  exclude_globs?: string[]
  all_frames?: boolean
  match_about_blank?: boolean
  match_origin_as_fallback?: boolean
  world?: Script['world']
  js?: string[]
  css?: string[]
}
interface Packet {
  childToken?: string
  channel?: string
  delivery?: string
  manifest?: Record<string, unknown>
  world: number
  name: string
  ext: string
  code: string[]
  css?: string[]
  remove?: boolean
  user?: boolean
}
interface Outcome {
  result?: unknown
  error?: string
}
export interface RegisteredPlan {
  registration: string
  runAt: RunAt
}
export interface RegisteredScripts {
  needed(): boolean
  onChange(fn: () => void): void
  plans(url: string, top: boolean, event: IpcMainEvent): RegisteredPlan[]
}
interface Registry {
  pull(event: IpcMainEvent, token: string): Packet | null
  finish(event: IpcMainEvent, token: string, outcome: Outcome): void
  registered(event: IpcMainEvent, token: string): Packet | null
  message(event: IpcMainInvokeEvent, channel: string, message: unknown): Promise<unknown>
  release(event: IpcMainEvent, channel: string): void
}

// OpenArc script worlds have disjoint ranges. Chromium reserves the extension range starting at 1 << 20.
let nextWorld = 1 << 20
const contexts = new WeakMap<Session, Registry>()
const denied = 'Cannot access contents of the page. Extension manifest must request permission to access the respective host.'
const invalidated = 'Extension context invalidated.'
const noReceiver = 'Could not establish connection. Receiving end does not exist.'
const contentMessage = 'scripting.contentMessage'
const idOf = (frame: WebFrameMain): number => frame.parent ? frame.frameTreeNodeId : 0
const live = (frame: WebFrameMain): boolean => !frame.isDestroyed() && !frame.detached
const ordinary = (address: string): boolean => {
  const url = URL.parse(address)
  if (!url || !/^https?:$/.test(url.protocol)) return false
  const host = url.hostname.replace(/\.$/, '')
  return host !== 'chromewebstore.google.com' && !(host === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname))
}

function matchesScript(script: ManifestScript, address: string): boolean {
  const glob = (pattern: string): boolean => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(address)
  return matchesAny(script.matches, address) && !matchesAny(script.exclude_matches ?? [], address) &&
    (!script.include_globs || script.include_globs.some(glob)) && !script.exclude_globs?.some(glob)
}

// A newly created empty iframe has no Electron preload. Its nearest non-empty ancestor can
// address it by token only while the entire chain shares the same origin and renderer process.
function receiver(frame: WebFrameMain): WebFrameMain | undefined {
  let target = frame
  while (/^about:blank(?:[?#]|$)/i.test(target.url)) {
    const parent = target.parent
    if (!parent || !live(parent) || parent.processId !== frame.processId || !frame.origin || frame.origin === 'null' || parent.origin !== frame.origin) return
    target = parent
  }
  return target
}

for (const method of ['pull', 'registered'] as const) {
  ipcMain.on('openarc-extension-' + method, (event, token: string) => {
    let reply: Packet | null = null
    try {
      reply = contexts.get(event.sender.session)?.[method](event, token) ?? null
    } catch {
      // A detached frame or unavailable source must not receive any part of a script.
    }
    event.returnValue = reply
  })
}
ipcMain.on('openarc-extension-finished', (event, token: string, outcome: Outcome) => {
  contexts.get(event.sender.session)?.finish(event, token, outcome)
})
ipcMain.handle('openarc-scoped-message', (event, channel: string, message: unknown) => {
  const context = !event.sender.isDestroyed() && contexts.get(event.sender.session)
  if (!context || typeof channel !== 'string') throw new Error(invalidated)
  return context.message(event, channel, message)
})
ipcMain.on('openarc-scoped-release', (event, channel: string) => {
  if (!event.sender.isDestroyed()) contexts.get(event.sender.session)?.release(event, channel)
})

function visibleManifest(ext: Extension): Record<string, unknown> {
  const manifest: Record<string, unknown> = { ...ext.manifest }
  const { published } = declaredPermissions(ext)
  if (published) {
    for (const key of ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions', 'content_scripts']) delete manifest[key]
    Object.assign(manifest, published)
  }
  if (typeof manifest.current_locale === 'string') manifest.current_locale = app.getLocale().replace(/-/g, '_')
  return manifest
}

function sources(ext: Extension, files: string[] | undefined, read = true): string[] {
  if (files === undefined) return []
  if (!Array.isArray(files)) throw new Error('Invalid extension file list.')
  const root = realpathSync(ext.path) + sep
  return files.map(name => {
    const path = typeof name === 'string' && extensionFile(ext, name)
    if (!path || !realpathSync(path).startsWith(root) || !statSync(path).isFile()) throw new Error(`Could not load file: '${name}'.`)
    return read ? readFileSync(path, 'utf8') : ''
  })
}

interface Pending {
  id: string
  current(event: IpcMainEvent): boolean
  take(): Packet | null
  finish(outcome: Outcome): void
}

// Electron's native executeScript checks only the required hosts from the manifest. Keep that fast path
// and use document-bound preload messages when the grant is temporary or scripting itself was optional.
export function setupScripting(api: ExtApi, tabs: TabsApi, covers: (outer: string, inner: string) => boolean): RegisteredScripts {
  const { ses } = api
  const worlds = new Map<string, number>()
  const pending = new Map<string, Pending>()
  const world = (ext: Extension, where: Script['world']): number => {
    if (where === 'MAIN') return 0
    if (!worlds.has(ext.id)) {
      if (nextWorld <= 500000) throw new Error('No isolated script worlds available.')
      worlds.set(ext.id, --nextWorld)
    }
    return worlds.get(ext.id)!
  }
  const packet = (ext: Extension, where: Script['world'], code: string[], css?: string[]): Packet => ({
    ext: ext.id, name: ext.name, world: world(ext, where), code, css
  })
  const current = (ext: Extension): boolean => !api.disposed && api.extension(ext.id)?.path === ext.path
  const scripting = (ext: Extension): boolean => current(ext) && api.has(ext, 'scripting')
  const legacy = (ext: Extension): boolean => ext.manifest.manifest_version === 2
  const permitted = (ext: Extension): boolean => legacy(ext) ? current(ext) : scripting(ext)
  const access = (ext: Extension, wc: WebContents, frame: WebFrameMain): boolean => {
    const address = frameAddress(frame)
    return live(frame) && !!receiver(frame) && ordinary(wc.getURL()) && ordinary(address) && api.canAccessIn(ext, wc, address)
  }
  const page = (target: Target): WebContents => {
    if (!Number.isInteger(target?.tabId)) throw new Error("Missing required property 'target.tabId'.")
    tabs.tab(target.tabId)
    const wc = tabs.contents(target.tabId)
    if (!wc || wc.isDestroyed() || wc.session !== ses) throw new Error(`No tab with id: ${target.tabId}.`)
    return wc
  }
  const frames = (ext: Extension, wc: WebContents, target: Target): WebFrameMain[] => {
    const all = wc.mainFrame.framesInSubtree
    if (target.allFrames && target.frameIds) throw new Error("Cannot specify both 'allFrames' and 'frameIds'.")
    const requested = target.allFrames ? all : (target.frameIds ?? [0]).map(id => {
      const found = all.find(frame => idOf(frame) === id)
      if (!found) throw new Error(`No frame with id ${id} in tab with id ${target.tabId}`)
      return found
    })
    if (!requested.length) throw new Error(denied)
    return requested.filter(frame => {
      if (access(ext, wc, frame)) return true
      if (target.allFrames && frame.parent) return false
      throw new Error(api.has(ext, 'tabs') ? `Cannot access contents of url "${frame.url}". Extension manifest must request permission to access this host.` : denied)
    })
  }

  api.handle('scripting.access', ({ extension: ext }, target: Target) => {
    if (!permitted(ext)) throw new Error(denied)
    const wc = page(target)
    // Native document IDs and non-web schemes are Chromium's to validate. The fallback never handles them.
    if (!ordinary(wc.getURL()) || target.documentIds) return null
    const open = frames(ext, wc, target)
    const declared = declaredPermissions(ext)
    const scoped = (!legacy(ext) && !declared.permissions.includes('scripting')) ||
      open.some(frame => !api.canAccess(ext, frameAddress(frame)) || !matchesAny(declared.origins, frameAddress(frame)))
    if (scoped) return { scoped: true, frameIds: open.map(idOf) }
    return target.allFrames && open.length !== wc.mainFrame.framesInSubtree.length ? { frameIds: open.map(idOf) } : null
  })

  // Reuse one set of listeners even when an extension targets every frame at once.
  type Finish = (outcome: Outcome) => void
  type Navigation = (details: Electron.WebContentsDidStartNavigationEventParams) => void
  const owners = new Map<WebContents, { requests: Map<Finish, Set<number>>; stop: () => void; navigate: Navigation }>()
  const watch = (wc: WebContents, frame: WebFrameMain, finish: Finish): (() => void) => {
    const ancestors = new Set<number>()
    for (let current: WebFrameMain | null = frame; current; current = current.parent) ancestors.add(idOf(current))
    let owner = owners.get(wc)
    if (!owner) {
      const requests = new Map<Finish, Set<number>>()
      const stop = (): void => {
        for (const done of requests.keys()) done({ error: denied })
      }
      const navigate: Navigation = ({ isSameDocument, isMainFrame, frame }) => {
        if (isSameDocument) return
        if (isMainFrame || !frame || !live(frame)) return stop()
        // The initial empty document can be replaced without a renderer process change.
        for (const [done, nodes] of requests) if (nodes.has(idOf(frame))) done({ error: denied })
      }
      wc.on('destroyed', stop)
      wc.on('render-process-gone', stop)
      wc.on('did-navigate', stop)
      wc.on('did-start-navigation', navigate)
      owners.set(wc, owner = { requests, stop, navigate })
    }
    owner.requests.set(finish, ancestors)
    return () => {
      owner.requests.delete(finish)
      if (owner.requests.size) return
      wc.off('destroyed', owner.stop)
      wc.off('render-process-gone', owner.stop)
      wc.off('did-navigate', owner.stop)
      wc.off('did-start-navigation', owner.navigate)
      owners.delete(wc)
    }
  }
  // A code packet reaches only the preload of its authorized document. The channel in it
  // identifies the extension without trusting any identity supplied by a script.
  interface Channel {
    key: string
    ext: Extension
    wc: WebContents
    frame: WebFrameMain
    grants: Map<object | string, () => boolean>
    valid(): boolean
    close(): void
  }
  interface Reply {
    channel: Channel
    waiting: number
    dispatch(): void
    finish(value?: unknown, error?: string): void
  }
  const channels = new Map<string, Channel>()
  const byFrame = new WeakMap<WebFrameMain, Map<string, Channel>>()
  const replies = new Map<string, Reply>()
  const authorize = (ext: Extension, wc: WebContents, frame: WebFrameMain, item: Packet, source: object | string, allowed: () => boolean): Packet => {
    if (!item.world || !item.code.length || item.childToken || !ordinary(frame.url) || frame.origin !== URL.parse(frame.url)?.origin) return item
    let mine = byFrame.get(frame)
    if (!mine) byFrame.set(frame, mine = new Map())
    let channel = mine.get(ext.id)
    if (channel && !channel.valid()) {
      channel.close()
      channel = undefined
    }
    if (!channel) {
      // When an iframe disappears its pagehide may never reach main. Bound retained
      // channels to the active frame tree even on pages that repeatedly replace frames.
      if (channels.size) {
        const frames = new Set(wc.mainFrame.framesInSubtree)
        for (const old of channels.values()) if (old.wc === wc && (!frames.has(old.frame) || !live(old.frame))) old.close()
      }
      const { frameToken, processId, origin } = frame
      const key = randomUUID()
      const grants: Channel['grants'] = new Map()
      const valid = (): boolean => {
        try {
          const loaded = api.extension(ext.id)
          if (!channels.has(key) || api.disposed || !loaded || loaded.path !== ext.path || loaded.dynamicId !== ext.dynamicId || loaded.version !== ext.version ||
              wc.isDestroyed() || wc.session !== ses || !api.internals.ctx.store.tabs.has(wc) || !live(frame) || frame.frameToken !== frameToken ||
              frame.processId !== processId || frame.origin !== origin || !ordinary(frame.url) || URL.parse(frame.url)?.origin !== origin ||
              (frame.parent ? !wc.mainFrame.framesInSubtree.includes(frame) : wc.mainFrame !== frame)) return false
          for (const [source, check] of grants) if (!check()) grants.delete(source)
          return !!grants.size
        } catch {
          return false
        }
      }
      const close = (): void => {
        if (!channels.delete(key)) return
        mine.delete(ext.id)
        unwatch()
        grants.clear()
        for (const reply of replies.values()) if (reply.channel.key === key) reply.finish(undefined, invalidated)
      }
      const unwatch = watch(wc, frame, close)
      channel = { key, ext, wc, frame, valid, close, grants }
      mine.set(ext.id, channel)
      channels.set(key, channel)
    }
    channel.grants.set(source, allowed)
    return { ...item, channel: channel.key, manifest: visibleManifest(ext) }
  }
  const ownerOf = (event: IpcMainEvent | IpcMainInvokeEvent, key: string): Channel | undefined => {
    const channel = channels.get(key)
    if (!channel || channel.wc !== event.sender || senderFrame(event) !== channel.frame) return
    if (channel.valid()) return channel
    channel.close()
  }
  const message = async (event: IpcMainInvokeEvent, key: string, value: unknown): Promise<unknown> => {
    const channel = ownerOf(event, key)
    if (!channel) throw new Error(invalidated)
    const { wc, frame, ext } = channel
    const token = randomUUID()
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout
      const finish = (value?: unknown, error?: string): void => {
        if (!replies.delete(token)) return
        clearTimeout(timer)
        if (error !== undefined) reject(new Error(error || 'The message receiver failed.'))
        else resolve(value)
      }
      const dispatch = (): void => {
        if (!replies.has(token) || reply.waiting) return
        if (!channel.valid()) return channel.close()
        try {
          const listeners = api.internals.ctx.router.listeners.get(contentMessage)?.filter(listener => {
            const { frame } = listener as { frame?: WebFrameMain }
            return listener.extensionId === ext.id && (listener.type === 'service-worker' || (!listener.host?.isDestroyed() && (!frame || live(frame))))
          })
          if (!listeners?.length) return
          const tab = tabs.detailsFor(wc, ext)
          if (!tab) return finish(undefined, invalidated)
          reply.waiting = listeners.length
          clearTimeout(timer)
          timer = setTimeout(() => finish(undefined, 'The message port closed before a response was received.'), 5 * 60_000)
          api.send(ext.id, contentMessage, token, value, { id: ext.id, tab, frameId: idOf(frame), url: frame.url, origin: frame.origin, documentLifecycle: 'active' })
        } catch {
          finish(undefined, noReceiver)
        }
      }
      const reply: Reply = { channel, waiting: 0, dispatch, finish }
      replies.set(token, reply)
      dispatch()
      if (reply.waiting || !replies.has(token)) return
      // The router wakes registered workers itself. A newly installed worker can still be
      // starting when the first page script runs, before its first listener has arrived.
      if (!ext.manifest.background?.service_worker || !ses.serviceWorkers) return finish(undefined, noReceiver)
      timer = setTimeout(() => finish(undefined, noReceiver), 2000)
      try {
        void ses.serviceWorkers.startWorkerForScope(ext.url).then(dispatch, () => {
          if (!reply.waiting) finish(undefined, noReceiver)
        })
      } catch {
        if (!reply.waiting) finish(undefined, noReceiver)
      }
    })
  }
  api.onListen(contentMessage, id => {
    for (const reply of replies.values()) if (reply.channel.ext.id === id && !reply.waiting) reply.dispatch()
  })
  api.handle('scripting.contentReply', ({ extension }, token: string, value: unknown, error?: string) => {
    const reply = replies.get(token)
    if (!reply?.waiting || reply.channel.ext.id !== extension.id || reply.channel.ext.path !== extension.path || reply.channel.ext.dynamicId !== extension.dynamicId) return
    if (!reply.channel.valid()) return reply.channel.close()
    // A context with no response must not preempt another listener. Explicit empty answers use null.
    if (value === undefined && error === undefined && --reply.waiting) return
    reply.finish(value, error)
  })

  const send = (ext: Extension, wc: WebContents, frame: WebFrameMain, item: Packet, allowed = () => permitted(ext) && access(ext, wc, frame), source: object | string = 'injection'): Promise<unknown> => {
    const target = receiver(frame)
    if (!target) throw new Error(denied)
    const targetToken = target.frameToken
    const targetURL = target.url
    const token = randomUUID()
    const url = frame.url
    const origin = frame.origin
    const frameToken = frame.frameToken
    const frameId = idOf(frame)
    return new Promise((resolve, reject) => {
      let taken = false
      const finish = (outcome: Outcome): void => {
        if (!pending.delete(token)) return
        clearTimeout(timer)
        unwatch()
        if (outcome.error) reject(new Error(outcome.error))
        else resolve({ frameId, result: outcome.result })
      }
      const unwatch = watch(wc, frame, finish)
      const timer = setTimeout(() => finish({ error: 'The script did not finish.' }), 30000)
      pending.set(token, {
        id: ext.id, finish,
        current: event => {
          try {
            const sender = event.senderFrame
            return event.sender === wc && !wc.isDestroyed() && !!sender && live(sender) && live(frame) &&
              sender.frameToken === targetToken && sender.url === targetURL && sender.processId === frame.processId &&
              frame.frameToken === frameToken && frame.url === url && frame.origin === origin && idOf(frame) === frameId &&
              receiver(frame)?.frameToken === targetToken && allowed()
          } catch {
            return false
          }
        },
        take: () => {
          if (taken) return null
          taken = true
          if (item.delivery !== undefined) return item
          return targetToken === frameToken ? authorize(ext, wc, frame, item, source, allowed) : { ...item, childToken: frameToken }
        }
      })
      try {
        target.send('openarc-extension-run', token)
      } catch {
        finish({ error: denied })
      }
    })
  }

  // A tab message may reuse a granted world, never create one or extend a grant.
  // Only null means no scoped listener received it and Chromium can deliver it instead.
  api.handle('scripting.tabMessage', async (event, tabId: number, message: unknown, frameId?: number) => {
    const ext = event.extension
    const world = worlds.get(ext.id)
    if (!world || !channels.size || !Number.isInteger(tabId) || (frameId !== undefined && !Number.isInteger(frameId))) return null
    const wc = tabs.contents(tabId)
    if (!wc) return null
    const url = event.type === 'frame' ? (event.sender as WebContents).getURL() : (event.sender as Electron.ServiceWorkerMain).scriptURL
    if (!url.startsWith(ext.url)) return null
    const targets: Channel[] = []
    for (const channel of channels.values()) {
      if (channel.wc !== wc || channel.ext.id !== ext.id || channel.ext.dynamicId !== ext.dynamicId) continue
      if (!channel.valid()) channel.close()
      else if (frameId === undefined || frameId === idOf(channel.frame)) targets.push(channel)
    }
    if (!targets.length) return null
    const sender = { id: ext.id, url, origin: 'chrome-extension://' + ext.id }
    const delivery = JSON.stringify({ message, sender })
    type Answer = { value?: unknown; error?: string }
    return new Promise<Answer | null>((resolve, reject) => {
      let remaining = targets.length
      let heard = false
      for (const channel of targets) {
        const item: Packet = { ext: ext.id, name: ext.name, world, channel: channel.key, delivery, code: [] }
        void send(ext, wc, channel.frame, item, channel.valid).then(outcome => {
          const { result } = outcome as { result: Answer | null }
          if (result) {
            heard = true
            if (result.error !== undefined) return reject(new Error(result.error || 'Message listener failed.'))
            if ('value' in result) return resolve(result)
          }
          if (!--remaining) resolve(heard ? {} : null)
        }).catch(reject)
      }
    })
  })

  // A click grants only this tab and origin. Keep the preload installed for subsequent documents
  // while the grant lives. A script match alone never gives the extension access to a host API.
  type Invocation = { ext: Extension; scripts: ManifestScript[] }
  interface InvokedDocument {
    frameToken: string
    claimed: Set<ManifestScript>
    waiting: Map<string, { invocation: Invocation; script: ManifestScript; css: boolean }>
  }
  interface InvokedTab {
    origin: string
    active: Map<string, Invocation>
    documents: WeakMap<WebFrameMain, InvokedDocument>
    close(): void
  }
  let changed = (): void => {}
  const invoked = new Map<WebContents, InvokedTab>()
  const track = (wc: WebContents, origin: string): InvokedTab => {
    const previous = invoked.get(wc)
    if (previous?.origin === origin) return previous
    previous?.close()
    const close = (): void => {
      invoked.delete(wc)
      wc.off('did-navigate', navigate)
      wc.off('destroyed', close)
      wc.off('render-process-gone', close)
      if (!api.disposed) changed()
    }
    const navigate = (): void => {
      if (wc.isDestroyed() || URL.parse(wc.getURL())?.origin !== origin) close()
    }
    wc.on('did-navigate', navigate)
    wc.once('destroyed', close)
    wc.once('render-process-gone', close)
    const tab: InvokedTab = { origin, active: new Map(), documents: new WeakMap(), close }
    invoked.set(wc, tab)
    changed()
    return tab
  }
  const newDocument = (tab: InvokedTab, frame: WebFrameMain): InvokedDocument => {
    const doc: InvokedDocument = { frameToken: frame.frameToken, claimed: new Set(), waiting: new Map() }
    tab.documents.set(frame, doc)
    return doc
  }
  const applies = (wc: WebContents, frame: WebFrameMain, invocation: Invocation, script: ManifestScript): boolean => {
    const tab = invoked.get(wc)
    const { ext } = invocation
    if (!tab || tab.active.get(ext.id) !== invocation || !current(ext) || wc.isDestroyed() || wc.session !== ses ||
        !api.internals.ctx.store.tabs.has(wc) || !live(frame) || frame.origin !== tab.origin ||
        !ordinary(wc.getURL()) || URL.parse(wc.getURL())?.origin !== tab.origin || !wasInvoked(ext.id, wc)) return false
    if (frame.parent && !script.all_frames) return false
    const address = frameAddress(frame)
    if (address !== frame.url && !script.match_origin_as_fallback && !(script.match_about_blank && frame.url.startsWith('about:'))) return false
    return ordinary(address) && matchesScript(script, address)
  }
  const senderFrame = (event: IpcMainEvent | IpcMainInvokeEvent): WebFrameMain | undefined => {
    const frame = event.senderFrame
    if (!frame || !live(frame) || event.sender.isDestroyed()) return
    // A cached document may still have a live frame. It cannot take work for the active document.
    const main = event.sender.mainFrame
    const same = (other: WebFrameMain): boolean => other.processId === frame.processId && other.frameToken === frame.frameToken && other.url === frame.url && other.origin === frame.origin
    return frame.parent ? main.framesInSubtree.find(same) : same(main) ? main : undefined
  }
  const invokedPlans = (url: string, top: boolean, event: IpcMainEvent): RegisteredPlan[] => {
    const tab = event && invoked.get(event.sender)
    if (!tab || event.senderFrame?.origin !== tab.origin) return []
    const frame = senderFrame(event)
    if (!frame || frame.url !== url || top !== !frame.parent || frame.origin !== tab.origin) return []
    // The trusted preload asks once per new document. Even a reload at the same URL with the same
    // frame token replaces all outstanding tokens from the preceding document.
    const doc = newDocument(tab, frame)
    const styles: RegisteredPlan[] = []
    const scripts: RegisteredPlan[] = []
    for (const invocation of tab.active.values()) {
      for (const script of invocation.scripts) {
        try {
          if (!applies(event.sender, frame, invocation, script)) continue
        } catch {
          // A bad match in a withheld declaration must not suppress unrelated registrations.
          continue
        }
        const schedule = (css: boolean, runAt: RunAt): void => {
          const registration = randomUUID()
          doc.waiting.set(registration, { invocation, script, css })
          const queue = css ? styles : scripts
          queue.push({ registration, runAt })
        }
        doc.claimed.add(script)
        if (script.css?.length) schedule(true, 'document_start')
        if (script.js?.length) schedule(false, script.run_at ?? 'document_idle')
      }
    }
    return [...styles, ...scripts]
  }
  const takeInvoked = (event: IpcMainEvent, token: string): Packet | null => {
    const tab = invoked.get(event.sender)
    const frame = tab && senderFrame(event)
    const doc = frame && tab.documents.get(frame)
    const job = doc?.waiting.get(token)
    if (!job || !doc || !frame || doc.frameToken !== frame.frameToken) return null
    doc.waiting.delete(token)
    const { invocation, script, css } = job
    if (!applies(event.sender, frame, invocation, script)) return null
    const { ext } = invocation
    if (css) return packet(ext, script.world, [], sources(ext, script.css))
    const wc = event.sender
    return authorize(ext, wc, frame, packet(ext, script.world, sources(ext, script.js)), script,
      () => tab.documents.get(frame) === doc && applies(wc, frame, invocation, script))
  }
  api.onInvoked((id, wc) => {
    const ext = api.extension(id)
    const choice = ext && api.siteAccess(ext)
    if (!ext || !choice || choice.mode === 'all' || !ordinary(wc.getURL()) || !api.internals.ctx.store.tabs.has(wc)) return
    const scripts = declaredPermissions(ext).published?.content_scripts as ManifestScript[] | undefined
    if (!Array.isArray(scripts) || !scripts.length || matchesAny(allowedSites(['<all_urls>'], choice), wc.getURL())) return
    const candidates = scripts.filter(script => Array.isArray(script?.matches) && script.matches.some(pattern =>
      typeof pattern === 'string' && patternTest(hostPattern(pattern))?.(wc.getURL())))
    if (!candidates.length) return
    const origin = new URL(wc.getURL()).origin
    const tab = track(wc, origin)
    const invocation = tab.active.get(id) ?? { ext, scripts: candidates }
    tab.active.set(id, invocation)
    for (const frame of wc.mainFrame.framesInSubtree) {
      if (!live(frame) || frame.origin !== origin) continue
      const previous = tab.documents.get(frame)
      const doc = previous?.frameToken === frame.frameToken ? previous : newDocument(tab, frame)
      for (const script of invocation.scripts) {
        if (doc.claimed.has(script)) continue
        try {
          const allowed = (): boolean => tab.documents.get(frame) === doc && applies(wc, frame, invocation, script)
          if (!allowed()) continue
          const item = packet(ext, script.world, sources(ext, script.js), sources(ext, script.css))
          doc.claimed.add(script)
          void send(ext, wc, frame, item, allowed, script).catch(() => {})
        } catch {
          // A missing file or detached frame must not cancel the extension's own action.
        }
      }
    }
  })
  api.handle('scripting.inject', async ({ extension: ext }, details: Injection) => {
    if (!permitted(ext) || details.target?.documentIds) throw new Error(denied)
    const wc = page(details.target)
    const open = frames(ext, wc, details.target)
    let item: Packet
    if (details.kind === 'executeScript') {
      let code: string[]
      if (typeof details.func === 'string' && !details.files && !legacy(ext)) {
        if (details.args !== undefined && !Array.isArray(details.args)) throw new Error('Invalid script arguments.')
        code = [`(${details.func})(...${JSON.stringify(details.args ?? [])})`]
      } else if (legacy(ext) && typeof details.code === 'string' && !details.files) code = [details.code]
      else if (details.files?.length && !details.func && !details.code) code = sources(ext, details.files)
      else throw new Error('Specify exactly one script source.')
      item = packet(ext, details.world, code)
    } else if (details.kind === 'insertCSS' || details.kind === 'removeCSS') {
      const css = typeof details.css === 'string' && !details.files ? [details.css] : sources(ext, details.files)
      if (!css.length) throw new Error('No stylesheet specified.')
      item = { ...packet(ext, undefined, [], css), remove: details.kind === 'removeCSS', user: details.origin === 'USER' }
    } else throw new Error('Unknown script action.')
    const result = await Promise.all(open.map(frame => send(ext, wc, frame, item)))
    return details.kind === 'executeScript' ? result : undefined
  })

  // Native registrations live outside the permission bridge. Only use them for fixed, required
  // scripting and hosts. Revocable registrations are retained as descriptions, never as executable code.
  const saved = api.file<Record<string, { version: string; scripts: Script[] }>>('extension-content-scripts.json', {})
  if (!saved.data || typeof saved.data !== 'object' || Array.isArray(saved.data)) saved.data = {}
  const registrations = new Map<string, { ext: Extension; script: Script }>()
  const mine = (id: string): Script[] => [...registrations.values()].filter(entry => entry.ext.id === id).map(entry => entry.script)
  const native = (ext: Extension): boolean => {
    const declared = declaredPermissions(ext)
    return declared.permissions.includes('scripting') && !declared.optionalOrigins.length && (api.siteAccess(ext)?.mode ?? 'all') === 'all'
  }
  const hosts = (ext: Extension, script: Script): boolean => {
    const origins = api.origins(ext)
    return Array.isArray(script.matches) && !!script.matches.length && script.matches.every(pattern =>
      typeof pattern === 'string' && !!patternTest(pattern) && origins.some(origin => covers(origin, pattern)))
  }
  const validate = (ext: Extension, script: Script): void => {
    if (!script || typeof script.id !== 'string' || !script.id || script.id.startsWith('_')) throw new Error('Invalid script ID.')
    if (!hosts(ext, script)) throw new Error(denied)
    if (script.excludeMatches !== undefined && (!Array.isArray(script.excludeMatches) || script.excludeMatches.some(p => typeof p !== 'string' || !patternTest(p)))) throw new Error('Invalid exclusion pattern.')
    const flags = [script.allFrames, script.persistAcrossSessions, script.matchOriginAsFallback]
    if (flags.some(flag => flag !== undefined && typeof flag !== 'boolean') ||
      (script.world !== undefined && !['MAIN', 'ISOLATED'].includes(script.world)) ||
      (script.runAt !== undefined && !['document_start', 'document_end', 'document_idle'].includes(script.runAt))) throw new Error('Invalid script settings.')
    if (!script.js?.length && !script.css?.length) throw new Error('No source files specified.')
    sources(ext, script.js, false)
    sources(ext, script.css, false)
  }
  const replace = (ext: Extension, scripts: Script[], persist = true): void => {
    const retain = new Map<Script, string>()
    for (const [key, entry] of registrations) {
      if (entry.ext.id !== ext.id) continue
      registrations.delete(key)
      retain.set(entry.script, key)
    }
    for (const script of scripts) registrations.set(retain.get(script) ?? randomUUID(), { ext, script })
    if (persist) {
      const keep = scripts.filter(script => script.persistAcrossSessions !== false)
      if (keep.length) saved.data[ext.id] = { version: ext.version, scripts: keep }
      else delete saved.data[ext.id]
      saved.save()
    }
    for (const channel of channels.values()) if (channel.ext.id === ext.id && !channel.valid()) channel.close()
    changed()
  }
  api.handle('scripting.registration', ({ extension: ext }, method: string, input?: Script[] | { ids?: string[] }) => {
    if (!scripting(ext)) throw new Error(`'scripting.${method}' is not available in this context.`)
    const add = method === 'registerContentScripts'
    const edit = method === 'updateContentScripts'
    if (native(ext)) {
      if (add || edit) {
        if (!Array.isArray(input) || !input.every(script => (edit && script?.matches === undefined) || (script && hosts(ext, script)))) throw new Error(denied)
      }
      return { native: true }
    }
    const next = mine(ext.id)
    if (add || edit) {
      if (!Array.isArray(input)) throw new Error('Invalid content script list.')
      for (const item of input) {
        const index = next.findIndex(script => script.id === item?.id)
        if (add && index !== -1) throw new Error(`Duplicate script ID '${item.id}'`)
        if (edit && index === -1) throw new Error(`Script with ID '${item?.id}' does not exist or is not fully registered`)
        const script = edit ? { ...next[index], ...item } : item
        validate(ext, script)
        if (edit) next[index] = script
        else next.push(script)
      }
      replace(ext, next)
    } else {
      if (Array.isArray(input) || (input?.ids !== undefined && (!Array.isArray(input.ids) || input.ids.some(id => typeof id !== 'string')))) throw new Error('Invalid script filter.')
      const includes = (script: Script): boolean => !input?.ids || input.ids.includes(script.id)
      if (method === 'getRegisteredContentScripts') return { value: next.filter(includes) }
      if (method !== 'unregisterContentScripts') throw new Error('Unknown registration action.')
      replace(ext, next.filter(script => !includes(script)))
    }
    return {}
  })

  const matches = (ext: Extension, script: Script, address: string, top: boolean): boolean =>
    (top || !!script.allFrames) && ordinary(address) && scripting(ext) && api.canAccess(ext, address) &&
    matchesAny(script.matches, address) && !matchesAny(script.excludeMatches ?? [], address)
  contexts.set(ses, {
    message,
    release(event, key) {
      const channel = channels.get(key)
      // Trusted pagehide can arrive after the old frame has already detached.
      if (channel?.wc === event.sender && (!channel.valid() || senderFrame(event) === channel.frame)) channel.close()
    },
    pull(event, token) {
      const request = pending.get(token)
      if (!request) return null
      if (request.current(event)) return request.take()
      request.finish({ error: denied })
      return null
    },
    finish(event, token, outcome) {
      const request = pending.get(token)
      if (request) request.finish(request.current(event) ? outcome : { error: denied })
    },
    registered(event, token) {
      const entry = registrations.get(token)
      if (!entry) return takeInvoked(event, token)
      const frame = senderFrame(event)
      if (!frame || !live(frame) || !ordinary(event.sender.getURL()) || !api.internals.ctx.store.tabs.has(event.sender)) return null
      const { ext, script } = entry
      const allowed = (): boolean => registrations.get(token)?.script === script && matches(ext, script, frame.url, !frame.parent)
      if (!allowed()) return null
      return authorize(ext, event.sender, frame, packet(ext, script.world, sources(ext, script.js), sources(ext, script.css)), script, allowed)
    }
  })
  const cancel = (id?: string): void => {
    for (const request of pending.values()) if (!id || id === request.id) request.finish({ error: denied })
  }
  api.onAccessChanged(id => {
    cancel(id)
    for (const channel of channels.values()) if ((!id || channel.ext.id === id) && !channel.valid()) channel.close()
    const extensions = id ? [api.extension(id)] : ses.extensions.getAllExtensions()
    for (const ext of extensions) {
      if (!ext) continue
      const before = mine(ext.id)
      const after = before.filter(script => scripting(ext) && hosts(ext, script))
      if (after.length !== before.length) replace(ext, after)
    }
  })
  const load = (_event: Electron.Event, ext: Extension): void => {
    const previous = saved.data[ext.id]
    if (!previous) return
    const scripts = previous.version === ext.version && Array.isArray(previous.scripts) && scripting(ext) && !native(ext) ? previous.scripts : []
    const checked = scripts.filter(script => {
      try {
        validate(ext, script)
        return true
      } catch {
        return false
      }
    })
    replace(ext, checked, !checked.length || checked.length !== scripts.length)
  }
  const unload = (_event: Electron.Event, ext: Extension): void => {
    cancel(ext.id)
    for (const channel of channels.values()) if (channel.ext.id === ext.id) channel.close()
    for (const tab of invoked.values()) {
      if (tab.active.delete(ext.id) && !tab.active.size) tab.close()
    }
    worlds.delete(ext.id)
    if (mine(ext.id).length) replace(ext, [], false)
  }
  ses.extensions.on('extension-loaded', load)
  ses.extensions.on('extension-unloaded', unload)
  api.onForget(id => {
    if (!saved.data[id]) return
    delete saved.data[id]
    saved.save()
  })
  api.onDispose(() => {
    contexts.delete(ses)
    cancel()
    for (const channel of channels.values()) channel.close()
    ses.extensions.off('extension-loaded', load)
    ses.extensions.off('extension-unloaded', unload)
    for (const tab of invoked.values()) tab.close()
    registrations.clear()
    worlds.clear()
  })
  return {
    needed: () => registrations.size > 0 || invoked.size > 0,
    onChange(fn) { changed = fn },
    plans(url, top, event) {
      if (channels.size && event) {
        const frame = senderFrame(event)
        if (frame && frame.url === url && top === !frame.parent) {
          for (const channel of byFrame.get(frame)?.values() ?? []) channel.close()
        }
      }
      const out = invokedPlans(url, top, event)
      for (const [registration, { ext, script }] of registrations) {
        if (matches(ext, script, url, top)) out.push({ registration, runAt: script.runAt ?? 'document_idle' })
      }
      return out
    }
  }
}
