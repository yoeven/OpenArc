import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { ExtensionSiteAccess } from '@shared/actions'

// Any page can ask for an icon address. Only the ones built here carry the key, so a website cannot test which extensions are installed.
const iconKey = randomUUID()

export function extensionIcon(id: string, partition: string): string {
  return `crx://extension-icon/${id}/32/2?partition=${encodeURIComponent(partition)}&key=${iconKey}`
}

export function isExtensionIcon(url: string): boolean {
  return URL.parse(url)?.searchParams.get('key') === iconKey
}

// Electron grants native network and scripting access for the lifetime of the loaded manifest.
// Keep optional hosts and activeTab out of required hosts, even while a user grant is live.
const PUBLISHED = 'openarc-published-manifest.json'

interface Manifest {
  manifest_version?: number
  version?: string
  permissions?: unknown[]
  host_permissions?: unknown[]
  optional_permissions?: unknown[]
  optional_host_permissions?: unknown[]
  content_scripts?: { js?: unknown[]; world?: string; matches?: unknown[] }[]
  devtools_page?: unknown
  default_locale?: unknown
  key?: unknown
}

/** The manifest keys an installed extension is loaded with differently from how it was published. */
const REWRITTEN = ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions', 'content_scripts'] as const

const isHost = (p: string): boolean => p === '<all_urls>' || p.includes('://')
const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [])

/** A site as Chrome keeps it for a permission: the whole host, whatever path the manifest wrote (`https://example.com/` is every page of it). */
export function hostPattern(pattern: string): string {
  return pattern === '<all_urls>' ? pattern : pattern.replace(/^([a-z*-]+:\/\/[^/]*)\/.*$/i, '$1/*')
}

function hosts(manifest: Manifest, optional: boolean): string[] {
  if (manifest.manifest_version === 3) return strings(optional ? manifest.optional_host_permissions : manifest.host_permissions)
  return strings(optional ? manifest.optional_permissions : manifest.permissions).filter(isHost)
}

