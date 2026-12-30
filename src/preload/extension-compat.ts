import { contextBridge, ipcRenderer } from 'electron'
import chromeApi from '@shared/chromeApi.json'
import { installChromeObject } from './chromeObject'
import { reportUserGestures } from './gesture'
import { acceptScopedScripts } from './scopedScripts'
import { boundNotificationQueries } from './notificationQueries'

/**
 * Runs in every extension page and extension service worker and builds `chrome.*` there.
 *
 * Electron implements a small part of the extension API natively (runtime messaging, storage, i18n, scripting, alarms)
 * and leaves the rest undefined. An extension that touches a missing namespace while it starts throws, and for a
 * service worker that is fatal: it never registers and the whole extension is dead.
 *
 * So the surface is built from `src/shared/chromeApi.json`: the object tree real Chrome 152 gives an extension, with the
 * permission each namespace needs and Chromium's parameter types. What Electron does well natively is kept (NATIVE
 * below); every other function, event and constant is created here, and calls are answered in `src/main/extapi/` over
 * electron-chrome-extensions' router (that library's own preload is not loaded). A call nothing answers rejects with
 * "not supported in OpenArc" instead of throwing a TypeError at startup.
 */

interface Reply {
  ok: boolean
  value?: unknown
  error?: string
}
interface Bridge {
  invoke(extensionId: string, name: string, args: unknown[]): Promise<Reply>
  listen(extensionId: string, name: string, callback: (...args: unknown[]) => void): void
  unlisten(extensionId: string, name: string): void
  native(extensionId: string, application: string, onMessage: (message: unknown) => void, onDisconnect: (error?: string) => void): { send(message: unknown): void; disconnect(): void }
}
interface Spec {
  tree: Record<string, unknown>
  page: string[]
  gate: Record<string, { permission?: string; manifest?: string }>
  sigs: Record<string, string>
  sync: string[]
}
interface Env {
  worker: boolean
  key: string
  /** What the page is: 'tab', 'popup', 'side_panel', 'background', 'offscreen', 'frame' (inside another page) or 'other'. */
  kind: string
  tabId?: number
  windowId?: number
  /** The manifest's optional permissions the user has granted. No answer confers no access. */
  granted?: string[]
  /** The manifest keys OpenArc loads differently from the published manifest (src/main/extensionAccess.ts), as published. */
  published?: Record<string, unknown>
}

const clean = (err: unknown): string =>
  String((err as Error)?.message ?? err)
    .replace(/^Error invoking remote method 'crx-msg': (Error: )?/, '')
    .replace(/^(\S+) is not a registered handler$/, 'chrome.$1 is not supported in OpenArc.')

const bridge: Bridge = {
  // Never rejects: an Error doesn't cross the context bridge with its message intact in every Electron version.
  invoke: (extensionId, name, args) =>
    ipcRenderer.invoke('crx-msg', extensionId, name, ...args).then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, error: clean(err) })
    ),
  listen: (extensionId, name, callback) => {
    ipcRenderer.removeAllListeners(`crx-${name}`)
    ipcRenderer.on(`crx-${name}`, (_event, ...args) => callback(...args))
    ipcRenderer.send('crx-add-listener', extensionId, name)
  },
  unlisten: (extensionId, name) => {
    ipcRenderer.send('crx-remove-listener', extensionId, name)
    ipcRenderer.removeAllListeners(`crx-${name}`)
  },
  native: (extensionId, application, onMessage, onDisconnect) => {
    const connectionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    const channel = `crx-native-msg-${connectionId}`
    let open = true
    const receive = (_event: unknown, message: unknown): void => onMessage(message)
    const close = (error?: string): void => {
      if (!open) return
      open = false
      ipcRenderer.off(channel, receive)
      ipcRenderer.removeAllListeners(`${channel}-disconnect`)
      onDisconnect(error)
    }
    ipcRenderer.on(channel, receive)
    ipcRenderer.once(`${channel}-disconnect`, (_event, error?: string) => close(error))
    ipcRenderer.invoke('crx-msg', extensionId, 'runtime.connectNative', connectionId, application).catch((err) => close(clean(err)))
    return {
      send: (message) => {
        if (open) ipcRenderer.send(channel, message)
      },
      disconnect: () => {
        if (!open) return
        open = false
        ipcRenderer.off(channel, receive)
        ipcRenderer.removeAllListeners(`${channel}-disconnect`)
        ipcRenderer.invoke('crx-msg', extensionId, 'runtime.disconnectNative', connectionId).catch(() => undefined)
      }
    }
  }
}