/** A named host and scheme, across ports. Never infer a wildcard, parent domain or second scheme. */
export function extensionSite(input: string): string {
  const text = typeof input === 'string' ? input.trim() : ''
  const address = text.includes('://') ? text : 'https://' + text
  const url = URL.parse(address)
  if (!url || !/^https?:\/\/(?:\[[a-f0-9:.]+\]|[^:/\\?#@*%\s]+)\/?$/i.test(address) || url.port || url.hostname.endsWith('.')) {
    throw new Error('Enter a site like https://example.com without a port, path or wildcard.')
  }
  return url.origin
}

/** Intersect each published match separately. A content script can have a path and a port restriction. */
export function allowedSites(patterns: string[], access?: ExtensionSiteAccess): string[] {
  if (!access || access.mode === 'all') return patterns
  if (access.mode !== 'specific') return []
  const matches = new Set<string>()
  const sites = access.sites.map(site => new URL(site))
  for (const pattern of patterns) {
    const parts = /^(\*|https?):\/\/(\*|(?:\*\.)?(?:\[[^\]/]+\]|[^/*:]+))(?::(\d+|\*))?(\/.*)$/i.exec(pattern === '<all_urls>' ? '*://*/*' : pattern)
    if (!parts) continue
    const [, scheme, name, port, path] = parts
    const host = name.toLowerCase()
    for (const site of sites) {
      if (scheme !== '*' && scheme.toLowerCase() + ':' !== site.protocol) continue
      if (host !== '*' && (host.startsWith('*.') ? site.hostname !== host.slice(2) && !site.hostname.endsWith(host.slice(1)) : site.hostname !== host)) continue
      matches.add(site.origin + (port ? ':' + port : '') + path)
    }
  }
  return [...matches]
}

export function checkedSiteAccess(input: ExtensionSiteAccess): ExtensionSiteAccess {
  if (!input || !Array.isArray(input.sites) || !['all', 'click', 'specific'].includes(input.mode) ||
      (input.mode === 'specific') !== !!input.sites.length) throw new Error('Choose a site access option and add a site if needed.')
  return { mode: input.mode, sites: [...new Set(input.sites.map(extensionSite))].sort() }
}

const accessFile = (root: string, id: string): string => join(dirname(root), 'extension-site-access', id + '.json')

export function readSiteAccess(root: string, id: string): ExtensionSiteAccess {
  try {
    const raw = JSON.parse(readFileSync(accessFile(root, id), 'utf8'))
    const choice = checkedSiteAccess(raw)
    // Unrestricted access is represented by the absence of a file.
    if (choice.mode !== 'all') return choice
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { mode: 'all', sites: [] }
  }
  // Damaged preferences must not silently restore the full manifest.
  return { mode: 'click', sites: [] }
}

export function writeSiteAccess(root: string, id: string, access: ExtensionSiteAccess): void {
  const file = accessFile(root, id)
  if (access.mode === 'all') return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.' + randomBytes(8).toString('hex')
  try {
    writeFileSync(temp, JSON.stringify(access), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function restrictSites(manifest: Manifest, access: ExtensionSiteAccess): boolean {
  if (access.mode === 'all') return false
  const allowed = allowedSites(hosts(manifest, false).map(hostPattern), access)
  if (manifest.manifest_version === 3) manifest.host_permissions = allowed
  else manifest.permissions = [...strings(manifest.permissions).filter(p => !isHost(p)), ...allowed]
  if (Array.isArray(manifest.content_scripts)) {
    manifest.content_scripts = manifest.content_scripts.flatMap(script => {
      const matches = allowedSites(strings(script.matches), access)
      return matches.length ? [{ ...script, matches }] : []
    })
  }
  return true
}

/**
 * The optional permissions whose API is Chromium's own in Electron (src/preload/extension-compat.ts, NATIVE). Chromium
 * makes `chrome.alarms` only for a permission the manifest requires, and nothing can grant one later, so these are
 * loaded as required. The preload keeps each namespace away from the extension until the user grants its permission.
 */
const ELECTRON_OWN = ['alarms', 'idle', 'power', 'storage', 'system.cpu', 'system.memory']
const ELECTRON_OWN_V3 = ['offscreen']

function requireElectronOwn(manifest: Manifest): boolean {
  const own = manifest.manifest_version === 3 ? [...ELECTRON_OWN, ...ELECTRON_OWN_V3] : ELECTRON_OWN
  const required = strings(manifest.permissions)
  const move = [...new Set(strings(manifest.optional_permissions).filter((p) => own.includes(p) && !required.includes(p)))]
  if (!move.length) return false
  manifest.permissions = [...(manifest.permissions ?? []), ...move]
  manifest.optional_permissions = (manifest.optional_permissions ?? []).filter((p) => !move.includes(p as string))
  return true
}

// ---------------------------------------------------------------------------
// chrome.extension in content scripts
// ---------------------------------------------------------------------------

/**
 * Chrome gives a content script `chrome.extension` (`inIncognitoContext`, and before Manifest V3 `getURL`, `sendMessage`,
 * `connect`, `onMessage`, `sendRequest`…). Electron gives a Manifest V3 one no `chrome.extension` at all, so a script
 * that reads `chrome.extension.inIncognitoContext` stops on its first line. Which APIs a content script gets is compiled
 * into Electron, and nothing of OpenArc's runs in an extension's isolated world. So this file is put in the extension
 * and listed first in each of its content scripts; src/preload/extension-compat.ts does the same for scripts injected
 * with `scripting.executeScript` and `scripting.registerContentScripts`.
 */
export const CONTENT_SHIM = 'openarc-content.js'
const CONTENT_SHIM_TEMPLATE = `// Added by OpenArc: chrome.extension as Chrome gives it to a content script. See src/main/extensionAccess.ts.
;(() => {
  const KEY = '__OPENARC_KEY__'
  const chrome = globalThis.chrome
  const runtime = chrome && chrome.runtime
  if (!runtime || !runtime.id) return
  // The manifest as the extension published it (OpenArc loads some keys differently), and Chrome's @@ui_locale (en_US, where Electron says en).
  const published = __OPENARC_PUBLISHED__
  try {
    const MARK = Symbol.for('openarc.content')
    const ui = chrome.i18n && chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage().replace(/-/g, '_') : ''
    if (!runtime.getManifest[MARK]) {
      const native = runtime.getManifest.bind(runtime)
      const ordered = (v) => (Array.isArray(v) ? v.map(ordered) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])])) : v)
      let text
      const getManifest = () => {
        if (!text) {
          const manifest = native()
          for (const key of ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions', 'content_scripts']) delete manifest[key]
          Object.assign(manifest, published)
          if (ui && typeof manifest.current_locale === 'string') manifest.current_locale = ui
          text = JSON.stringify(ordered(manifest))
        }
        return JSON.parse(text)
      }
      getManifest[MARK] = true
      Object.defineProperty(runtime, 'getManifest', { value: getManifest, enumerable: true, configurable: true, writable: true })
    }
    if (ui && chrome.i18n && !chrome.i18n.getMessage[MARK]) {
      const native = chrome.i18n.getMessage.bind(chrome.i18n)
      const getMessage = (name, ...rest) => (typeof name === 'string' && name.toLowerCase() === '@@ui_locale' ? ui : native(name, ...rest))
      getMessage[MARK] = true
      Object.defineProperty(chrome.i18n, 'getMessage', { value: getMessage, enumerable: true, configurable: true, writable: true })
    }
  } catch (e) {}
  const had = chrome.extension && typeof chrome.extension === 'object' ? chrome.extension : null
  const extension = had && Object.isExtensible(had) ? had : Object.assign({}, had)
  const put = (key, value, getter) => {
    if (key in extension) return
    try {
      Object.defineProperty(extension, key, getter ? { get: value, enumerable: true, configurable: true } : { value, enumerable: true, configurable: true, writable: true })
    } catch (e) {}
  }
  put('inIncognitoContext', false)
  put('ViewType', { POPUP: 'popup', TAB: 'tab' })
  let version = 3
  try { version = runtime.getManifest().manifest_version || 2 } catch (e) {}
  if (version < 3) {
    put('getURL', (path) => runtime.getURL(path))
    put('sendMessage', (...args) => runtime.sendMessage(...args))
    put('sendRequest', (...args) => runtime.sendMessage(...args))
    put('connect', (...args) => runtime.connect(...args))
    put('onMessage', runtime.onMessage)
    put('onRequest', runtime.onMessage)
    put('onConnect', runtime.onConnect)
    put('lastError', () => runtime.lastError, true)
  }
  if (chrome.extension !== extension) {
    try {
      Object.defineProperty(chrome, 'extension', { value: extension, enumerable: true, configurable: true, writable: true })
    } catch (e) {}
  }
  // Chrome's two old page-timing functions, which it still gives every script.
  const timing = () => (performance.getEntriesByType('navigation')[0] || {})
  const seconds = (ms) => (performance.timeOrigin + (ms || 0)) / 1000
  const define = (key, value) => {
    if (key in chrome) return
    try {
      Object.defineProperty(chrome, key, { value, enumerable: true, configurable: true, writable: true })
    } catch (e) {}
  }
  define('loadTimes', () => {
    const nav = timing()
    const paint = performance.getEntriesByType('paint').find((entry) => entry.name === 'first-paint')
    return {
      requestTime: seconds(nav.startTime),
      startLoadTime: seconds(nav.startTime),
      commitLoadTime: seconds(nav.responseStart),
      finishDocumentLoadTime: seconds(nav.domContentLoadedEventEnd),
      finishLoadTime: seconds(nav.loadEventEnd),
      firstPaintTime: paint ? seconds(paint.startTime) : 0,
      firstPaintAfterLoadTime: 0,
      navigationType: nav.type === 'reload' ? 'Reload' : nav.type === 'back_forward' ? 'BackForward' : 'Other',
      wasFetchedViaSpdy: /^h[23]/.test(nav.nextHopProtocol || ''),
      wasNpnNegotiated: /^h[23]/.test(nav.nextHopProtocol || ''),
      npnNegotiatedProtocol: nav.nextHopProtocol || 'unknown',
      wasAlternateProtocolAvailable: false,
      connectionInfo: nav.nextHopProtocol || 'unknown'
    }
  })
  define('csi', () => ({ startE: Math.round(performance.timeOrigin), onloadT: Math.round(performance.timeOrigin + (timing().domContentLoadedEventEnd || 0)), pageT: performance.now(), tran: 15 }))

  // chrome.storage.sync and chrome.storage.managed. Electron has neither ("sync" is not available in this instance of
  // Chrome); OpenArc keeps them in the browser, where the extension's own pages reach them. From here the way there is
  // the page's preload, over events on the window named by a key that only this file and the browser know: the page
  // can neither send a request nor hear an answer.
  const wire = (storage) => {
  const MARK = Symbol.for('openarc.content.storage')
  if (!storage || !storage.local || storage[MARK] || typeof window !== 'object') return
  try { Object.defineProperty(storage, MARK, { value: true }) } catch (e) { return }
  const unavailable = (area) => new Error('"' + area + '" is not available in this instance of Chrome')
  const waiting = new Map()
  let count = 0
  let linked = null
  let link = null
  const whole = new Set()
  const perArea = { sync: new Set(), managed: new Set() }
  const post = (message) => window.dispatchEvent(new CustomEvent('oa' + KEY, { detail: JSON.stringify(message) }))
  window.addEventListener('oa' + KEY + 'r', (event) => {
    let m
    try { m = JSON.parse(event.detail) } catch (e) { return }
    if (!m) return
    if (m.ready) return void (link && link())
    if (m.changes) {
      // The area's own listeners hear it before storage.onChanged's, as in Chrome.
      const own = perArea[m.area]
      const changes = own?.size && whole.size ? structuredClone(m.changes) : m.changes
      for (const f of [...(own || [])]) { try { f(changes) } catch (e) { console.error(e) } }
      for (const f of [...whole]) { try { f(m.changes, m.area) } catch (e) { console.error(e) } }
      return
    }
    const entry = waiting.get(m.id)
    if (!entry) return
    waiting.delete(m.id)
    if (m.ok) entry.resolve(m.value)
    else entry.reject(new Error(m.error))
  })
  const connect = () => linked || (linked = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { linked = null; reject(new Error('no answer')) }, 4000)
    link = () => { clearTimeout(timer); resolve() }
    window.dispatchEvent(new CustomEvent('openarc-content-hello', { detail: runtime.id }))
  }))
  const ask = (area, method, args) => connect().then(() => new Promise((resolve, reject) => {
    const id = ++count
    waiting.set(id, { resolve, reject })
    post({ id, area, method, args })
  }), () => { throw unavailable(area) })
  // An extension from when "sync" was the same store as "local" here has its settings copied over before its first call.
  let seeded = null
  const seed = () => seeded || (seeded = ask('sync', 'seeded', []).then((done) => (done ? undefined : new Promise((resolve) => storage.local.get(null, resolve)).then((items) => ask('sync', 'seed', [items])))).catch(() => undefined))
  const settle = (promise, callback) => {
    if (typeof callback !== 'function') return version < 3 ? void promise.catch(() => {}) : promise
    promise.then((value) => callback(value), (err) => {
      try { Object.defineProperty(runtime, 'lastError', { value: { message: err.message }, configurable: true, enumerable: true }) } catch (e) {}
      try { callback() } catch (e) { console.error(e) } finally { try { delete runtime.lastError } catch (e) {} }
    })
  }
  let watching = false
  const watch = () => {
    if (watching) return
    watching = true
    connect().then(() => post({ watch: true }), () => { watching = false })
  }
  const eventOver = (listeners, native) => ({
    addListener: (f) => { if (typeof f !== 'function') return; listeners.add(f); watch(); if (native) native.addListener(f) },
    removeListener: (f) => { listeners.delete(f); if (native) native.removeListener(f) },
    hasListener: (f) => listeners.has(f),
    hasListeners: () => listeners.size > 0
  })
  const LIMITS = { sync: { QUOTA_BYTES: 102400, QUOTA_BYTES_PER_ITEM: 8192, MAX_ITEMS: 512, MAX_WRITE_OPERATIONS_PER_HOUR: 1800, MAX_WRITE_OPERATIONS_PER_MINUTE: 120, MAX_SUSTAINED_WRITE_OPERATIONS_PER_MINUTE: 1000000 }, managed: {} }
  for (const name of ['sync', 'managed']) {
    const call = (method, most) => (...args) => {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
      while (args.length && args[args.length - 1] === undefined) args.pop()
      if (args.length > most) throw new TypeError('Error in invocation of storage.' + method + ': No matching signature.')
      return settle((name === 'sync' ? seed() : Promise.resolve()).then(() => ask(name, method, args)), callback)
    }
    const area = Object.assign({}, LIMITS[name], { get: call('get', 1), getKeys: call('getKeys', 0), getBytesInUse: call('getBytesInUse', 1), set: call('set', 1), remove: call('remove', 1), clear: call('clear', 0), setAccessLevel: call('setAccessLevel', 1), onChanged: eventOver(perArea[name]) })
    try {
      Object.defineProperty(storage, name, { value: area, enumerable: true, configurable: true, writable: true })
    } catch (e) {
      try { Object.assign(storage[name], area) } catch (e2) {}
    }
  }
  const nativeChanged = storage.onChanged
  if (nativeChanged && typeof nativeChanged.addListener === 'function') {
    const changed = eventOver(whole, nativeChanged)
    changed.hasListener = (f) => nativeChanged.hasListener(f)
    changed.hasListeners = () => nativeChanged.hasListeners()
    try { Object.defineProperty(storage, 'onChanged', { value: changed, enumerable: true, configurable: true, writable: true }) } catch (e) {}
  }
  }
  const asksForStorage = (list) => Array.isArray(list) && list.includes('storage')
  if (!asksForStorage(published.optional_permissions) || asksForStorage(published.permissions)) return wire(chrome.storage)

  // The same world can run this file again. Only the marker is public. A later script must not be able to change
  // the permission or replace an earlier script's guarded references with native ones.
  const GATE = Symbol.for('openarc.content.gate')
  if (runtime[GATE]) return
  const aliases = [chrome]
  const browser = globalThis.browser
  if (browser && typeof browser === 'object' && browser !== chrome) aliases.push(browser)
  const kept = chrome.storage || browser?.storage
  const pin = (api, name, value) => {
    try { Object.defineProperty(api, name, { value, writable: true, enumerable: true, configurable: false }) } catch (e) {}
  }
  // Chromium refreshes bindings in name order on sibling loads, stopping at a pinned property. Pin runtime
  // before storage so storage can be absent from Object.keys until its first grant.
  for (const api of aliases) {
    pin(api, 'runtime', runtime)
    if (!Reflect.deleteProperty(api, 'storage')) pin(api, 'storage', undefined)
  }
  if (!kept || typeof window !== 'object') return
  if (!Reflect.defineProperty(runtime, GATE, { value: true })) return
  wire(kept)
  let granted = false
  let shown = false
  const watch = (event) => {
    const listeners = new Map()
    return {
      addListener(f) {
        if (!granted || typeof f !== 'function' || listeners.has(f)) return
        const notify = (...args) => { if (granted) f(...args) }
        event.addListener(notify)
        listeners.set(f, notify)
      },
      removeListener(f) {
        if (!listeners.has(f)) return
        event.removeListener(listeners.get(f))
        listeners.delete(f)
      },
      hasListener: f => listeners.has(f),
      hasListeners: () => listeners.size > 0
    }
  }
  // Native areas can have read-only methods. Expose only wrappers, including for listeners registered before removal.
  const storage = {}
  if (kept.AccessLevel) storage.AccessLevel = kept.AccessLevel
  if (kept.onChanged) storage.onChanged = watch(kept.onChanged)
  for (const area of ['local', 'session', 'sync', 'managed']) {
    const target = kept[area]
    if (!target) continue
    const guarded = {}
    storage[area] = guarded
    for (const key of Object.keys(target)) if (typeof target[key] === 'number') guarded[key] = target[key]
    if (target.onChanged) guarded.onChanged = watch(target.onChanged)
    for (const method of ['get', 'getKeys', 'getBytesInUse', 'set', 'remove', 'clear', 'setAccessLevel']) {
      if (typeof target[method] !== 'function') continue
      const call = target[method].bind(target)
      guarded[method] = (...args) => {
        if (granted) return call(...args)
        const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
        const refusal = Promise.reject(new Error("'storage." + method + "' is not available in this context."))
        if (!callback) return refusal
        refusal.catch((err) => {
          try { Object.defineProperty(runtime, 'lastError', { value: { message: err.message }, configurable: true, enumerable: true }) } catch (e) {}
          try { callback() } catch (e) { console.error(e) } finally { try { delete runtime.lastError } catch (e) {} }
        })
      }
    }
  }
  window.addEventListener('oa' + KEY + 'p', (event) => {
    granted = event.detail === '1'
    // Chrome leaves a previously granted namespace in place when permission is removed.
    if (!granted || shown) return
    for (const api of aliases) pin(api, 'storage', storage)
    shown = true
  })
  window.dispatchEvent(new CustomEvent('openarc-content-permissions', { detail: runtime.id }))
})()
`

/** Lists the shim first in every content script that runs in the extension's own world. True when the manifest changed. */
function shimContentScripts(manifest: Manifest, dir: string, published: Manifest): boolean {
  let changed = false
  for (const entry of Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []) {
    if (!entry || typeof entry !== 'object' || entry.world === 'MAIN' || !Array.isArray(entry.js) || !entry.js.length || entry.js.includes(CONTENT_SHIM)) continue
    entry.js = [CONTENT_SHIM, ...entry.js]
    changed = true
  }
  const file = join(dir, CONTENT_SHIM)
  const kept: Record<string, unknown> = {}
  for (const key of REWRITTEN) if (published[key] !== undefined) kept[key] = published[key]
  const source = CONTENT_SHIM_TEMPLATE.replace('__OPENARC_KEY__', contentKey(dir) ?? randomBytes(24).toString('hex')).replace('__OPENARC_PUBLISHED__', () => JSON.stringify(kept).replace(/</g, '\\u003c'))
  if (!existsSync(file) || readFileSync(file, 'utf8') !== source) writeFileSync(file, source)
  return changed
}

/**
 * The key written into an extension's copy of the shim, which names the events its content scripts and the page's
 * preload talk over (chrome.storage.sync). It never leaves the browser except inside that file, which no page may read
 * (src/main/extapi/net.ts refuses it to everyone but the extension).
 */
export function contentKey(dir: string): string | null {
  try {
    return /const KEY = '([0-9a-f]{48})'/.exec(readFileSync(join(dir, CONTENT_SHIM), 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// __MSG_name__ in CSS files
// ---------------------------------------------------------------------------

/**
 * Chrome replaces `__MSG_name__` in an extension's CSS files with the message for the browser's language, and
 * `__MSG_@@extension_id__`, `__MSG_@@bidi_dir__`… with what they stand for (a content script's stylesheet that points
 * at `chrome-extension://__MSG_@@extension_id__/icon.png` is common). Electron serves and injects the files as they
 * are. They are rewritten here instead, once per language; the text as published is kept in the file below.
 */
const LOCALIZED = 'openarc-localized-css.json'
interface Localized {
  locale: string
  id: string
  /** The published text of every CSS file that had a message in it, by its path in the extension. */
  originals: Record<string, string>
}
const MESSAGE = /__MSG_([A-Za-z0-9_@]+)__/g
const RTL = ['ar', 'fa', 'he', 'iw', 'ur']

/** The id Chromium gives the extension: from its key, or from where it is on disk. */
export function extensionIdFor(dir: string, manifest: Manifest): string {
  let from: Buffer | string
  try {
    from = typeof manifest.key === 'string' && manifest.key ? Buffer.from(manifest.key, 'base64') : realpathSync(dir)
  } catch {
    from = dir
  }
  return [...createHash('sha256').update(from).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
}

function messagesFor(dir: string, manifest: Manifest, locale: string): Map<string, string> {
  const out = new Map<string, string>()
  const language = locale.replace('-', '_')
  // The least specific first: each later file overrides it.
  const chain = [typeof manifest.default_locale === 'string' ? manifest.default_locale : '', language.split('_')[0], language].filter(Boolean)
  for (const name of new Set(chain)) {
    try {
      const messages = JSON.parse(readFileSync(join(dir, '_locales', name, 'messages.json'), 'utf8').replace(/^\uFEFF/, '')) as Record<string, { message?: unknown; placeholders?: Record<string, { content?: unknown }> }>
      for (const [key, entry] of Object.entries(messages)) {
        if (!entry || typeof entry.message !== 'string') continue
        const placeholders = new Map(Object.entries(entry.placeholders ?? {}).map(([k, v]) => [k.toLowerCase(), typeof v?.content === 'string' ? v.content : '']))
        const text = entry.message
          .replace(/\$([A-Za-z0-9_@]+)\$/g, (all, k: string) => placeholders.get(k.toLowerCase()) ?? all)
          .replace(/\$(\$|[1-9])/g, (_all, k: string) => (k === '$' ? '$' : ''))
        out.set(key.toLowerCase(), text)
      }
    } catch {
      // No such locale in this extension.
    }
  }
  return out
}

function localizeCss(dir: string, manifest: Manifest, locale: string, id = extensionIdFor(dir, manifest)): void {
  const sidecar = join(dir, LOCALIZED)
  let state: Localized | null = null
  try {
    state = JSON.parse(readFileSync(sidecar, 'utf8')) as Localized
  } catch {
    // Not looked at yet.
  }
  if (state && state.locale === locale && state.id === id) return
  let originals = state?.originals
  if (!originals) {
    originals = {}
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.toLowerCase().endsWith('.css'))
    for (const name of files.slice(0, 5000)) {
      try {
        const path = join(dir, name)
        if (statSync(path).size > 8_000_000) continue
        const text = readFileSync(path, 'utf8')
        if (text.includes('__MSG_')) originals[name] = text
      } catch {
        // Unreadable: left alone.
      }
    }
  }
  if (Object.keys(originals).length) {
    const messages = messagesFor(dir, manifest, locale)
    const rtl = RTL.includes(locale.split(/[-_]/)[0].toLowerCase())
    const predefined: Record<string, string> = {
      '@@extension_id': id,
      '@@ui_locale': locale.replace('-', '_'),
      '@@bidi_dir': rtl ? 'rtl' : 'ltr',
      '@@bidi_reversed_dir': rtl ? 'ltr' : 'rtl',
      '@@bidi_start_edge': rtl ? 'right' : 'left',
      '@@bidi_end_edge': rtl ? 'left' : 'right'
    }
    for (const [name, text] of Object.entries(originals)) {
      const path = join(dir, name)
      const next = text.replace(MESSAGE, (all, key: string) => predefined[key.toLowerCase()] ?? messages.get(key.toLowerCase()) ?? all)
      try {
        if (readFileSync(path, 'utf8') !== next) writeFileSync(path, next)
      } catch {
        // Gone since it was read.
      }
    }
  }
  writeFileSync(sidecar, JSON.stringify({ locale, id, originals } satisfies Localized))
}

/**
 * Chrome looks for a message in the folder of its own language first (`_locales/en_US` for English in the United
 * States), then the language's (`en`), then the default's. Electron starts at the language (measured: its
 * `@@ui_locale` is `en`), so an extension with `en_US` and no `en` spoke its default language. The region's messages
 * are written over the language's here, which gives Chrome's answer from wherever Electron starts. The language's
 * file as published is kept in the file below and put back first, so a change of the browser's language undoes it.
 */
const FALLBACK = 'openarc-locale-fallback.json'
function fallBackToRegion(dir: string, locale: string): void {
  const sidecar = join(dir, FALLBACK)
  try {
    if (existsSync(sidecar)) {
      const was = JSON.parse(readFileSync(sidecar, 'utf8')) as { locale: string; file: string; original: string | null }
      if (was.locale === locale) return
      const file = join(dir, was.file)
      if (was.original === null) rmSync(dirname(file), { recursive: true, force: true })
      else writeFileSync(file, was.original)
      rmSync(sidecar, { force: true })
    }
    const [language, region] = locale.replace('-', '_').split('_')
    if (!region) return
    const specific = join(dir, '_locales', `${language}_${region}`, 'messages.json')
    if (!existsSync(specific)) return
    const file = join('_locales', language, 'messages.json')
    const general = join(dir, file)
    const original = existsSync(general) ? readFileSync(general, 'utf8') : null
    const merged: Record<string, unknown> = original === null ? {} : (JSON.parse(original.replace(/^\uFEFF/, '')) as Record<string, unknown>)
    // Message names match whatever their case.
    const names = new Map(Object.keys(merged).map((name) => [name.toLowerCase(), name]))
    for (const [name, entry] of Object.entries(JSON.parse(readFileSync(specific, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>)) {
      const same = names.get(name.toLowerCase())
      if (same !== undefined) delete merged[same]
      merged[name] = entry
    }
    writeFileSync(sidecar, JSON.stringify({ locale, file, original }))
    mkdirSync(dirname(general), { recursive: true })
    writeFileSync(general, JSON.stringify(merged, null, 2))
  } catch (err) {
    console.warn(`Extension messages not merged for ${dir}: ${(err as Error).message}`)
  }
}

/** True when `dir` is under `root`, whichever way either was spelled (/tmp is /private/tmp, a home folder can be a link). */
function within(dir: string, root: string): boolean {
  if (dir.startsWith(root + sep)) return true
  try {
    return realpathSync(dir).startsWith(realpathSync(root) + sep)
  } catch {
    return false
  }
}

/**
 * Call before loading the extension in `dir`. Only extensions installed under `root` are touched, never a developer's
 * own folder. A failed migration must stop the load, since the previous manifest could grant every host.
 */
export function prepareExtension(dir: string, root: string, locale: string): void {
  declared.clear()
  if (!within(dir, root)) return
  const file = join(dir, 'manifest.json')
  const kept = join(dir, PUBLISHED)
  const current = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const stored = existsSync(kept)
  const published = stored ? readFileSync(kept, 'utf8').replace(/^\uFEFF/, '') : current
  const original = JSON.parse(published) as Manifest
  const manifest = structuredClone(original)
  if (stored) {
    const installed = JSON.parse(current) as Manifest
    if (original.key !== installed.key || original.version !== installed.version || original.manifest_version !== installed.manifest_version) {
      throw new Error('The published extension manifest does not match the installed version.')
    }
  } else if (existsSync(join(dir, CONTENT_SHIM))) {
    // Older builds also embedded the published keys in the shim. A missing sidecar must never turn
    // the old generated permissions into required ones. An unchanged manifest needed no sidecar.
    const embedded = /^  const published = (.+)$/m.exec(readFileSync(join(dir, CONTENT_SHIM), 'utf8'))
    const known = embedded && JSON.parse(embedded[1])
    if (!known || REWRITTEN.some(key => JSON.stringify(known[key]) !== JSON.stringify(original[key]))) {
      throw new Error('The published extension permissions are missing. Reinstall this extension.')
    }
  }
  const restricted = restrictSites(manifest, readSiteAccess(root, extensionIdFor(dir, original)))
  const own = requireElectronOwn(manifest)
  const shimmed = shimContentScripts(manifest, dir, original)
  if (stored || own || shimmed || restricted) {
    if (!stored) writeFileSync(kept, published, { flag: 'wx' })
    // Restore even when this build has no other reason to change the manifest.
    const next = own || shimmed || restricted ? JSON.stringify(manifest, null, 2) : published
    if (current !== next) {
      const temp = join(dir, '.openarc-manifest-' + randomBytes(8).toString('hex'))
      try {
        writeFileSync(temp, next, { flag: 'wx' })
        renameSync(temp, file)
      } finally {
        rmSync(temp, { force: true })
      }
    }
  }
  fallBackToRegion(dir, locale)
  try {
    localizeCss(dir, manifest, locale)
  } catch (err) {
    console.warn(`Extension stylesheets not localized for ${dir}: ${(err as Error).message}`)
  }
}

/** Call once the extension is loaded: its stylesheets were written for the id worked out beforehand, which Chromium has now decided. */
export function confirmPrepared(ext: Electron.Extension, root: string, locale: string): void {
  if (!within(ext.path, root)) return
  try {
    localizeCss(ext.path, ext.manifest as Manifest, locale, ext.id)
  } catch (err) {
    console.warn(`Extension stylesheets not localized for ${ext.name}: ${(err as Error).message}`)
  }
}

interface DeclaredPermissions {
  permissions: string[]
  origins: string[]
  optionalPermissions: string[]
  optionalOrigins: string[]
  /** Where its content scripts run: Chrome counts these among its sites in `permissions.getAll` and `contains`. */
  scriptable: string[]
  /** Asks for `activeTab`: Chrome lets it into a tab once its button is used there. */
  activeTab: boolean
  /** Has a `devtools_page`, for which Chrome reports a `devtools` permission. */
  devtools: boolean
  /** The manifest keys OpenArc loads differently, as published; null when it loaded the manifest as it is. */
  published: Record<string, unknown> | null
}

/** By the extension's folder; emptied whenever an extension is about to load. */
const declared = new Map<string, DeclaredPermissions>()

/** What the extension's own manifest asks for, whatever it was loaded with. */
export function declaredPermissions(ext: Electron.Extension): DeclaredPermissions {
  const known = declared.get(ext.path)
  if (known) return known
  let manifest = ext.manifest as Manifest
  let published: Record<string, unknown> | null = null
  try {
    const kept = join(ext.path, PUBLISHED)
    if (existsSync(kept)) {
      manifest = JSON.parse(readFileSync(kept, 'utf8')) as Manifest
      published = {}
      for (const key of REWRITTEN) if (manifest[key] !== undefined) published[key] = manifest[key]
    }
  } catch {
    // The loaded manifest stands in.
  }
  const permissions = strings(manifest.permissions).filter((p) => !isHost(p))
  const value: DeclaredPermissions = {
    permissions,
    origins: [...new Set(hosts(manifest, false).map(hostPattern))],
    optionalPermissions: strings(manifest.optional_permissions).filter((p) => !isHost(p)),
    optionalOrigins: [...new Set(hosts(manifest, true).map(hostPattern))],
    scriptable: [...new Set((Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []).flatMap((entry) => strings(entry?.matches)))],
    activeTab: permissions.includes('activeTab'),
    devtools: typeof manifest.devtools_page === 'string',
    published
  }
  declared.set(ext.path, value)
  return value
}