// Sent to the page's own world as source text: it may only use what it declares itself.
function installExtensionApis(link: Bridge | undefined, spec: Spec, env: Env): void {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const g = globalThis as any
  const chrome = g.chrome
  if (!chrome) return

  // Chromium has a separate `browser` namespace in extension contexts; cross-browser extensions (uBlock Origin Lite) prefer it.
  try {
    Object.defineProperty(g, 'browser', { value: chrome, configurable: true, writable: true })
  } catch {
    // Not configurable in this context.
  }

  const id: string | undefined = chrome.runtime?.id
  if (!id) return
  type Fn = (...args: any[]) => any

  // Scoped scripts have no native extension bindings. Mirror registrations, leaving the original
  // callbacks with Chromium for native messages, listener identity and service worker wakeups.
  function listenToScopedScripts(link: Bridge, id: string): void {
    const event = chrome.runtime.onMessage
    if (!event?.addListener || !event?.removeListener) return
    const listeners = new Set<Fn>()
    const receive = (token: unknown, message: unknown, sender: unknown): void => {
      let later = false
      let answered = false
      const finish = (value: unknown, error?: string): void => {
        if (answered) return
        answered = true
        void link.invoke(id, 'scripting.contentReply', error === undefined ? [token, value] : [token, undefined, error])
      }
      const respond = (value?: unknown): void => {
        if (answered) return
        try {
          finish(JSON.parse(JSON.stringify(value ?? null)))
        } catch {
          finish(undefined, 'Could not serialize message.')
        }
      }
      for (const listener of [...listeners]) {
        try {
          const result = listener(message, sender, respond)
          if (result === true) later = true
          else if (result && typeof result.then === 'function') {
            later = true
            Promise.resolve(result).then(respond, error => finish(undefined, error instanceof Error ? error.message : 'A runtime.onMessage listener\'s promise rejected without an Error'))
          }
        } catch (error) {
          finish(undefined, error instanceof Error ? error.message : 'Error message from listener couldn\'t be parsed or was empty.')
        }
      }
      // An unanswered context must not consume a reply from a different page or worker.
      if (!later) finish(undefined)
    }
    const add = event.addListener.bind(event)
    const remove = event.removeListener.bind(event)
    const addListener = (listener: Fn, ...extra: unknown[]): void => {
      if (listeners.has(listener)) return
      add(listener, ...extra)
      if (typeof listener !== 'function') return
      listeners.add(listener)
      if (listeners.size === 1) link.listen(id, 'scripting.contentMessage', receive)
    }
    const removeListener = (listener: Fn): void => {
      remove(listener)
      if (listeners.delete(listener) && !listeners.size) link.unlisten(id, 'scripting.contentMessage')
    }
    try {
      Object.defineProperties(event, {
        addListener: { value: addListener, configurable: true, writable: true },
        removeListener: { value: removeListener, configurable: true, writable: true }
      })
    } catch {
      // Some native event objects are closed to additions. Keep their methods bound to the real event.
      const copy: Record<string, Fn> = { addListener, removeListener }
      for (const key of ['hasListener', 'hasListeners', 'addRules', 'getRules', 'removeRules']) if (typeof event[key] === 'function') copy[key] = event[key].bind(event)
      Reflect.defineProperty(chrome.runtime, 'onMessage', { value: copy, writable: true })
    }
  }

  if (env.kind === 'offscreen') {
    // Chrome gives an offscreen document chrome.runtime and nothing else; Electron leaves it a handful of others.
    for (const name of Object.keys(chrome)) {
      if (name === 'runtime' || name === 'csi' || name === 'loadTimes') continue
      try {
        delete chrome[name]
      } catch {
        // Stays.
      }
    }
    // Closed to additions, which keeps Chromium from putting them back when another extension loads; what is there
    // stays writable, as in Chrome.
    Object.preventExtensions(chrome)
    if (link && Array.isArray(env.granted)) listenToScopedScripts(link, id)
    return
  }
  // Chromium puts its own API objects back on `chrome` whenever another extension loads, which dropped every
  // replacement made here. Pinned (not configurable), they stay. The object itself is left open and its members
  // writable, as in Chrome: extensions add to it (SponsorBlock's `chrome.contentScripts`) and wrap it in proxies
  // (Proton Pass), neither of which a frozen object allows.
  const pin = (): void => {
    for (const name of Object.getOwnPropertyNames(chrome)) {
      try {
        const d = Object.getOwnPropertyDescriptor(chrome, name)
        if (d?.configurable) Object.defineProperty(chrome, name, 'value' in d ? { value: d.value, writable: true, enumerable: d.enumerable, configurable: false } : { get: d.get, set: d.set, enumerable: d.enumerable, configurable: false })
      } catch {
        // Stays as it is.
      }
    }
  }
  try {
    if (link && Object.isExtensible(chrome)) install(link, id)
  } catch (err) {
    console.error('OpenArc extension APIs not installed', err)
  } finally {
    pin()
  }

  function install(link: Bridge, id: string): void {
    const runtime = chrome.runtime
    // The manifest as the extension published it, the way Chrome hands it over: keys in order, and the browser's language.
    const loaded = runtime.getManifest?.() ?? {}
    const REWRITTEN = ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions', 'content_scripts']
    const ordered = (value: any): any => (Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])])) : value)
    let uiLocale: string | undefined
    try {
      uiLocale = chrome.i18n.getUILanguage().replace(/-/g, '_')
    } catch {
      // No chrome.i18n here.
    }
    const manifest = ordered({
      ...Object.fromEntries(Object.entries(loaded).filter(([key]) => !env.published || !REWRITTEN.includes(key))),
      ...(env.published ?? {}),
      ...(uiLocale && typeof loaded.current_locale === 'string' ? { current_locale: uiLocale } : {})
    })
    const manifestText = JSON.stringify(manifest)
    const mv: number = manifest.manifest_version ?? 2
    // The permissions the extension holds: the manifest's, and of its optional ones those the user has granted. It
    // changes as chrome.permissions grants and removes them (`regate`, below).
    const required: string[] = (manifest.permissions ?? []).filter((p: unknown) => typeof p === 'string')
    const optional: string[] = (manifest.optional_permissions ?? []).filter((p: unknown) => typeof p === 'string')
    // Without the browser's answer, Electron's required list can include permissions that were only optional.
    if (!env.published && !Array.isArray(env.granted)) optional.push(...required.splice(0))
    const asked = new Set<string>([...required, ...optional.filter((p) => env.granted?.includes(p))])

    // -----------------------------------------------------------------------
    // Calls
    // -----------------------------------------------------------------------

    /** A callback learns of failure from chrome.runtime.lastError, set only while it runs. */
    const failing = (message: string, run: () => void): void => {
      try {
        Object.defineProperty(runtime, 'lastError', { value: { message }, configurable: true, enumerable: true })
      } catch {
        // Left as it is.
      }
      try {
        run()
      } catch (err) {
        console.error(err)
      } finally {
        try {
          delete runtime.lastError
        } catch {
          // Left as it is.
        }
      }
    }
    const settle = (result: Promise<unknown>, callback?: Fn | null): unknown => {
      if (!callback) {
        // Before Manifest V3 a call without a callback returned nothing, so nobody is waiting to catch this.
        if (mv < 3) result.catch(() => undefined)
        return result
      }
      result.then(
        (value) => {
          try {
            callback(value)
          } catch (err) {
            console.error(err)
          }
        },
        (err: Error) => failing(err?.message ?? String(err), () => callback())
      )
      return undefined
    }
    /** Namespaces whose optional permission was removed while this context ran. */
    const revoked = new Set<string>()
    const refused = (name: string): boolean => revoked.size > 0 && [...revoked].some((path) => name.startsWith(`${path}.`)) && !(name.startsWith('management.') && OPEN_MANAGEMENT.includes(name.slice(11)))
    const ask = (name: string, args: unknown[]): Promise<unknown> => {
      if (refused(name)) return Promise.reject(new Error(`'${name}' is not available in this context.`))
      return link.invoke(id, name, args).then((reply) => {
        if (!reply.ok) throw new Error(reply.error)
        return reply.value
      })
    }

    const returnsNothing = new Set(spec.sync)
    const KIND: Record<string, string> = { n: 'number', s: 'string', b: 'boolean', o: 'object', a: 'array', f: 'function', '*': 'any' }
    const fits = (kinds: string, v: unknown): boolean =>
      kinds.includes('*') ||
      (typeof v === 'number' && kinds.includes('n')) ||
      (typeof v === 'string' && kinds.includes('s')) ||
      (typeof v === 'boolean' && kinds.includes('b')) ||
      (Array.isArray(v) && kinds.includes('a')) ||
      (typeof v === 'function' && kinds.includes('f')) ||
      (typeof v === 'object' && v !== null && !Array.isArray(v) && kinds.includes('o'))
    const matches = (params: string[], args: unknown[]): boolean => {
      const walk = (p: number, a: number): boolean => {
        if (p === params.length) return a === args.length
        const optional = params[p].endsWith('?')
        const kinds = optional ? params[p].slice(0, -1) : params[p]
        if (a < args.length) {
          const v = args[a]
          if (v === undefined || v === null) {
            if (optional && walk(p + 1, a + 1)) return true
          } else if (fits(kinds, v) && walk(p + 1, a + 1)) return true
        }
        return optional && walk(p + 1, a)
      }
      return walk(0, 0)
    }
    /** Chrome's bindings check arguments before the call leaves the page, and throw. */
    const check = (name: string, args: unknown[]): void => {
      const sig = spec.sigs[name]
      if (sig === undefined) return
      const forms = sig.split(';').map((form) => (form === '-' ? [] : form.split(',')))
      if (forms.some((params) => matches(params, args))) return
      const shown = forms[forms.length - 1].map((p) => `${p.endsWith('?') ? 'optional ' : ''}${[...p.replace('?', '')].map((k) => KIND[k]).join('|')}`)
      throw new TypeError(`Error in invocation of ${name}(${[...shown, 'optional function callback'].join(', ')}): No matching signature.`)
    }
    const call = (name: string, prepare?: ((args: any[]) => unknown[]) | null, as = name, after?: (value: any, args: any[]) => unknown): Fn =>
      function (...args: unknown[]) {
        const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
        while (args.length && args[args.length - 1] === undefined) args.pop()
        check(as, args)
        const asked = ask(name, prepare ? prepare(args) : args)
        const result = after ? asked.then((value) => after(value, args)) : asked
        if (callback || !returnsNothing.has(as)) return settle(result, callback)
        result.catch((err) => console.error(`${as}: ${err.message}`))
        return undefined
      }

    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------

    interface Hooks {
      start?(): void
      stop?(): void
      /** What actually runs for a listener: filters and reply callbacks are added here. */
      adapt?(listener: Fn, extra: unknown[]): Fn
      /** What an event from the browser goes through before the listeners get it. */
      route?(dispatch: Fn): Fn
    }
    const noRules = (): never => {
      throw new Error('This event does not support rules.')
    }
    const makeEvent = (routed?: string, hooks: Hooks = {}): { event: Record<string, Fn>; dispatch: Fn } => {
      const listeners = new Map<Fn, Fn>()
      const dispatch = (...args: unknown[]): void => {
        if (routed && refused(routed)) return
        for (const run of [...listeners.values()]) {
          try {
            run(...args)
          } catch (err) {
            console.error(err)
          }
        }
      }
      const arrive = hooks.route ? hooks.route(dispatch) : dispatch
      const event = {
        addListener: (f: Fn, ...extra: unknown[]) => {
          if (typeof f !== 'function' || listeners.has(f)) return
          listeners.set(f, hooks.adapt ? hooks.adapt(f, extra) : f)
          if (listeners.size > 1) return
          if (routed) link.listen(id, routed, arrive)
          hooks.start?.()
        },
        removeListener: (f: Fn) => {
          if (!listeners.delete(f) || listeners.size) return
          if (routed) link.unlisten(id, routed)
          hooks.stop?.()
        },
        hasListener: (f: Fn) => listeners.has(f),
        hasListeners: () => listeners.size > 0,
        addRules: noRules,
        getRules: noRules,
        removeRules: noRules
      }
      return { event, dispatch }
    }

    // webNavigation's listeners take { url: [UrlFilter] }.
    const urlFilterHit = (filter: any, raw: string): boolean => {
      let u: URL
      try {
        u = new URL(raw)
      } catch {
        return false
      }
      const host = u.hostname
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : 0))
      const noHash = raw.split('#')[0]
      const tests: Record<string, (v: any) => boolean> = {
        hostContains: (v) => `.${host}.`.includes(v),
        hostEquals: (v) => host === v,
        hostPrefix: (v) => host.startsWith(v),
        hostSuffix: (v) => host.endsWith(v),
        pathContains: (v) => u.pathname.includes(v),
        pathEquals: (v) => u.pathname === v,
        pathPrefix: (v) => u.pathname.startsWith(v),
        pathSuffix: (v) => u.pathname.endsWith(v),
        queryContains: (v) => u.search.slice(1).includes(v),
        queryEquals: (v) => u.search.slice(1) === v,
        queryPrefix: (v) => u.search.slice(1).startsWith(v),
        querySuffix: (v) => u.search.slice(1).endsWith(v),
        urlContains: (v) => noHash.includes(v),
        urlEquals: (v) => noHash === v,
        urlPrefix: (v) => noHash.startsWith(v),
        urlSuffix: (v) => noHash.endsWith(v),
        urlMatches: (v) => new RegExp(v).test(noHash),
        originAndPathMatches: (v) => new RegExp(v).test(u.origin + u.pathname),
        schemes: (v) => Array.isArray(v) && v.includes(u.protocol.slice(0, -1)),
        ports: (v) => Array.isArray(v) && v.some((p: any) => (Array.isArray(p) ? port >= p[0] && port <= p[1] : port === p))
      }
      return Object.keys(filter ?? {}).every((k) => {
        try {
          return tests[k] ? tests[k](filter[k]) : true
        } catch {
          return false
        }
      })
    }
    const urlFilter: Hooks['adapt'] = (listener, extra) => {
      const filters = (extra[0] as any)?.url
      if (!Array.isArray(filters) || !filters.length) return listener
      return (details: any, ...rest: unknown[]) => (filters.some((f) => urlFilterHit(f, details?.url ?? '')) ? listener(details, ...rest) : undefined)
    }
    // A document's id is Chromium's own and never reaches OpenArc's browser side: Electron gives it only with the result
    // of a script. So an extension that can run scripts learns each document's id that way as the page commits, and its
    // events carry it as Chrome's do. They wait their turn behind it, which keeps them in order.
    const documents = new Map<string, string>()
    const DOCUMENTED = ['onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']
    let navigations: Promise<unknown> = Promise.resolve()
    let commitsHeard = false
    const documentOf = (tabId: number, frameId: number): Promise<string | undefined> => {
      if (!execute || mv < 3 || !asked.has('scripting')) return Promise.resolve(undefined)
      const found: Promise<string | undefined> = execute({ target: { tabId, frameIds: [frameId] }, func: () => null, injectImmediately: true }).then(
        (results: any[]) => results?.[0]?.documentId,
        () => undefined
      )
      let timer: ReturnType<typeof setTimeout>
      const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1000) })
      return Promise.race([found, timeout]).finally(() => clearTimeout(timer))
    }
    const withDocument = async (name: string, details: any): Promise<any> => {
      if (!details || typeof details.tabId !== 'number' || typeof details.frameId !== 'number') return details
      const key = `${details.tabId}:${details.frameId}`
      if (name === 'onCommitted') {
        // The frames below went with the document that was there.
        if (details.frameId === 0) for (const known of [...documents.keys()]) if (known.startsWith(`${details.tabId}:`)) documents.delete(known)
        documents.delete(key)
      }
      let documentId: string | undefined
      if (DOCUMENTED.includes(name)) {
        // What was learned at the commit holds for as long as commits are heard here.
        documentId = (commitsHeard ? documents.get(key) : undefined) ?? (await documentOf(details.tabId, details.frameId))
        if (documentId && commitsHeard) {
          // Removed subframes and closed tabs may never commit again. A cache
          // miss can ask Chromium for the ID again, as for user script senders.
          documents.delete(key)
          if (documents.size >= 500) documents.delete(documents.keys().next().value!)
          documents.set(key, documentId)
        }
      }
      const parentDocumentId = commitsHeard && details.parentFrameId >= 0 ? documents.get(`${details.tabId}:${details.parentFrameId}`) : undefined
      return documentId || parentDocumentId ? { ...details, ...(documentId ? { documentId } : {}), ...(parentDocumentId ? { parentDocumentId } : {}) } : details
    }
    const navigation = (name: string): Hooks => ({
      adapt: urlFilter,
      route: (dispatch) => (details: unknown) => {
        navigations = navigations
          .then(() => withDocument(name, details))
          .then(
            (described) => dispatch(described),
            () => dispatch(details)
          )
      },
      ...(name === 'onCommitted'
        ? {
            start: () => {
              documents.clear()
              commitsHeard = true
            },
            stop: () => {
              commitsHeard = false
              documents.clear()
            }
          }
        : {})
    })

    // webRequest's listeners take (callback, filter, extraInfoSpec); the filtering is done in the browser, and a blocking listener answers.
    let requestKeys = 0
    // A worker's listeners keep their keys from one run to the next (they are added in the same order each time it starts),
    // so the event that woke it finds the listener it was sent for.
    const context = env.worker ? 'worker' : env.key
    const webRequestEvent = (name: string): Record<string, Fn> => {
      const byKey = new Map<string, Fn>()
      const keys = new Map<Fn, string>()
      const specs = new Map<string, string[]>()
      const dispatch = (hit: string[], details: any, token?: string): void => {
        // Bytes cross from the browser as text.
        for (const part of details?.requestBody?.raw ?? []) {
          if (typeof part.bytes64 !== 'string') continue
          part.bytes = Uint8Array.from(atob(part.bytes64), (c) => c.charCodeAt(0)).buffer
          delete part.bytes64
        }
        for (const key of hit) {
          const listener = byKey.get(key)
          if (!listener) {
            // One of this context's own, removed meanwhile; another context's key is that one's to answer.
            if (token && key.startsWith(`${context}:`)) void link.invoke(id, 'webRequest.reply', [token, key, null])
            continue
          }
          const answer = (response: unknown): void => {
            if (token) void link.invoke(id, 'webRequest.reply', [token, key, response ?? null])
          }
          try {
            if (specs.get(key)?.includes('asyncBlocking')) listener(details, answer)
            else Promise.resolve(listener(details)).then(answer, () => answer(null))
          } catch (err) {
            console.error(err)
            answer(null)
          }
        }
      }
      return {
        addListener: (f: Fn, filter?: unknown, extraInfoSpec?: string[]) => {
          if (typeof f !== 'function' || keys.has(f)) return
          if (!filter || typeof filter !== 'object') throw new TypeError(`Error in invocation of webRequest.${name}.addListener: a filter with urls is required.`)
          const blocking = extraInfoSpec?.includes('blocking') || extraInfoSpec?.includes('asyncBlocking')
          if (blocking && !(name === 'onAuthRequired' ? asked.has('webRequestAuthProvider') || asked.has('webRequestBlocking') : mv < 3 && asked.has('webRequestBlocking'))) {
            throw new Error('You do not have permission to use blocking webRequest listeners. Be sure to declare the webRequestBlocking permission in your manifest. Note that webRequestBlocking is only allowed for extensions that are installed using ExtensionInstallForcelist.')
          }
          const key = `${context}:${name}:${++requestKeys}`
          keys.set(f, key)
          byKey.set(key, f)
          specs.set(key, extraInfoSpec ?? [])
          if (byKey.size === 1) link.listen(id, `webRequest.${name}`, dispatch as Fn)
          ask('webRequest.addListener', [name, key, filter, extraInfoSpec ?? []]).catch((err) => console.error(err.message))
        },
        removeListener: (f: Fn) => {
          const key = keys.get(f)
          if (!key) return
          keys.delete(f)
          byKey.delete(key)
          specs.delete(key)
          void link.invoke(id, 'webRequest.removeListener', [name, key])
          if (!byKey.size) link.unlisten(id, `webRequest.${name}`)
        },
        hasListener: (f: Fn) => keys.has(f),
        hasListeners: () => keys.size > 0,
        addRules: noRules,
        getRules: noRules,
        removeRules: noRules
      }
    }

    // -----------------------------------------------------------------------
    // What stays native, and what is built here
    // -----------------------------------------------------------------------

    /** Electron's own implementation is kept for these when it is there. */
    const NATIVE = ['runtime.', 'i18n.', 'scripting.', 'dom.', 'storage.', 'alarms.', 'extension.', 'offscreen.', 'idle.', 'power.', 'system.cpu.', 'system.memory.', 'tabs.sendMessage', 'tabs.connect', 'tabs.executeScript', 'tabs.insertCSS', 'tabs.removeCSS', 'tabs.sendRequest', 'management.getSelf']
    /** …except these, which Electron has but gets wrong (or never fires). */
    const TAKEN = ['runtime.openOptionsPage', 'runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.getContexts', 'runtime.requestUpdateCheck', 'runtime.reload', 'runtime.onInstalled', 'runtime.onStartup', 'storage.sync', 'storage.managed', 'storage.onChanged', 'extension.isAllowedIncognitoAccess', 'extension.isAllowedFileSchemeAccess']
    if (env.worker) TAKEN.push('alarms.onAlarm', 'storage.local.onChanged', 'storage.session.onChanged')
    const keepNative = (path: string): boolean => NATIVE.some((p) => path.startsWith(p)) && !TAKEN.some((p) => path === p || path.startsWith(`${p}.`))

    const local: Record<string, unknown> = {}
    const nativeTabMessage = chrome.tabs?.sendMessage?.bind(chrome.tabs)
    if (nativeTabMessage && Array.isArray(env.granted) && (env.published || required.includes('scripting') || optional.includes('scripting'))) {
      local['tabs.sendMessage'] = (...args: any[]) => {
        const callback = typeof args.at(-1) === 'function' ? args.pop() as Fn : null
        const [tabId, message, options] = args
        // Chromium alone can resolve a documentId. Leave its signature checks intact as well.
        if (args.length < 2 || args.length > 3 || !Number.isInteger(tabId) ||
            (options != null && (typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => key !== 'frameId') ||
              (options.frameId !== undefined && (!Number.isInteger(options.frameId) || options.frameId < 0))))) {
          return callback ? nativeTabMessage(...args, callback) : nativeTabMessage(...args)
        }
        const payload = JSON.parse(JSON.stringify(message ?? null))
        const run = ask('scripting.tabMessage', [tabId, payload, options?.frameId]).then(answer => {
          if (answer !== null) return (answer as { value?: unknown }).value
          return new Promise((resolve, reject) => {
            nativeTabMessage(tabId, payload, options ?? {}, (value: unknown) => {
              const error = runtime.lastError
              if (error) reject(new Error(error.message))
              else resolve(value)
            })
          })
        })
        return settle(run, callback)
      }
    }
    if (manifestText !== JSON.stringify(loaded)) local['runtime.getManifest'] = () => JSON.parse(manifestText)
    // Chrome's `@@ui_locale` is the browser's language (en_US); Electron's is the folder its own strings came from (en).
    const nativeMessage: Fn | undefined = (() => {
      try {
        return typeof chrome.i18n.getMessage === 'function' ? chrome.i18n.getMessage.bind(chrome.i18n) : undefined
      } catch {
        return undefined
      }
    })()
    if (nativeMessage && uiLocale) local['i18n.getMessage'] = (name: unknown, ...rest: unknown[]) => (typeof name === 'string' && name.toLowerCase() === '@@ui_locale' ? uiLocale : nativeMessage(name, ...rest))
    const read0 = (get: () => any): any => {
      try {
        return get()
      } catch {
        return undefined
      }
    }

    // --- storage: Electron's `local` and `session` are real; `sync` and `managed` are kept by OpenArc. A worker gets no native events at all.
    const storageEvents: Record<string, { event: Record<string, Fn>; dispatch: Fn }> = {}
    let storageFed = false
    const feedStorage = (): void => {
      if (storageFed) return
      storageFed = true
      const spread = (changes: unknown, area: string): void => {
        if (refused('storage.onChanged')) return
        const own = storageEvents[area]
        if (own?.event.hasListeners()) own.dispatch(storageEvents.all.event.hasListeners() ? structuredClone(changes) : changes)
        storageEvents.all.dispatch(changes, area)
      }
      // `sync` and `managed` changes come from OpenArc. For `local` and `session` Electron's own event fires in a page; a worker is told through OpenArc's relay page.
      link.listen(id, 'storage.onChanged', spread as Fn)
      if (env.worker) {
        link.listen(id, 'storage.relayed', spread as Fn)
        void link.invoke(id, 'events.relay', [])
      } else nativeStorageChanged?.addListener((changes: unknown, area: string) => spread(changes, area))
    }
    const nativeStorageChanged = read0(() => chrome.storage.onChanged)
    for (const area of ['all', 'local', 'session', 'sync', 'managed']) storageEvents[area] = makeEvent(undefined, { start: feedStorage })
    local['storage.onChanged'] = storageEvents.all.event
    for (const area of ['local', 'session', 'sync', 'managed']) local[`storage.${area}.onChanged`] = storageEvents[area].event

    // `sync` used to be an alias of `local` here. An extension from that time has its settings copied over once, before its first `sync` call.
    let syncReady: Promise<unknown> | null = null
    const nativeLocal = read0(() => chrome.storage.local)
    const seedSync = (): Promise<unknown> =>
      (syncReady ??= ask('storage.sync.seeded', [])
        .then((seeded) => (seeded || !nativeLocal ? undefined : new Promise((resolve) => nativeLocal.get(null, resolve)).then((items) => ask('storage.sync.seed', [items]))))
        .catch(() => undefined))
    for (const method of ['get', 'getKeys', 'getBytesInUse', 'set', 'remove', 'clear']) {
      local[`storage.sync.${method}`] = (...args: unknown[]) => {
        const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
        while (args.length && args[args.length - 1] === undefined) args.pop()
        if (args.length > (method === 'clear' || method === 'getKeys' ? 0 : 1)) throw new TypeError(`Error in invocation of storage.${method}: No matching signature.`)
        return settle(seedSync().then(() => ask(`storage.sync.${method}`, args)), callback)
      }
    }

    // --- webNavigation frames: a document's id is known to Electron's own extension code only, which gives it with the result of a script.
    const documentsOf = async (tabId: number): Promise<Record<number, string>> => {
      const ids: Record<number, string> = {}
      try {
        for (const r of await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => null })) if (r.documentId) ids[r.frameId] = r.documentId
      } catch {
        // No scripting permission, or a page it may not touch: frames are described without document ids.
      }
      return ids
    }
    const withDocuments = async (tabId: number, frames: any[] | null): Promise<any[] | null> => {
      if (!frames || !frames.length) return frames
      const ids = await documentsOf(tabId)
      return frames.map((frame) => ({ ...frame, ...(ids[frame.frameId] ? { documentId: ids[frame.frameId] } : {}), ...(ids[frame.parentFrameId] ? { parentDocumentId: ids[frame.parentFrameId] } : {}) }))
    }
    local['webNavigation.getAllFrames'] = call('webNavigation.getAllFrames', null, undefined, (frames, args) => withDocuments(args[0]?.tabId, frames))
    local['webNavigation.getFrame'] = call(
      'webNavigation.getFrame',
      (args) => (typeof args[0]?.documentId === 'string' && typeof args[0]?.tabId !== 'number' ? [{ documentId: args[0].documentId }] : args),
      undefined,
      async (frame, args) => {
        const wanted = args[0]?.documentId
        const one = ({ frameId: _frameId, ...rest }: any): unknown => rest
        if (typeof args[0]?.tabId === 'number') {
          const found = frame && (await withDocuments(args[0].tabId, [frame]))![0]
          return found && (wanted === undefined || found.documentId === wanted) ? one(found) : null
        }
        // By document alone: the tab has to be found first.
        for (const tab of ((await ask('tabs.query', [{ status: 'complete' }])) as any[]) ?? []) {
          const found = ((await withDocuments(tab.id, (await ask('webNavigation.getAllFrames', [{ tabId: tab.id }])) as any[])) ?? []).find((f) => f.documentId === wanted)
          if (found) return one(found)
        }
        return null
      }
    )

    // --- alarms in a worker: fired natively, but only into pages.
    if (env.worker) local['alarms.onAlarm'] = makeEvent('alarms.onAlarm', { start: () => void link.invoke(id, 'events.relay', []) }).event

    // --- native messaging
    local['runtime.connectNative'] = (application: string) => {
      if (typeof application !== 'string') throw new TypeError('Error in invocation of runtime.connectNative(string application): No matching signature.')
      const onMessage = makeEvent()
      const onDisconnect = makeEvent()
      let open = true
      const port: any = { name: application, onMessage: onMessage.event, onDisconnect: onDisconnect.event }
      const connection = link.native(
        id,
        application,
        (message) => onMessage.dispatch(message, port),
        (error) => {
          if (!open) return
          open = false
          if (error) failing(error, () => onDisconnect.dispatch(port))
          else onDisconnect.dispatch(port)
        }
      )
      port.postMessage = (message: unknown) => {
        if (!open) throw new Error('Attempting to use a disconnected port object')
        connection.send(message)
      }
      port.disconnect = () => {
        open = false
        connection.disconnect()
      }
      return port
    }

    // --- contextMenus: the click handler stays in the page
    const menuClicks = new Map<string, Fn>()
    let menuCounter = 0
    let menuListening = false
    const keepClick = (onclick: Fn, key: string): void => {
      if (typeof onclick !== 'function') return
      menuClicks.set(key, onclick)
      if (!menuListening) {
        menuListening = true
        chrome.contextMenus.onClicked.addListener((info: any, tab: unknown) => menuClicks.get(String(info.menuItemId))?.(info, tab))
      }
    }
    local['contextMenus.create'] = (properties: any, callback?: Fn) => {
      if (!properties || typeof properties !== 'object') throw new TypeError('Error in invocation of contextMenus.create(object createProperties, optional function callback): No matching signature.')
      const generated = properties.id === undefined || properties.id === null
      const menuId = generated ? ++menuCounter : properties.id
      const { onclick, ...rest } = properties
      const result = ask('contextMenus.create', [{ ...rest, id: generated ? String(menuId) : menuId, generatedId: generated }])
        .then(() => keepClick(onclick, String(menuId)))
      if (typeof callback === 'function') settle(result, callback)
      else result.catch((err) => console.error(`Unchecked runtime.lastError: ${err.message}`))
      return menuId
    }
    local['contextMenus.update'] = call('contextMenus.update', (args) => {
      const { onclick, ...rest } = args[1]
      args[1] = onclick
      return [args[0], rest]
    }, undefined, (_, args) => keepClick(args[1], String(args[0])))
    local['contextMenus.remove'] = call('contextMenus.remove', null, undefined, (removed: (string | number)[]) => {
      for (const key of removed) menuClicks.delete(String(key))
    })
    local['contextMenus.removeAll'] = call('contextMenus.removeAll', null, undefined, () => menuClicks.clear())

    // --- action icons: pixels can't cross to the browser as ImageData
    const pixels = (image: any): unknown => {
      if (!image || typeof image !== 'object') return image
      if (image.data && typeof image.width === 'number') {
        let binary = ''
        const bytes = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength)
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        return { width: image.width, height: image.height, rgba: btoa(binary) }
      }
      return Object.fromEntries(Object.entries(image).map(([size, one]) => [size, pixels(one)]))
    }
    const iconArgs = (args: any[]): unknown[] => [args[0] && typeof args[0] === 'object' && args[0].imageData ? { ...args[0], imageData: pixels(args[0].imageData) } : args[0]]
    local['action.setIcon'] = call('action.setIcon', iconArgs)

    // --- badge colours: Chrome takes a CSS colour as well as [r, g, b, a], and only a page or worker can read one
    const cssColour = (value: unknown): unknown => {
      if (typeof value !== 'string') return value
      try {
        const ctx = new g.OffscreenCanvas(1, 1).getContext('2d')
        const read = (from: string): string => {
          ctx.fillStyle = from
          ctx.fillStyle = value
          return ctx.fillStyle
        }
        const parsed = read('#000000')
        // Not a colour: the style stays what it was. The browser answers with Chrome's error.
        if (parsed !== read('#ffffff')) return value
        const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(parsed)
        if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16), 255]
        const rgba = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(parsed)
        if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Math.round(Number(rgba[4]) * 255)]
      } catch {
        // No canvas here.
      }
      return value
    }
    const colourArgs = (args: any[]): unknown[] => [args[0] && typeof args[0] === 'object' ? { ...args[0], color: cssColour(args[0].color) } : args[0]]
    local['action.setBadgeBackgroundColor'] = call('action.setBadgeBackgroundColor', colourArgs)
    local['action.setBadgeTextColor'] = call('action.setBadgeTextColor', colourArgs)

    // --- chrome.extension in content scripts: OpenArc puts a file in each installed extension that defines it
    // (src/main/extensionAccess.ts) and lists it first in the manifest's content scripts. Scripts injected from here get it the same way.
    const SHIM = 'openarc-content.js'
    let shim: Promise<boolean> | null = null
    const shimmed = (): Promise<boolean> =>
      (shim ??= g.fetch(runtime.getURL(SHIM), { method: 'HEAD' }).then(
        (r: any) => !!r.ok,
        () => false
      ))
    const scripting = read0(() => chrome.scripting)
    // Saved methods outlive an optional grant. Check before asking for access or the shim and again at each native call.
    const withScripting = <T>(name: string, run: () => Promise<T>): Promise<T> =>
      asked.has('scripting') ? run() : Promise.reject(new Error(`'scripting.${name}' is not available in this context.`))
    const nativeScripting = (name: string): Fn | undefined => {
      if (typeof scripting?.[name] !== 'function') return undefined
      const native = scripting[name].bind(scripting)
      return (...args: any[]) => withScripting(name, () => native(...args))
    }
    // Native calls keep Chromium's own extension world. A temporary grant instead uses the checked
    // frame list and the document preload, with one final permission check immediately before execution.
    const execute = nativeScripting('executeScript')
    type Access = { frameIds: number[]; scoped?: boolean } | null
    const access = (where: any): Promise<Access> =>
      ask('scripting.access', [{ tabId: where.tabId, frameIds: where.frameIds, documentIds: where.documentIds, allFrames: where.allFrames }]) as Promise<Access>
    for (const name of ['executeScript', 'insertCSS', 'removeCSS']) {
      const native = name === 'executeScript' ? execute : nativeScripting(name)
      local[`scripting.${name}`] = (injection: any, callback?: Fn) => {
        if (native && asked.has('scripting') && (!injection || typeof injection !== 'object' || !injection.target)) return callback ? native(injection, callback) : native(injection)
        const run = withScripting(name, async () => {
          const narrowed = await access(injection.target)
          if (narrowed !== null && !Array.isArray(narrowed?.frameIds)) throw new Error('Unable to check site access.')
          const allowed = narrowed ? { ...injection, target: { tabId: injection.target.tabId, frameIds: narrowed.frameIds } } : injection
          if (narrowed?.scoped || !native) {
            const func = typeof allowed.func === 'function' ? Function.prototype.toString.call(allowed.func) : undefined
            return withScripting(name, () => ask('scripting.inject', [{ ...allowed, func, kind: name }]))
          }
          if (name !== 'executeScript' || allowed.world === 'MAIN') return native(allowed)
          const ready = await withScripting(name, shimmed)
          if (!ready) return native(allowed)
          if (Array.isArray(allowed.files) && allowed.files.length) return native({ ...allowed, files: [SHIM, ...allowed.files] })
          await native({ target: allowed.target, files: [SHIM], ...(allowed.injectImmediately ? { injectImmediately: true } : {}) }).catch(() => {})
          return native(allowed)
        })
        return settle(run, typeof callback === 'function' ? callback : null)
      }
    }
    const withShim = (scripts: any): any =>
      Array.isArray(scripts) ? scripts.map((one) => (one && typeof one === 'object' && one.world !== 'MAIN' && Array.isArray(one.js) && one.js.length && !one.js.includes(SHIM) ? { ...one, js: [SHIM, ...one.js] } : one)) : scripts
    for (const name of ['registerContentScripts', 'updateContentScripts', 'getRegisteredContentScripts', 'unregisterContentScripts']) {
      const native = nativeScripting(name)
      local[`scripting.${name}`] = (...args: any[]) => {
        const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
        const run = withScripting(name, async () => {
          const input = args[0] === undefined ? undefined : JSON.parse(JSON.stringify(args[0]))
          const decision = await ask('scripting.registration', [name, input]) as { native?: boolean; value?: unknown }
          if (!decision || typeof decision !== 'object') throw new Error('Unable to check site access.')
          if (!decision.native) return decision.value
          if (!native) throw new Error(`'scripting.${name}' is not available in this context.`)
          if (name === 'registerContentScripts' || name === 'updateContentScripts') {
            const ready = await withScripting(name, shimmed)
            return native(ready ? withShim(input) : input)
          }
          const list = await (input === undefined ? native() : native(input))
          if (name === 'getRegisteredContentScripts') return (list ?? []).map((one: any) => Array.isArray(one?.js) && one.js.includes(SHIM) ? { ...one, js: one.js.filter((file: string) => file !== SHIM) } : one)
          return list
        })
        return settle(run, callback)
      }
    }

    // --- extension.getViews: the windows of the extension's other pages. Chrome reads them out of the process they all
    // share; here each page signs a book kept on the background page, which every page can reach.
    if (!env.worker) {
      const BOOK = '__openarcViews'
      const nativeBackground: Fn | undefined = read0(() => (typeof chrome.extension.getBackgroundPage === 'function' ? chrome.extension.getBackgroundPage.bind(chrome.extension) : undefined))
      const own = (w: any): boolean => !!read0(() => !!w && !w.closed && w.location.origin === g.location.origin)
      const background = (): any => {
        const page = env.kind === 'background' ? g : read0(() => nativeBackground?.())
        return own(page) ? page : null
      }
      if (!nativeBackground) local['extension.getBackgroundPage'] = () => null
      const mine = { window: g, kind: env.kind, tabId: env.tabId, windowId: env.windowId }
      let signed = false
      const sign = (): void => {
        const page = signed ? null : background()
        if (!page) return
        try {
          if (!page[BOOK]) Object.defineProperty(page, BOOK, { value: new Set(), enumerable: false })
          page[BOOK].add(mine)
          signed = true
          g.addEventListener('pagehide', () => read0(() => page[BOOK].delete(mine)))
        } catch {
          // The background page is not reachable from here.
        }
      }
      // This runs before the document is the extension's as far as Chromium's own getBackgroundPage is concerned: asked again once it is.
      sign()
      for (const when of ['DOMContentLoaded', 'load']) g.addEventListener?.(when, sign, { once: true })
      g.setTimeout(sign, 0)
      local['extension.getViews'] = (wanted?: any) => {
        const found = new Map<any, any>()
        const add = (w: any, info?: any): void => {
          if (own(w) && !found.has(w)) found.set(w, info)
        }
        add(g, mine)
        const page = background()
        if (page) {
          add(page, { kind: 'background', windowId: -1 })
          for (const view of read0(() => [...page[BOOK]]) ?? []) add(view.window, view)
        }
        for (const near of [read0(() => g.opener), read0(() => g.parent), read0(() => g.top)]) add(near)
        for (let i = 0; i < (read0(() => g.frames.length) ?? 0); i++) add(read0(() => g.frames[i]))
        return [...found]
          .filter(([, info]) => {
            if (wanted?.type && info?.kind !== wanted.type) return false
            if (typeof wanted?.tabId === 'number' && wanted.tabId !== -1 && info?.tabId !== wanted.tabId) return false
            if (typeof wanted?.windowId === 'number' && wanted.windowId !== -1 && info?.windowId !== wanted.windowId) return false
            return true
          })
          .map(([w]) => w)
      }
    }

    local['identity.getRedirectURL'] = (path = '') => `https://${id}.chromiumapp.org/${String(path).replace(/^\//, '')}`

    // --- webAuthenticationProxy: Chrome's bindings name the dictionary types in their errors, which the generic check cannot
    {
      const wapKind = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v)
      interface WapProp {
        kind: 'integer' | 'string' | 'boolean' | 'dom'
        required?: boolean
      }
      const DOM_EXCEPTION: Record<string, WapProp> = { message: { kind: 'string', required: true }, name: { kind: 'string', required: true } }
      const wapCheckDict = (obj: Record<string, unknown>, wanted: Record<string, WapProp>, wrap: (message: string) => string): void => {
        for (const key of Object.keys(wanted).sort()) {
          const want = wanted[key]
          const v = obj[key]
          if (v === undefined) {
            if (want.required) throw new TypeError(wrap(`Missing required property '${key}'.`))
            continue
          }
          if (want.kind === 'dom') {
            if (!v || typeof v !== 'object' || Array.isArray(v)) throw new TypeError(wrap(`Error at property '${key}': Invalid type: expected webAuthenticationProxy.DOMExceptionDetails, found ${wapKind(v)}.`))
            wapCheckDict(v as Record<string, unknown>, DOM_EXCEPTION, (m) => wrap(`Error at property '${key}': ${m}`))
          } else if (want.kind === 'integer' ? !(typeof v === 'number' && Number.isInteger(v)) : typeof v !== want.kind) {
            throw new TypeError(wrap(`Error at property '${key}': Invalid type: expected ${want.kind}, found ${wapKind(v)}.`))
          }
        }
        const extra = Object.keys(obj).find((k) => !(k in wanted))
        if (extra !== undefined) throw new TypeError(wrap(`Unexpected property: '${extra}'.`))
      }
      const WAP_METHODS: [string, string, Record<string, WapProp>][] = [
        ['completeCreateRequest', 'CreateResponseDetails', { error: { kind: 'dom' }, requestId: { kind: 'integer', required: true }, responseJson: { kind: 'string' } }],
        ['completeGetRequest', 'GetResponseDetails', { error: { kind: 'dom' }, requestId: { kind: 'integer', required: true }, responseJson: { kind: 'string' } }],
        ['completeIsUvpaaRequest', 'IsUvpaaResponseDetails', { isUvpaa: { kind: 'boolean', required: true }, requestId: { kind: 'integer', required: true } }]
      ]
      for (const [fn, type, props] of WAP_METHODS) {
        const name = `webAuthenticationProxy.${fn}`
        local[name] = (...args: unknown[]) => {
          const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
          while (args.length && args[args.length - 1] === undefined) args.pop()
          const prefix = `Error in invocation of webAuthenticationProxy.${fn}(webAuthenticationProxy.${type} details, optional function callback): `
          const details = args[0]
          if (args.length !== 1 || !details || typeof details !== 'object' || Array.isArray(details)) throw new TypeError(`${prefix}No matching signature.`)
          wapCheckDict(details as Record<string, unknown>, props, (m) => `${prefix}Error at parameter 'details': ${m}`)
          return settle(ask(name, [details]), callback)
        }
      }
    }

    // --- declarativeContent: rules are kept in the browser; the classes only carry their options
    const kind = (instanceType: string) =>
      function (this: any, options?: object) {
        Object.assign(this, options, { instanceType })
      }
    for (const name of ['PageStateMatcher', 'ShowAction', 'ShowPageAction', 'SetIcon', 'RequestContentScript']) local[`declarativeContent.${name}`] = kind(`declarativeContent.${name}`)
    local['declarativeContent.onPageChanged'] = {
      ...makeEvent().event,
      addRules: call('declarativeContent.addRules', (args) => [JSON.parse(JSON.stringify(args[0] ?? []))]),
      removeRules: call('declarativeContent.removeRules'),
      getRules: call('declarativeContent.getRules')
    }

    // --- events whose listeners answer through a callback
    const replying = (name: string, replyTo: string): Record<string, Fn> =>
      makeEvent(name, {
        adapt: (listener) =>
          (token: string, ...args: unknown[]) => {
            let answered = false
            const answer = (value?: unknown): void => {
              if (answered) return
              answered = true
              void link.invoke(id, replyTo, [token, value ?? null])
            }
            const result = listener(...args, answer)
            // Returning true means "I will answer later", as in runtime.onMessage.
            if (result !== true && !answered && name === 'downloads.onDeterminingFilename') answer()
            return result
          }
      }).event
    local['downloads.onDeterminingFilename'] = replying('downloads.onDeterminingFilename', 'downloads.suggest')
    local['omnibox.onInputChanged'] = replying('omnibox.onInputChanged', 'omnibox.suggest')

    // --- tts: progress comes back to the onEvent function given in the options
    const utterances = new Map<string, Fn>()
    let utteranceCount = 0
    let ttsListening = false
    const speak =
      (name: string) =>
      (text: string, options?: any, callback?: Fn) => {
        if (typeof options === 'function') [options, callback] = [undefined, options]
        if (typeof text !== 'string') throw new TypeError(`Error in invocation of ${name}(string utterance, optional object options, optional function callback): No matching signature.`)
        const { onEvent, ...rest } = options ?? {}
        const key = `${env.key}:${++utteranceCount}`
        if (typeof onEvent === 'function') {
          utterances.set(key, onEvent)
          if (!ttsListening) {
            ttsListening = true
            link.listen(id, 'tts.onEvent', ((utterance: string, event: any) => {
              const notify = utterances.get(utterance)
              if (['end', 'interrupted', 'cancelled', 'error'].includes(event?.type)) utterances.delete(utterance)
              notify?.(event)
            }) as Fn)
          }
        }
        return settle(ask(name, [text, rest, key]).catch((err) => {
          utterances.delete(key)
          throw err
        }), callback)
      }
    local['tts.speak'] = speak('tts.speak')

    // --- ttsEngine: the engine reports progress through the function it is handed
    local['ttsEngine.onSpeak'] = makeEvent('ttsEngine.onSpeak', {
      adapt: (listener) => (requestId: number, utterance: string, options: unknown) => listener(utterance, options, (event: unknown) => void link.invoke(id, 'ttsEngine.sendTtsEvent', [requestId, event]))
    }).event

    // --- pageCapture: the page arrives as text and is handed over as the Blob Chrome gives
    local['pageCapture.saveAsMHTML'] = call('pageCapture.saveAsMHTML', null, undefined, (encoded: string) => new Blob([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], { type: 'multipart/related' }))

    // --- tabCapture.capture: the stream is opened here, in the page that asked, from the id the browser gives for the tab
    local['tabCapture.capture'] = (options: any, callback: Fn) => {
      if (!options || typeof options !== 'object' || typeof callback !== 'function') throw new TypeError('Error in invocation of tabCapture.capture(object options, function callback): No matching signature.')
      const from = (streamId: string, extra: any): unknown => ({ mandatory: { ...(extra?.mandatory ?? {}), chromeMediaSource: 'tab', chromeMediaSourceId: streamId }, ...(extra?.optional ? { optional: extra.optional } : {}) })
      const opened = !options.audio && !options.video ? Promise.reject(new Error('Capture failed. No audio or video requested.')) : ask('tabCapture.getMediaStreamId', [{}]).then((streamId) => g.navigator.mediaDevices.getUserMedia({ audio: options.audio ? from(streamId as string, options.audioConstraints) : false, video: options.video ? from(streamId as string, options.videoConstraints) : false }))
      opened.then(
        (stream: unknown) => callback(stream),
        (err: Error) => failing(err?.message ?? String(err), () => callback(null))
      )
    }

    // --- messages and ports from the user scripts an extension registered (chrome.userScripts with `messaging`)
    // The sender's document id is learned once per document (the browser side numbers them); everything from the script
    // worlds goes through one queue so a lookup holds back what came after it, not the order.
    const scriptDocuments = new Map<number, string>()
    let scriptQueue: Promise<unknown> = Promise.resolve()
    const queued = <T>(task: () => T | Promise<T>): Promise<T> => {
      const next = scriptQueue.then(task)
      scriptQueue = next.catch((err) => console.error(err))
      return next
    }
    const scriptSender = async (raw: any): Promise<unknown> => {
      const { openarcDocument: document, ...sender } = raw ?? {}
      if (typeof document !== 'number' || typeof sender.tab?.id !== 'number') return sender
      let documentId = scriptDocuments.get(document)
      if (!documentId) {
        documentId = await documentOf(sender.tab.id, sender.frameId ?? 0)
        if (documentId) {
          if (scriptDocuments.size > 500) scriptDocuments.clear()
          scriptDocuments.set(document, documentId)
        }
      }
      return documentId ? { ...sender, documentId } : sender
    }
    const scriptMessages = makeEvent(undefined, {
      start: () =>
        link.listen(id, 'runtime.onUserScriptMessage', ((token: string, message: unknown, raw: unknown) => {
          void queued(async () => {
            const sender = await scriptSender(raw)
            const state = { later: false, answered: false }
            const answer = (value?: unknown): void => {
              if (state.answered) return
              state.answered = true
              void link.invoke(id, 'userScripts.reply', [token, value ?? null])
            }
            scriptMessages.dispatch(message, sender, answer, state)
            // Nobody answered or promised to: the sender is told so now, as in Chrome.
            if (!state.answered && !state.later) answer()
          })
        }) as Fn),
      stop: () => link.unlisten(id, 'runtime.onUserScriptMessage'),
      adapt: (listener) => (message: unknown, sender: unknown, answer: Fn, state: { later: boolean }) => {
        const result = listener(message, sender, answer)
        if (result === true) state.later = true
        else if (result && typeof result.then === 'function') {
          state.later = true
          result.then(answer, () => answer())
        }
      }
    })
    local['runtime.onUserScriptMessage'] = scriptMessages.event
    const scriptPorts = new Map<string, { port: any; onMessage: { dispatch: Fn }; onDisconnect: { dispatch: Fn } }>()
    let scriptPortsFed = false
    const scriptPort = (portId: string, name: string, sender: unknown): any => {
      const known = scriptPorts.get(portId)
      if (known) return known.port
      const onMessage = makeEvent()
      const onDisconnect = makeEvent()
      let open = true
      const port: any = {
        name,
        sender,
        onMessage: onMessage.event,
        onDisconnect: onDisconnect.event,
        postMessage: (message: unknown) => {
          if (!open) throw new Error('Attempting to use a disconnected port object')
          void link.invoke(id, 'userScripts.portPost', [portId, message])
        },
        disconnect: () => {
          if (!open) return
          open = false
          scriptPorts.delete(portId)
          void link.invoke(id, 'userScripts.portDisconnect', [portId])
        }
      }
      scriptPorts.set(portId, {
        port,
        onMessage,
        onDisconnect: {
          dispatch: () => {
            open = false
            onDisconnect.dispatch(port)
          }
        }
      })
      return port
    }
    local['runtime.onUserScriptConnect'] = makeEvent('runtime.onUserScriptConnect', {
      start: () => {
        if (scriptPortsFed) return
        scriptPortsFed = true
        link.listen(id, 'userScripts.portMessage', ((portId: string, message: unknown) => {
          void queued(() => {
            const entry = scriptPorts.get(portId)
            entry?.onMessage.dispatch(message, entry.port)
          })
        }) as Fn)
        link.listen(id, 'userScripts.portDisconnected', ((portId: string) => {
          void queued(() => {
            const entry = scriptPorts.get(portId)
            scriptPorts.delete(portId)
            entry?.onDisconnect.dispatch()
          })
        }) as Fn)
      },
      route: (dispatch) => (portId: string, name: string, raw: unknown) => void queued(async () => dispatch(portId, name, await scriptSender(raw))),
      adapt: (listener) => (portId: string, name: string, sender: unknown) => listener(scriptPort(portId, name, sender))
    }).event

    // --- userScripts.execute: documents by their ids, and each result's, as far as the extension may run scripts to learn them
    local['userScripts.execute'] = function (...args: any[]) {
      const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
      check('userScripts.execute', args)
      const details = args[0]
      const target = details?.target
      const ran = (async () => {
        const ids = typeof target?.tabId === 'number' ? await documentsOf(target.tabId) : {}
        let sent = details
        if (Array.isArray(target?.documentIds) && target.documentIds.length && Object.keys(ids).length) {
          if (target.allFrames) throw new Error("Cannot specify both 'allFrames' and 'documentIds'.")
          if (target.frameIds?.length) throw new Error("Cannot specify both 'frameIds' and 'documentIds'.")
          const frameIds = target.documentIds.map((wanted: string) => {
            const found = Object.keys(ids).find((frameId) => ids[Number(frameId)] === wanted)
            if (found === undefined) throw new Error(`No document with id ${wanted} in tab with id ${target.tabId}`)
            return Number(found)
          })
          const { documentIds: _documentIds, ...rest } = target
          sent = { ...details, target: { ...rest, frameIds } }
        }
        const results = (await ask('userScripts.execute', [sent])) as any[]
        return Array.isArray(results) ? results.map((r) => (ids[r?.frameId] ? { documentId: ids[r.frameId], ...r } : r)) : results
      })()
      return settle(ran, callback)
    }

    // --- desktopCapture answers through its callback and returns a request id at once
    let captureRequests = 0
    local['desktopCapture.chooseDesktopMedia'] = (sources: string[], targetTab?: any, callback?: Fn) => {
      if (typeof targetTab === 'function') [targetTab, callback] = [undefined, targetTab]
      if (!Array.isArray(sources) || typeof callback !== 'function') throw new TypeError('Error in invocation of desktopCapture.chooseDesktopMedia(array sources, optional object targetTab, function callback): No matching signature.')
      const request = ++captureRequests
      ask('desktopCapture.chooseDesktopMedia', [`${env.key}:${request}`, sources, targetTab?.id ?? null]).then(
        (answer: any) => callback!(answer?.streamId ?? '', answer?.options ?? { canRequestAudioTrack: false }),
        () => callback!('', { canRequestAudioTrack: false })
      )
      return request
    }
    local['desktopCapture.cancelChooseDesktopMedia'] = (request: number) => void link.invoke(id, 'desktopCapture.cancelChooseDesktopMedia', [`${env.key}:${request}`])

    // --- a host access request for a document: the browser side knows tabs, and documents are known here
    for (const name of ['permissions.addHostAccessRequest', 'permissions.removeHostAccessRequest']) {
      local[name] = call(name, (args) => {
        const request = args[0]
        if (!request || typeof request.documentId !== 'string' || request.tabId !== undefined) return args
        const known = [...documents].find(([, documentId]) => documentId === request.documentId)
        if (!known) return args
        const { documentId: _documentId, ...rest } = request
        return [{ ...rest, tabId: Number(known[0].split(':')[0]) }]
      })
    }

    // --- permissions: what is granted or removed changes which namespaces there are (`regate`, with the tree below),
    // in the context that asked before its call returns and in the others before their listeners hear of it
    for (const [name, adds] of [['permissions.onAdded', true], ['permissions.onRemoved', false]] as const) {
      const changed = makeEvent()
      link.listen(id, name, ((set: any) => {
        const permissions: string[] = Array.isArray(set?.permissions) ? set.permissions : []
        regate(adds ? permissions : [], adds ? [] : permissions)
        changed.dispatch(set)
      }) as Fn)
      local[name] = changed.event
    }
    const afterRequest = (adds: boolean) => (done: unknown, args: any[]) => {
      const permissions: string[] = done === true && Array.isArray(args[0]?.permissions) ? args[0].permissions : []
      regate(adds ? permissions : [], adds ? [] : permissions)
      return done
    }
    local['permissions.request'] = call('permissions.request', null, undefined, afterRequest(true))
    local['permissions.remove'] = call('permissions.remove', null, undefined, afterRequest(false))

    // -----------------------------------------------------------------------
    // The tree
    // -----------------------------------------------------------------------

    const gateOpen = (path: string): boolean => {
      const gate = spec.gate[path]
      if (!gate) return true
      if (gate.manifest) return manifest[gate.manifest] !== undefined
      const p = gate.permission!
      if (asked.has(p)) return true
      if (p === 'declarativeNetRequest') return asked.has('declarativeNetRequestWithHostAccess')
      if (p === 'accessibilityFeatures.modify') return asked.has('accessibilityFeatures.read')
      return false
    }
    // Members Chrome gives only with a permission, in namespaces that are there without it; and Manifest V2's own.
    const OPEN_MANAGEMENT = ['getSelf', 'uninstallSelf', 'getPermissionWarningsByManifest']
    const NATIVE_MESSAGING = ['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.onConnectNative']
    const V2_ONLY = ['tabs.onActiveChanged', 'tabs.onHighlightChanged', 'tabs.onSelectionChanged']
    const memberGate = (name: string, shape: unknown): string | undefined => {
      if (NATIVE_MESSAGING.includes(name)) return 'nativeMessaging'
      if (name.startsWith('management.') && (shape === 'f' || shape === 'e') && !OPEN_MANAGEMENT.includes(name.slice(11))) return 'management'
      return undefined
    }
    const isLeafObject = (node: object): boolean => Object.values(node).every((v) => v === null || typeof v !== 'object') && !Object.values(node).some((v) => v === 'f' || v === 'e')
    const read = (target: any, key: string): unknown => {
      try {
        return target?.[key]
      } catch {
        return undefined
      }
    }
    const pageOnly = new Set(spec.page)
    /** Namespaces rebuilt from nothing: Electron's object is there but must not be reached (`sync` was an alias of `local`; `system.storage` crashes the browser). */
    const FRESH = ['storage.sync', 'storage.managed', 'system.storage', 'declarativeNetRequest', 'webRequest']

    const drop = (target: any, key: string): boolean => {
      try {
        if (!delete target[key]) target[key] = undefined
      } catch {
        try {
          target[key] = undefined
        } catch {
          // Stays.
        }
      }
      return read(target, key) === undefined
    }
    /**
     * Electron's own namespaces whose permission the manifest lists as optional and the user has not granted. Chromium
     * was told they are required (extensionAccess.ts: nothing can grant it one later), so they are here already; the
     * extension gets each when Chrome would give it.
     */
    const natives = new Map<string, unknown>()
    const optionalPaths = Object.keys(spec.gate).filter((path) => spec.gate[path].permission && optional.includes(spec.gate[path].permission!))
    const withheld = (path: string): boolean => optionalPaths.includes(path) && !gateOpen(path)
    const optionalMember = (name: string): boolean => optionalPaths.some((path) => name.startsWith(`${path}.`))
    /** A native function of such a namespace: refused, as Chrome refuses it, once the permission is taken back. */
    const guard = (name: string, native: Fn): Fn =>
      function (...args: unknown[]) {
        if (!refused(name)) return native(...args)
        const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
        return settle(Promise.reject(new Error(`'${name}' is not available in this context.`)), callback)
      }
    const guardEvent = (name: string, native: any): Record<string, Fn> => {
      const forward = (...args: unknown[]): void => {
        if (!refused(name)) dispatch(...args)
      }
      const { event, dispatch } = makeEvent(undefined, { start: () => native.addListener(forward), stop: () => native.removeListener(forward) })
      return event
    }
    const build = (target: any, node: Record<string, unknown>, path: string): any => {
      let out = target
      const put = (key: string, value: unknown): void => {
        try {
          Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true })
          if (out[key] === value) return
        } catch {
          // A native object that won't take the member: carry on with a copy that will.
        }
        const copy: any = {}
        for (const k in out) {
          const v = read(out, k)
          copy[k] = typeof v === 'function' ? v.bind(out) : v
        }
        out = copy
        out[key] = value
      }
      const omit = (key: string): void => {
        if (drop(out, key)) return
        const copy: any = {}
        for (const k in out) {
          if (k === key) continue
          const v = read(out, k)
          copy[k] = typeof v === 'function' ? v.bind(out) : v
        }
        out = copy
      }
      for (const [key, shape] of Object.entries(node)) {
        const name = path ? `${path}.${key}` : key
        if (env.worker && pageOnly.has(name)) continue
        const here = read(out, key)
        const needs = memberGate(name, shape)
        if (needs && !asked.has(needs)) {
          if (here !== undefined) omit(key)
          continue
        }
        if (name in local) {
          put(key, local[name])
        } else if (shape === 'f') {
          if (typeof here === 'function' && keepNative(name)) {
            if (optionalMember(name)) put(key, guard(name, here.bind(out)))
            continue
          }
          put(key, call(name))
        } else if (shape === 'e') {
          if (here && keepNative(name)) {
            if (optionalMember(name) && typeof read(here, 'addListener') === 'function') put(key, guardEvent(name, here))
            continue
          }
          put(key, name.startsWith('webRequest.') ? webRequestEvent(key) : makeEvent(name, name.startsWith('webNavigation.') ? navigation(key) : {}).event)
        } else if (shape && typeof shape === 'object') {
          if (isLeafObject(shape)) {
            if (here === undefined) put(key, { ...shape })
            continue
          }
          if (here !== undefined && withheld(name)) {
            natives.set(name, here)
            omit(key)
            continue
          }
          if (here === undefined && !gateOpen(name)) continue
          const sub = here && typeof here === 'object' && !FRESH.includes(name) ? here : {}
          const built = build(sub, shape as Record<string, unknown>, name)
          if (built !== here) put(key, built)
        } else if (here === undefined && shape !== null) {
          put(key, shape)
        }
      }
      return out
    }

    const place = (target: any, key: string, value: unknown): void => {
      try {
        const d = Object.getOwnPropertyDescriptor(target, key)
        if (d && !d.configurable && d.writable) Object.defineProperty(target, key, { value })
        else Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
      } catch (err) {
        console.error(err)
      }
    }
    for (const [name, shape] of Object.entries(spec.tree)) {
      if (!shape || typeof shape !== 'object') continue
      const here = read(chrome, name)
      if (here !== undefined && withheld(name)) {
        natives.set(name, here)
        drop(chrome, name)
        continue
      }
      if (here === undefined && !gateOpen(name)) continue
      const ns = build(here && typeof here === 'object' && !FRESH.includes(name) ? here : {}, shape as Record<string, unknown>, name)
      // Only a holder of gated namespaces (chrome.system), none of which this extension has.
      if (!Object.keys(ns).some((key) => read(ns, key) !== undefined) && (here === undefined || Object.keys(shape).every((key) => spec.gate[`${name}.${key}`]))) {
        if (here !== undefined) drop(chrome, name)
        continue
      }
      try {
        Object.defineProperty(chrome, name, { value: ns, enumerable: true, configurable: true })
      } catch (err) {
        console.error(err)
      }
    }

    // A sibling load refreshes Chromium's lazy bindings, including deleted namespaces. Reserve their slots
    // before pinning so an explicit grant can still populate them and an unrelated reload cannot.
    for (const path of optionalPaths) {
      if (!withheld(path) || !(natives.has(path) || loaded.permissions?.includes(spec.gate[path].permission))) continue
      const top = path.split('.')[0]
      if (read(chrome, top) === undefined) place(chrome, top, undefined)
    }

    // Electron still has the tab events Chrome took away with Manifest V3.
    if (mv >= 3) for (const name of V2_ONLY) if (read(chrome.tabs, name.slice(5)) !== undefined) drop(chrome.tabs, name.slice(5))

    // --- an optional permission granted or removed: its namespace appears and goes in every context, as in Chrome
    const gatedBy = (permission: string): string[] => Object.keys(spec.gate).filter((path) => spec.gate[path].permission === permission || (path === 'declarativeNetRequest' && permission === 'declarativeNetRequestWithHostAccess'))
    const regate = (added: string[], removed: string[]): void => {
      // What a removed permission gave stays where it is, as in Chrome; its calls are refused from then on.
      for (const permission of removed) {
        if (!optional.includes(permission) || !asked.delete(permission)) continue
        for (const path of gatedBy(permission)) if (!gateOpen(path)) revoked.add(path)
      }
      for (const permission of added) {
        if (!optional.includes(permission) || asked.has(permission)) continue
        asked.add(permission)
        // Members of a namespace that was there already.
        for (const top of permission === 'management' ? ['management'] : permission === 'nativeMessaging' ? ['runtime'] : []) {
          const holder = read(chrome, top)
          for (const [key, shape] of Object.entries((spec.tree[top] ?? {}) as Record<string, unknown>)) {
            const name = `${top}.${key}`
            if (!holder || memberGate(name, shape) !== permission || read(holder, key) !== undefined) continue
            place(holder, key, name in local ? local[name] : shape === 'f' ? call(name) : makeEvent(name).event)
          }
        }
        for (const path of gatedBy(permission)) {
          revoked.delete(path)
          const [top, sub] = path.split('.')
          const whole = spec.tree[top] as Record<string, unknown> | undefined
          const node = sub ? whole?.[sub] : whole
          if (!node || typeof node !== 'object') continue
          let holder: any = sub ? read(chrome, top) : chrome
          if (holder === undefined || holder === null) {
            holder = {}
            place(chrome, top, holder)
          }
          const key = sub ?? top
          if (read(holder, key) !== undefined) continue
          const native = natives.get(path)
          natives.delete(path)
          const built = build(native && typeof native === 'object' && !FRESH.includes(path) ? native : {}, node as Record<string, unknown>, path)
          if (!sub && !Object.keys(built).length) continue
          place(holder, key, built)
          if (read(holder, key) === built) continue
          // Electron's own holder (chrome.system) that takes nothing new: one that does, with what it had.
          const copy: any = {}
          for (const k in holder) {
            const v = read(holder, k)
            if (v !== undefined) copy[k] = typeof v === 'function' ? v.bind(holder) : v
          }
          copy[key] = built
          place(chrome, top, copy)
        }
      }
      pin()
    }

    if (Array.isArray(env.granted)) listenToScopedScripts(link, id)

    // Manifest V2 names for the same things.
    if (mv < 3) {
      const action = (spec.tree.action ?? {}) as Record<string, unknown>
      const legacy = (name: string): any => {
        const ns: any = {}
        for (const [key, shape] of Object.entries(action)) {
          if (shape === 'f') ns[key] = (local[`action.${key}`] as Fn | undefined) ?? call(`action.${key}`)
          else if (shape === 'e') ns[key] = chrome.action?.[key] ?? makeEvent(`action.${key}`).event
        }
        try {
          Object.defineProperty(chrome, name, { value: ns, enumerable: true, configurable: true })
        } catch (err) {
          console.error(err)
        }
        return ns
      }
      if (manifest.browser_action && !chrome.browserAction?.setTitle) legacy('browserAction')
      if (manifest.page_action && !chrome.pageAction?.setTitle) {
        const page = legacy('pageAction')
        page.show = call('action.enable')
        page.hide = call('action.disable')
      }
      // Before sendMessage there was sendRequest; the stylesheet calls moved to chrome.scripting in Manifest V3, which Electron gives only there.
      const give = (owner: any, key: string, value: unknown): void => {
        try {
          if (owner && value !== undefined && owner[key] === undefined) owner[key] = value
        } catch {
          // Not writable here.
        }
      }
      give(chrome.tabs, 'insertCSS', call('tabs.insertCSS'))
      give(chrome.tabs, 'removeCSS', call('tabs.removeCSS'))
      give(chrome.tabs, 'sendRequest', (tabId: number, request: unknown, callback?: Fn) => (typeof callback === 'function' ? chrome.tabs.sendMessage(tabId, request, callback) : chrome.tabs.sendMessage(tabId, request)))
      give(chrome.extension, 'sendRequest', (...args: unknown[]) => runtime.sendMessage(...args))
      give(chrome.extension, 'onRequest', chrome.runtime.onMessage)
      give(chrome.extension, 'onRequestExternal', runtime.onMessageExternal)
      // A script put into a page finds chrome.extension as a declared content script does.
      const nativeExecute: Fn | undefined = typeof chrome.tabs?.executeScript === 'function' ? chrome.tabs.executeScript.bind(chrome.tabs) : undefined
      if (nativeExecute) {
        chrome.tabs.executeScript = (...args: any[]) => {
          const callback = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : null
          const details = args[args.length - 1]
          if (!details || typeof details !== 'object' || args.length > 2) throw new TypeError('Error in invocation of tabs.executeScript(optional integer tabId, extensionTypes.InjectDetails details, optional function callback): No matching signature.')
          const { allFrames, frameId, matchAboutBlank } = details
          const native = (tabId: number, what: unknown): Promise<unknown> =>
            new Promise((resolve, reject) =>
              nativeExecute(tabId, what, (results: unknown) => {
                const error = runtime.lastError
                if (error) reject(new Error(error.message))
                else resolve(results)
              })
            )
          // Electron ends the extension's process over a call without a tab id, and answers "Unknown error." for a tab or
          // a file that is not there. Chrome runs the first in the selected tab and says which the others are.
          const tab = typeof args[0] === 'number' ? ask('tabs.get', [args[0]]) : ask('tabs.getSelected', [])
          const file =
            typeof details.file === 'string'
              ? g.fetch(runtime.getURL(details.file), { method: 'HEAD' }).then(
                  (r: any) => r.ok,
                  () => false
                )
              : true
          const ran = Promise.all([tab, file, shimmed()]).then(async ([found, exists, ready]: [any, boolean, boolean]) => {
            if (typeof found?.id !== 'number') throw new Error('No active tab.')
            if (!exists) throw new Error(`Failed to load file: "${details.file}". `)
            const narrowed = await access({ tabId: found.id, allFrames: !!allFrames, ...(typeof frameId === 'number' ? { frameIds: [frameId] } : {}) })
            if (narrowed?.scoped) {
              const answer = await ask('scripting.inject', [{
                kind: 'executeScript', target: { tabId: found.id, frameIds: narrowed.frameIds },
                ...(details.file !== undefined ? { files: [details.file] } : { code: details.code })
              }]) as { result?: unknown }[]
              return answer.map(row => row.result)
            }
            const inFrame = async (where: Record<string, unknown>): Promise<unknown[]> => {
              if (ready) await native(found.id, { file: SHIM, runAt: 'document_start', ...where, ...(matchAboutBlank ? { matchAboutBlank } : {}) }).catch(() => undefined)
              return (await native(found.id, { ...details, ...where })) as unknown[]
            }
            // With some frames shut to it, the script goes into each of the others on its own: this call names one frame or all of them.
            if (narrowed) return (await Promise.all(narrowed.frameIds.map((one) => inFrame({ allFrames: false, frameId: one }).catch(() => [])))).flat()
            return inFrame({ ...(allFrames ? { allFrames } : {}), ...(typeof frameId === 'number' ? { frameId } : {}) })
          })
          settle(ran, callback)
        }
      }
      if (chrome.tabs && !chrome.tabs.getAllInWindow) chrome.tabs.getAllInWindow = call('tabs.getAllInWindow')
      if (chrome.tabs && !chrome.tabs.getSelected) chrome.tabs.getSelected = call('tabs.getSelected')
      if (chrome.extension && !chrome.extension.getURL) chrome.extension.getURL = (path: string) => runtime.getURL(path)
    }
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

/** OpenArc's hidden page in each extension that passes on the events Electron delivers to pages but never to service workers. */
function relayEvents(send: (name: string, ...args: unknown[]) => void): void {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const chrome = (globalThis as any).chrome
  try {
    chrome.storage?.onChanged?.addListener((changes: unknown, area: string) => send('storage.onChanged', changes, area))
  } catch {
    // No storage permission.
  }
  try {
    chrome.alarms?.onAlarm?.addListener((alarm: unknown) => send('alarms.onAlarm', alarm))
  } catch {
    // No alarms permission.
  }
  send('ready')
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

const isWorker = process.type === 'service-worker'
const isExtensionPage = !isWorker && typeof location !== 'undefined' && location.protocol === 'chrome-extension:'

if (!isWorker && typeof location !== 'undefined' && /^(https?|about|blob|data):$/.test(location.protocol)) acceptScopedScripts()

if (isWorker || isExtensionPage) {
  const expose = contextBridge as typeof contextBridge & { executeInMainWorld?: (opts: { func: (...args: never[]) => void; args?: unknown[] }) => unknown }
  const env: Env = { worker: isWorker, key: Math.random().toString(36).slice(2, 10), kind: isWorker ? 'worker' : 'other' }
  try {
    const reply = ipcRenderer.sendSync('openarc-extension-context', isWorker ? '' : location.host)
    if (reply && typeof reply === 'object') Object.assign(env, reply)
  } catch {
    // A missing context cannot establish which optional permissions were granted.
  }
  // Isolated worker preloads have no location. Main checks the scope and returns a grant list only for a known extension.
  if (isWorker && !Array.isArray(env.granted)) {
    boundNotificationQueries()
  } else {
    if (!isWorker) reportUserGestures()
    try {
      if (!isWorker && location.pathname === '/manifest.json' && location.hash === '#openarc-relay') {
        const send = (name: string, ...args: unknown[]): void => ipcRenderer.send('openarc-extension-relay', name, ...args)
        expose.executeInMainWorld?.({ func: relayEvents as never, args: [send] })
      } else if (process.contextIsolated && expose.executeInMainWorld) {
        // Handed over as arguments: a global would let the extension's own code reach the bridge (one exposed with exposeInMainWorld can't be deleted).
        expose.executeInMainWorld({ func: installChromeObject as never, args: [false] })
        expose.executeInMainWorld({ func: installExtensionApis as never, args: [bridge, chromeApi, env] })
      } else {
        installChromeObject(false)
        installExtensionApis(bridge, chromeApi as Spec, env)
      }
    } catch (err) {
      console.error('OpenArc extension APIs not installed', err)
    }
  }
}
