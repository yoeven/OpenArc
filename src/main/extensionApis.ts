import { app, BrowserWindow, dialog, webContents, type BaseWindow, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronChromeExtensions } from 'electron-chrome-extensions'
import type { ActionResult } from '@shared/actions'
import { allowedSites, declaredPermissions, extensionIcon, hostPattern } from './extensionAccess'
import type { ExtensionManager } from './extensions'
import { store } from './store'
import { tabs } from './tabs'
import { windows } from './windows'
import { createExtApi, duringUserGesture, matchesAny, type ApiEvent, type ExtApi } from './extapi/core'
import { setupEvents } from './extapi/events'
import { setupData } from './extapi/data'
import { setupNavigation } from './extapi/navigation'
import { setupNet } from './extapi/net'
import { setupOptionalHosts } from './extapi/optionalHosts'
import { setupRecords } from './extapi/records'
import { knownPermission, permissionWarnings, setupRuntime } from './extapi/runtime'
import { setupScripting } from './extapi/scripting'
import { setupSystem } from './extapi/system'
import { setupTabs } from './extapi/tabs'
import { setupUi, type UiApi } from './extapi/ui'
import { setupUserScripts } from './extapi/userScripts'
import { setupWebAuthnProxy } from './extapi/webAuthnProxy'

/**
 * Chrome extension APIs that neither Electron nor electron-chrome-extensions has, answered here, and a
 * `chrome.permissions` that follows Chrome (the library's said yes to everything and forgot it at quit).
 *
 * The extension side is `src/preload/extension-compat.ts`, which also gives every other missing namespace a shape, so
 * an extension that touches one at startup no longer dies there. Calls arrive over the library's own router.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (event: ApiEvent, ...args: any[]) => unknown
interface Internals {
  ctx: {
    router: { handle(name: string, callback: Handler): void; sendEvent(extensionId: string | undefined, name: string, ...args: unknown[]): void }
    store: {
      tabToWindow: WeakMap<WebContents, BaseWindow>
      windowToActiveTab: WeakMap<BaseWindow, WebContents>
      tabDetailsCache: Map<number, unknown>
      windowDetailsCache: Map<number, unknown>
      addWindow(win: BaseWindow): void
      getTabById(id: number): WebContents | undefined
      getWindowById(id: number): BaseWindow | undefined
      getCurrentWindow(): BaseWindow | undefined
      getActiveTabFromWindow(win: BaseWindow): WebContents | undefined
      getActiveTabOfCurrentWindow(): WebContents | undefined
    }
  }
  api: { tabs: { getTabDetails(wc: WebContents): Record<string, unknown> } }
}

// addTab ignores a registered WebContents. Removing it first would close the
// page and register duplicate listeners when the same live view is reattached.
export function bindExtensionTab(extensions: ElectronChromeExtensions, wc: WebContents, owner: BaseWindow): void {
  const { store } = (extensions as unknown as Internals).ctx
  const previous = store.tabToWindow.get(wc)
  if (previous === owner) return
  if (!previous) return extensions.addTab(wc, owner)
  if (store.windowToActiveTab.get(previous) === wc) store.windowToActiveTab.delete(previous)
  store.tabToWindow.set(wc, owner)
  store.tabDetailsCache.delete(wc.id)
  if (!previous.isDestroyed()) store.windowDetailsCache.delete(previous.id)
  store.windowDetailsCache.delete(owner.id)
  store.addWindow(owner)
}

interface PermissionSet {
  permissions?: string[]
  origins?: string[]
}

/**
 * The permissions Chrome 152 reports for an extension on macOS (`permissions.getAll`), in its order: asked of Chrome
 * with a manifest listing every permission it knows. The rest it knows are for Chrome OS, Chrome Apps or policy
 * installs, and it reports none of them. Chrome 152 loads no Manifest V2 extension, so the place of V2_PERMISSIONS is
 * taken from Chromium's own list of permission ids, not measured.
 */
const HELD_ORDER = (
  'accessibilityFeatures.modify accessibilityFeatures.read activeTab alarms background bookmarks browsingData clipboardRead clipboardWrite contentSettings contextMenus cookies debugger declarativeContent declarativeWebRequest ' +
  'desktopCapture devtools dns downloads downloads.open downloads.shelf fontSettings gcm geolocation history identity identity.email idle management nativeMessaging notifications pageCapture power printerProvider privacy processes proxy ' +
  'sessions storage system.display system.storage tabs tabCapture topSites tts ttsEngine unlimitedStorage webNavigation webRequest webRequestBlocking system.cpu system.memory system.network favicon declarativeNetRequest ' +
  'declarativeNetRequestFeedback search tabGroups scripting webAuthenticationProxy declarativeNetRequestWithHostAccess offscreen sidePanel downloads.ui webRequestAuthProvider readingList userScripts'
).split(' ')
const V2_PERMISSIONS = ['declarativeWebRequest', 'webRequestBlocking']

// ---------------------------------------------------------------------------
// Match patterns
// ---------------------------------------------------------------------------

function parsePattern(pattern: string): { scheme: string; host: string; path: string } | null {
  if (pattern === '<all_urls>') return { scheme: '<all>', host: '*', path: '/*' }
  const m = /^(\*|[a-z-]+):\/\/([^/]*)(\/.*)?$/i.exec(pattern)
  return m ? { scheme: m[1].toLowerCase(), host: m[2].toLowerCase(), path: m[3] || '/*' } : null
}
const portOf = (host: string): [name: string, port: string] => {
  const m = /^(.*?)(?::(\d+|\*))?$/.exec(host)!
  return [m[1], m[2] && m[2] !== '*' ? m[2] : '']
}

/** Why Chrome 152 would not take the text as a site in a permission request, in its words; null when it would. */
function patternError(pattern: string): string | null {
  if (pattern === '<all_urls>') return null
  const at = pattern.indexOf(':')
  if (at < 0) return 'Missing scheme separator.'
  const scheme = pattern.slice(0, at)
  if (!['*', 'http', 'https', 'ws', 'wss', 'file', 'ftp', 'chrome'].includes(scheme)) return 'Invalid scheme.'
  if (!pattern.startsWith('://', at)) return 'Wrong scheme type.'
  const rest = pattern.slice(at + 3)
  const slash = rest.indexOf('/')
  const host = slash < 0 ? rest : rest.slice(0, slash)
  if (!host && (scheme !== 'file' || slash < 0)) return 'Host can not be empty.'
  if (slash < 0) return 'Empty path.'
  const port = /^(.*?)(?::([^:\]]*))?$/.exec(host)!
  if (port[2] !== undefined && port[2] !== '*' && !(/^\d+$/.test(port[2]) && Number(port[2]) <= 65535)) return 'Invalid port.'
  if (port[1].includes('*') && port[1] !== '*' && !/^\*\.[^*]+$/.test(port[1])) return 'Invalid host wildcard.'
  return null
}

/** True when every URL `inner` matches is also matched by `outer`. */
function patternCovers(outer: string, inner: string): boolean {
  if (outer === inner) return true
  const a = parsePattern(outer)
  const b = parsePattern(inner)
  if (!a || !b) return false
  const web = ['http', 'https']
  const scheme = a.scheme === '<all>' || a.scheme === b.scheme || (a.scheme === '*' && web.includes(b.scheme))
  // A pattern without a port is the host on every port.
  const [an, ap] = portOf(a.host)
  const [bn, bp] = portOf(b.host)
  const host = (!ap || ap === bp) && (an === '*' || an === bn || (an.startsWith('*.') && bn !== '*' && (bn === an.slice(2) || bn.replace(/^\*\./, '').endsWith(an.slice(1)))))
  const path = a.path === '/*' || a.path === b.path || (!b.path.includes('*') && new RegExp(`^${a.path.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(b.path))
  return scheme && host && path
}

// ---------------------------------------------------------------------------
// Permission prompt, worded as Chrome's
// ---------------------------------------------------------------------------

async function askUser(api: ExtApi, event: ApiEvent, request: PermissionSet, controller: AbortController): Promise<boolean> {
  const lines = permissionWarnings(request)
  // As in Chrome, a permission that carries no warning is granted without asking.
  if (!lines.length) return true
  const { extension } = event
  const owner = windows.focused()
  if (!owner || owner.kind === 'incognito' || owner.win.isDestroyed() || owner.state?.profileId !== api.profileId) return false
  const sender = event.type === 'frame' ? event.sender as WebContents : undefined
  if (sender && (sender.isDestroyed() || sender.session !== api.ses)) return false
  const tabId = owner.focusedTabId()
  const source = sender && tabs.tabForWebContents(sender)
  if (source && source.id !== tabId) return false
  const caller = source ? sender : undefined
  const page = caller?.mainFrame
  // Extension popups and side panels take native focus from their browser window.
  if (!owner.win.isFocused()) {
    const focused = BrowserWindow.getFocusedWindow()?.webContents
    if (!focused || focused.isDestroyed() || focused.session !== api.ses || !focused.getURL().startsWith(extension.url) || !uiBySession.get(api.ses)?.surfaceOf(focused)) return false
  }
  const valid = (): boolean => !controller.signal.aborted && !api.disposed && !owner.win.isDestroyed() &&
    owner.win.isVisible() && !owner.win.isMinimized() && windows.focused() === owner && owner.state?.profileId === api.profileId &&
    owner.focusedTabId() === tabId && (!caller || (!caller.isDestroyed() && !page?.isDestroyed() && caller.mainFrame === page))
  if (!valid()) return false
  const options = {
    type: 'none' as const,
    message: `“${extension.name}” has requested additional permissions.`,
    detail: `It could:\n${lines.map((l) => `• ${l}`).join('\n')}`,
    buttons: ['Allow', 'Deny'],
    defaultId: 1,
    cancelId: 1,
    signal: controller.signal
  }
  const cancel = (): void => controller.abort()
  const navigate = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
    if (details.isMainFrame && !details.isSameDocument) cancel()
  }
  const unsubscribe = store.onChange(() => { if (!valid()) cancel() })
  caller?.once('destroyed', cancel)
  caller?.on('did-start-navigation', navigate)
  owner.win.once('hide', cancel)
  owner.win.once('minimize', cancel)
  owner.win.once('closed', cancel)
  try {
    const { response } = await dialog.showMessageBox(owner.win, options)
    return response === 0 && valid()
  } catch (error) {
    if (controller.signal.aborted) return false
    throw error
  } finally {
    unsubscribe()
    caller?.off('destroyed', cancel)
    caller?.off('did-start-navigation', navigate)
    owner.win.off('hide', cancel)
    owner.win.off('minimize', cancel)
    owner.win.off('closed', cancel)
  }
}

// ---------------------------------------------------------------------------

const uiBySession = new WeakMap<Session, UiApi>()
interface HostRequest {
  site: string
  approve(current: () => boolean): Promise<void>
}
const hostRequests = new WeakMap<Session, (wc: WebContents, id: string) => HostRequest | undefined>()

export function extensionHostRequest(wc: WebContents, id: string): HostRequest | undefined {
  if (!wc.isDestroyed()) return hostRequests.get(wc.session)?.(wc, id)
}

export function extensionUiFor(ses: Session): UiApi {
  const ui = uiBySession.get(ses)
  if (!ui) throw new Error('Extension commands are unavailable in this session.')
  return ui
}

export function pinnedBadges(tabId: string): ActionResult<'extension.badges'> {
  const wc = tabs.view(tabId)?.webContents
  if (!wc || wc.isDestroyed()) return {}
  const ui = uiBySession.get(wc.session)
  if (!ui) return {}
  const badges: ActionResult<'extension.badges'> = {}
  const profile = store.state.profiles.find((p) => p.id === tabs.get(tabId)?.profileId)
  if (!profile) return {}
  for (const id of store.state.settings.pinnedExtensions) {
    if (!wc.session.extensions.getExtension(id)) continue
    const action = ui.actionFor(id, wc.id)
    const icon = action.iconVersion ? `${extensionIcon(id, profile.partition)}&tabId=${wc.id}&t=${action.iconVersion}` : undefined
    const request = extensionHostRequest(wc, id)
    const title = request ? action.title + ' requests access to ' + request.site + '. Right-click to review.' : action.title
    badges[id] = { title, enabled: action.enabled, icon, text: action.badge || (request ? '!' : ''), background: action.badgeColor, color: action.badgeTextColor }
  }
  return badges
}

export function setupExtensionApis(profileId: string, ses: Session, extensions: ElectronChromeExtensions, manager: ExtensionManager): { loaded(): void; isBusy(id: string): boolean; dispose(): void } {
  const { ctx } = extensions as unknown as Internals
  const ext = createExtApi(profileId, ses, extensions)
  // OpenArc builds chrome.* itself (src/preload/extension-compat.ts); the library's preload would put its partial one over it.
  for (const id of ['crx-mv2-preload', 'crx-mv3-preload']) ses.unregisterPreloadScript(id)
  const events = setupEvents(ext)
  const tabsApi = setupTabs(ext)
  setupNavigation(ext, tabsApi)
  setupNet(ext)
  setupData(ext, tabsApi)
  const ui = setupUi(ext, tabsApi)
  uiBySession.set(ses, ui)
  const refreshBadge = (id: string): void => {
    if (!store.state.settings.pinnedExtensions.includes(id)) return
    for (const win of windows.all()) {
      if (win.state?.profileId === profileId && win.kind === 'main') win.send('extensionActionChanged', id)
    }
  }
  ui.onActionChanged(refreshBadge)
  setupRuntime(ext, tabsApi, ui, manager)
  setupRecords(ext, tabsApi)
  setupSystem(ext, tabsApi)
  setupUserScripts(ext, tabsApi, setupScripting(ext, tabsApi, patternCovers))
  setupWebAuthnProxy(ext)
  const { router } = ctx
  const handle = (name: string, callback: Handler): void => router.handle(name, callback)

  // -------------------------------------------------------------------------
  // permissions
  // -------------------------------------------------------------------------

  const grantsFile = join(app.getPath('userData'), 'Profiles', profileId, 'extension-permissions.json')
  let grants: Record<string, Required<PermissionSet>> = {}
  try {
    const saved = JSON.parse(readFileSync(grantsFile, 'utf8'))
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) grants = saved
  } catch {
    // Nothing granted yet.
  }
  const saveGrants = (next = grants): boolean => {
    if (ext.disposed) return false
    const temp = grantsFile + '.' + randomUUID()
    try {
      mkdirSync(join(app.getPath('userData'), 'Profiles', profileId), { recursive: true })
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
      renameSync(temp, grantsFile)
      grants = next
      return true
    } catch (err) {
      try { rmSync(temp, { force: true }) } catch {}
      console.warn(`Extension permissions not saved: ${(err as Error).message}`)
      return false
    }
  }
  // Other load listeners can consult permissions immediately, even on a reload with the same ID and version.
  const restoreGrants = (_event: Electron.Event, extension: Electron.Extension): void => {
    const saved = grants[extension.id]
    if (!saved) return
    const { optionalPermissions, optionalOrigins } = declaredPermissions(extension)
    const permissions = Array.isArray(saved.permissions) ? saved.permissions.filter(p => optionalPermissions.includes(p)) : []
    const origins = Array.isArray(saved.origins) ? saved.origins.filter(o => typeof o === 'string' && optionalOrigins.some(h => patternCovers(h, o))) : []
    if (permissions.length === saved.permissions?.length && origins.length === saved.origins?.length) return
    if (permissions.length || origins.length) grants[extension.id] = { permissions, origins }
    else delete grants[extension.id]
    saveGrants()
  }
  ses.extensions.prependListener('extension-loaded', restoreGrants)
  ext.siteAccess = extension => manager.siteAccess(extension)
  ext.requestedOrigins = extension => [...new Set([...declaredPermissions(extension).origins, ...(grants[extension.id]?.origins ?? [])])]
  const scriptSites = (extension: Electron.Extension): string[] => allowedSites(declaredPermissions(extension).scriptable, ext.siteAccess(extension))
  const held = (extension: Electron.Extension): Required<PermissionSet> => {
    const declared = declaredPermissions(extension)
    const granted = grants[extension.id]
    // Chrome gives blocking web requests to a Manifest V3 extension only when a policy installed it.
    const mv3 = (extension.manifest as { manifest_version?: number }).manifest_version === 3
    const names = new Set([...declared.permissions, ...(granted?.permissions ?? []), ...(declared.devtools ? ['devtools'] : [])])
    const permissions = HELD_ORDER.filter((p) => names.has(p) && !(mv3 && V2_PERMISSIONS.includes(p)))
    return { permissions, origins: allowedSites(ext.requestedOrigins(extension), ext.siteAccess(extension)) }
  }
  /** As `permissions.getAll` and its events give a set: Chrome's key order, and its sites sorted as text. */
  const shown = (set: PermissionSet): Required<PermissionSet> => ({ origins: [...new Set(set.origins ?? [])].sort(), permissions: set.permissions ?? [] })
  const recognized = (extension: Electron.Extension, request: PermissionSet): void => {
    const unknown = (request.permissions ?? []).find((p) => typeof p !== 'string' || !knownPermission(extension, p))
    if (unknown !== undefined) throw new Error(`'${String(unknown)}' is not a recognized permission.`)
    for (const origin of request.origins ?? []) {
      const error = typeof origin === 'string' ? patternError(origin) : 'Missing scheme separator.'
      if (error) throw new Error(`Invalid value for origin pattern ${String(origin)}: ${error}`)
    }
  }
  /** A request with its sites as Chrome keeps them: whole hosts. */
  const wholeHosts = (request: PermissionSet): PermissionSet => ({ ...request, ...(request.origins ? { origins: request.origins.map(hostPattern) } : {}) })
  // An optional site counts once the user has granted it; `activeTab` gives none until the extension is used on a tab.
  ext.origins = (extension) => held(extension).origins
  ext.granted = (extension) => grants[extension.id]?.permissions ?? []
  manager.optionalGrants = id => grants[id]
  setupOptionalHosts(ext, id => grants[id]?.origins ?? [])
  const prompts = new Set<AbortController>()
  ext.onDispose(() => {
    ses.extensions.off('extension-loaded', restoreGrants)
    manager.optionalGrants = undefined
    manager.revokeSiteGrant = undefined
    for (const controller of prompts) controller.abort()
    prompts.clear()
  })
  ext.onForget((id) => {
    if (!grants[id]) return
    delete grants[id]
    saveGrants()
  })
  const missing = (extension: Electron.Extension, request: PermissionSet): Required<PermissionSet> => {
    const now = held(extension)
    return {
      permissions: (request.permissions ?? []).filter((p) => !now.permissions.includes(p)),
      origins: (request.origins ?? []).filter((o) => !now.origins.some((h) => patternCovers(h, o)))
    }
  }

  // Chrome counts where the content scripts run among an extension's sites here, and only here: they give no API access.
  handle('permissions.getAll', ({ extension }) => {
    const now = held(extension)
    return shown({ permissions: now.permissions, origins: [...now.origins, ...scriptSites(extension)] })
  })
  handle('permissions.contains', ({ extension }, request: PermissionSet = {}) => {
    recognized(extension, request)
    const lacks = missing(extension, request)
    const scriptable = scriptSites(extension)
    return !lacks.permissions.length && lacks.origins.every((o) => scriptable.some((s) => patternCovers(s, o)))
  })
  const grant = (extension: Electron.Extension, wanted: PermissionSet): boolean => {
    const added = missing(extension, wanted)
    if (!added.permissions.length && !added.origins.length) return true
    const previous = grants[extension.id]
    const entry = {
      permissions: [...(previous?.permissions ?? []), ...added.permissions],
      origins: [...(previous?.origins ?? []), ...added.origins]
    }
    if (!saveGrants({ ...grants, [extension.id]: entry })) return false
    ext.accessChanged(extension.id)
    router.sendEvent(extension.id, 'permissions.onAdded', shown(added))
    return true
  }
  handle('permissions.request', async (event, asked: PermissionSet = {}) => {
    const { extension } = event
    recognized(extension, asked)
    const request = wholeHosts(asked)
    if (!duringUserGesture(ses, extension.id)) throw new Error('This function must be called during a user gesture')
    const declared = declaredPermissions(extension)
    const lacks = missing(extension, request)
    if (!lacks.permissions.length && !lacks.origins.length) return true
    const access = ext.siteAccess(extension)
    if (access && access.mode !== 'all' && lacks.origins.some(o => !allowedSites([o], access).some(h => patternCovers(h, o)))) return false
    const optional = lacks.permissions.every((p) => declared.optionalPermissions.includes(p)) && lacks.origins.every((o) => declared.optionalOrigins.some((h) => patternCovers(h, o)))
    if (!optional) throw new Error('Only permissions specified in the manifest may be requested.')
    const controller = new AbortController()
    prompts.add(controller)
    const invalidate = (_event: Electron.Event, removed: Electron.Extension): void => {
      if (removed.id === extension.id) controller.abort()
    }
    ses.extensions.on('extension-unloaded', invalidate)
    try {
      if (!(await askUser(ext, event, lacks, controller)) || controller.signal.aborted || ext.disposed || !ses.extensions.getExtension(extension.id)) return false
    } finally {
      ses.extensions.off('extension-unloaded', invalidate)
      prompts.delete(controller)
    }
    return grant(extension, lacks)
  })
  const revoke = (id: string, removed: Required<PermissionSet>): void => {
    const entry = grants[id]
    if (!entry) return
    entry.permissions = entry.permissions.filter((p) => !removed.permissions.includes(p))
    entry.origins = entry.origins.filter((o) => !removed.origins.includes(o))
    // Apply revocations immediately, even if persisting them for the next launch fails.
    const saved = saveGrants()
    ext.accessChanged(id)
    if ((removed.permissions.length || removed.origins.length) && ext.extension(id)) router.sendEvent(id, 'permissions.onRemoved', shown(removed))
    if (!saved) throw new Error('Could not save the permission changes for the next launch.')
  }
  manager.revokeSiteGrant = (id, origin) => {
    if (grants[id]?.origins.includes(origin)) revoke(id, { permissions: [], origins: [origin] })
  }
  handle('permissions.remove', ({ extension }, asked: PermissionSet = {}) => {
    recognized(extension, asked)
    const request = wholeHosts(asked)
    const declared = declaredPermissions(extension)
    if ((request.permissions ?? []).some((p) => declared.permissions.includes(p)) || (request.origins ?? []).some((o) => declared.origins.includes(o))) {
      throw new Error('You cannot remove required permissions.')
    }
    const entry = grants[extension.id]
    if (entry) revoke(extension.id, { permissions: entry.permissions.filter((p) => request.permissions?.includes(p)), origins: entry.origins.filter((o) => request.origins?.some((r) => patternCovers(r, o))) })
    return true
  })

  // One request per extension and live tab. A different origin, including a trip away and back,
  // must retire the request before an already open menu can grant it.
  interface Waiting {
    origin: string
    items: Map<string, { pattern?: string }>
    close(): void
  }
  const kept = new Map<WebContents, Waiting>()
  const dropRequest = (wc: WebContents, id: string): void => {
    const page = kept.get(wc)
    if (!page?.items.delete(id)) return
    if (!page.items.size) page.close()
    refreshBadge(id)
  }
  const remember = (wc: WebContents, id: string, origin: string, pattern?: string): void => {
    let page = kept.get(wc)
    if (!page) {
      const items: Waiting['items'] = new Map()
      const close = (): void => {
        kept.delete(wc)
        wc.off('did-navigate', navigate)
        wc.off('did-navigate-in-page', navigate)
        wc.off('render-process-gone', close)
        wc.off('destroyed', close)
        for (const id of items.keys()) refreshBadge(id)
      }
      const navigate = (): void => {
        if (wc.isDestroyed() || URL.parse(wc.getURL())?.origin !== origin) close()
        else for (const id of items.keys()) refreshBadge(id)
      }
      wc.on('did-navigate', navigate)
      wc.on('did-navigate-in-page', navigate)
      wc.once('render-process-gone', close)
      wc.once('destroyed', close)
      kept.set(wc, page = { origin, items, close })
    }
    page.items.set(id, { pattern })
    refreshBadge(id)
  }
  hostRequests.set(ses, (wc, id) => {
    const item = kept.get(wc)?.items.get(id)
    const extension = item && ext.extension(id)
    if (!item || !extension || wc.isDestroyed()) return
    const url = URL.parse(wc.getURL())
    if (!url || url.origin !== kept.get(wc)?.origin || (item.pattern && !matchesAny([item.pattern], url.href))) return
    const access = ext.siteAccess(extension)
    const site = url.protocol + '//' + url.hostname
    const restricted = access && access.mode !== 'all' && !access.sites.includes(site)
    const valid = (): boolean => !ext.disposed && !wc.isDestroyed() && wc.getURL() === url.href &&
      kept.get(wc)?.items.get(id) === item && ext.extension(id)?.dynamicId === extension.dynamicId
    if (restricted) {
      if (!matchesAny([...ext.requestedOrigins(extension), ...declaredPermissions(extension).scriptable], url.href)) return
      return {
        site: site + (url.port ? ' (all ports)' : ''),
        approve: current => manager.setSiteAccess(id, extension.version, access, { mode: 'specific', sites: [...access.sites, site] }, () => valid() && current())
      }
    }
    const pattern = url.origin + '/*'
    if (ext.canAccess(extension, url.href) || !declaredPermissions(extension).optionalOrigins.some(host => patternCovers(host, pattern))) return
    return {
      site: url.origin,
      approve: current => manager.mutate(async () => {
        if (!valid() || !current() || !grant(extension, { origins: [pattern] })) throw new Error('Unable to grant access to this site.')
        dropRequest(wc, id)
      })
    }
  })
  ext.onAccessChanged(id => {
    if (!id) return
    const extension = ext.extension(id)
    for (const [wc, page] of kept) {
      if (page.items.has(id) && (!extension || wc.isDestroyed() || ext.canAccess(extension, wc.getURL()))) dropRequest(wc, id)
    }
  })
  ext.onDispose(() => {
    hostRequests.delete(ses)
    for (const page of kept.values()) page.close()
  })
  const changedAt = new Map<string, number>()
  /** Chrome lets an extension change its request on a tab once a second. */
  const limited = (key: string, verb: 'add' | 'remove'): void => {
    if (Date.now() - (changedAt.get(key) ?? 0) < 1000) throw new Error(`Extension cannot ${verb} a host access request due to rate limiting.`)
    if (changedAt.size > 2000) changedAt.clear()
    changedAt.set(key, Date.now())
  }
  const hostAccessRequest = (verb: 'add' | 'remove', { extension }: { extension: Electron.Extension }, request: { tabId?: unknown; documentId?: unknown; pattern?: unknown } = {}) => {
    if ((typeof request.tabId === 'number') === (typeof request.documentId === 'string')) throw new Error("Must specify either 'documentId' or 'tabId'.")
    if (typeof request.documentId === 'string') throw new Error(`No document with ID '${request.documentId}'.`)
    let url: string
    try {
      url = tabsApi.tab(request.tabId as number).url
    } catch {
      throw new Error(`No tab with ID '${String(request.tabId)}'.`)
    }
    if (request.pattern !== undefined && (typeof request.pattern !== 'string' || patternError(request.pattern))) throw new Error(`Extension cannot ${verb} a request with an invalid value for 'pattern'.`)
    const declared = declaredPermissions(extension)
    const hosts = [...declared.origins, ...declared.optionalOrigins, ...declared.scriptable]
    if (verb === 'add' && !hosts.length) throw new Error('Extension cannot add a host access request when it does not have any host permissions.')
    if (verb === 'add' && typeof request.pattern === 'string') {
      const pattern = request.pattern
      // Chrome's wording.
      if (!hosts.some((host) => patternCovers(host, pattern) || patternCovers(pattern, host))) throw new Error('Extension cannot add a host access request with a pattern that does match any of its host permissions.')
    }
    const key = `${extension.id}:${String(request.tabId)}`
    const wc = tabsApi.contents(request.tabId as number)
    return { url, key, wc, pattern: request.pattern as string | undefined }
  }
  handle('permissions.addHostAccessRequest', (event, request) => {
    const { url, key, wc, pattern } = hostAccessRequest('add', event, request)
    // Its button used on the tab counts (`activeTab`).
    if (wc && !wc.isDestroyed() ? ext.canAccessIn(event.extension, wc, url) : ext.canAccess(event.extension, url)) throw new Error('Extension cannot add a host access request for a host it already has access to.')
    // Only a request the user could say yes to is kept.
    const declared = declaredPermissions(event.extension)
    if (!wc || wc.isDestroyed() || wc.session !== ses || !/^https?:\/\//.test(url) || wc.getURL() !== url ||
        !matchesAny([...declared.optionalOrigins, ...declared.origins, ...declared.scriptable], url)) return
    limited(key, 'add')
    remember(wc, event.extension.id, new URL(url).origin, pattern)
  })
  handle('permissions.removeHostAccessRequest', (event, request) => {
    const { key, wc, pattern } = hostAccessRequest('remove', event, request)
    const item = wc && kept.get(wc)?.items.get(event.extension.id)
    if (!wc || !item || (pattern && pattern !== item.pattern)) throw new Error("Extension cannot remove a host access request that doesn't exist.")
    limited(key, 'remove')
    dropRequest(wc, event.extension.id)
  })

  // -------------------------------------------------------------------------
  // identity: OAuth in a window, as launchWebAuthFlow does it
  // -------------------------------------------------------------------------

  const signIns = new Set<{ id: string; interactive: boolean; close(): void }>()
  handle('identity.launchWebAuthFlow', ({ extension }, flow: { url?: string; interactive?: boolean } = {}) => {
    const redirect = `https://${extension.id}.chromiumapp.org/`
    if (!flow.url || !/^https?:/i.test(flow.url)) throw new Error('Authorization page could not be loaded.')
    return new Promise<string>((resolve, reject) => {
      const win = new BrowserWindow({ width: 500, height: 660, show: !!flow.interactive, title: extension.name, webPreferences: { session: ses, sandbox: true, contextIsolation: true } })
      let settled = false
      const signIn = { id: extension.id, interactive: !!flow.interactive, close: () => finish(null) }
      signIns.add(signIn)
      const finish = (url: string | null, reason = 'The user did not approve access.'): void => {
        if (settled) return
        settled = true
        signIns.delete(signIn)
        if (url) resolve(url)
        else reject(new Error(reason))
        if (!win.isDestroyed()) win.destroy()
      }
      const check = (event: { preventDefault(): void }, url: string): void => {
        if (!url.startsWith(redirect)) return
        event.preventDefault()
        finish(url)
      }
      win.webContents.on('will-redirect', check)
      win.webContents.on('will-navigate', check)
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith(redirect)) finish(url)
        return { action: 'deny' }
      })
      win.on('closed', () => finish(null))
      // Without `interactive` the flow may only succeed on its own, by redirects.
      if (!flow.interactive) win.webContents.once('did-stop-loading', () => setTimeout(() => finish(null, 'User interaction required.'), 1500))
      // A sign-in page may move on before its first load ends.
      win.loadURL(flow.url!).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ERR_ABORTED') finish(null, 'Authorization page could not be loaded.')
      })
    })
  })
  // There is no browser-level Google account to mint a token from.
  handle('identity.getAuthToken', () => {
    throw new Error('The user is not signed in.')
  })
  handle('identity.getProfileUserInfo', () => ({ email: '', id: '' }))
  handle('identity.getAccounts', () => [])
  handle('identity.removeCachedAuthToken', () => undefined)
  handle('identity.clearAllCachedAuthTokens', () => undefined)

  // -------------------------------------------------------------------------
  // debugger: the DevTools protocol on a tab
  // -------------------------------------------------------------------------

  const debugging = new Map<number, { extensionId: string; stop(): void }>()
  // The extension transport is scoped to a page. Electron also exposes browser-wide CDP commands.
  const domains = new Set('Accessibility Audits CacheStorage Console CSS Database Debugger DOM DOMDebugger DOMSnapshot DOMStorage Emulation Fetch IO Input Inspector Log Network Overlay Page Performance Profiler Runtime Storage Target Tracing WebAudio WebAuthn'.split(' '))
  const canDebug = (extension: Electron.Extension, url: string): boolean => /^(https?|file):/.test(url) || url === 'about:blank' || url.startsWith(extension.url)
  const debugTarget = (extension: Electron.Extension, target: { tabId?: number }, attached = true): WebContents => {
    if (!ext.has(extension, 'debugger')) throw new Error('Missing debugger permission.')
    if (typeof target?.tabId !== 'number') throw new Error('Only a tab can be debugged in OpenArc: pass { tabId }.')
    const wc = tabs.ensureView(tabsApi.tab(target.tabId).id).webContents
    if (wc.isDestroyed() || wc.session !== ses || !canDebug(extension, wc.getURL())) throw new Error(`No tab with id: ${target.tabId}.`)
    if (attached && debugging.get(wc.id)?.extensionId !== extension.id) throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}.`)
    return wc
  }
  handle('debugger.attach', ({ extension }, target: { tabId?: number }, version = '1.3') => {
    const wc = debugTarget(extension, target, false)
    if (wc.debugger.isAttached()) throw new Error(`Another debugger is already attached to the tab with id: ${target.tabId}.`)
    wc.debugger.attach(String(version))
    const source = { tabId: wc.id }
    const onMessage = (_e: unknown, method: string, params: unknown, sessionId?: string): void => router.sendEvent(extension.id, 'debugger.onEvent', sessionId ? { ...source, sessionId } : source, method, params)
    const onNavigation = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (details.isMainFrame && !canDebug(extension, details.url) && wc.debugger.isAttached()) wc.debugger.detach()
    }
    const stop = (): void => {
      wc.off('did-start-navigation', onNavigation)
      wc.debugger.off('message', onMessage)
      wc.debugger.off('detach', onDetach)
      debugging.delete(source.tabId)
    }
    const onDetach = (_e: unknown, reason: string): void => {
      stop()
      router.sendEvent(extension.id, 'debugger.onDetach', source, reason === 'target closed' ? 'target_closed' : 'canceled_by_user')
    }
    wc.on('did-start-navigation', onNavigation)
    wc.debugger.on('message', onMessage)
    wc.debugger.on('detach', onDetach)
    debugging.set(source.tabId, { extensionId: extension.id, stop })
  })
  handle('debugger.detach', ({ extension }, target: { tabId?: number }) => {
    const wc = debugTarget(extension, target)
    debugging.get(wc.id)?.stop()
    if (wc.debugger.isAttached()) wc.debugger.detach()
  })
  handle('debugger.sendCommand', ({ extension }, target: { tabId?: number; sessionId?: string }, method: string, params?: Record<string, unknown>) => {
    const wc = debugTarget(extension, target)
    const domain = method.split('.')[0]
    const pageTarget = method === 'Target.setAutoAttach' || (method === 'Target.getTargetInfo' && !params?.targetId)
    if (!domains.has(domain) || (domain === 'Target' && !pageTarget) || params?.browserContextId !== undefined) throw new Error(`'${method}' wasn't found`)
    return wc.debugger.sendCommand(method, params ?? {}, target.sessionId)
  })
  handle('debugger.getTargets', ({ extension }) => {
    if (!ext.has(extension, 'debugger')) throw new Error('Missing debugger permission.')
    return tabs.allWebContents()
      .filter(wc => !wc.isDestroyed() && wc.session === ses && canDebug(extension, wc.getURL()))
      .map(wc => ({ id: String(wc.id), tabId: wc.id, type: 'page', title: wc.getTitle(), url: wc.getURL(), attached: wc.debugger.isAttached(), faviconUrl: tabs.tabForWebContents(wc)?.favicon ?? undefined }))
  })
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    for (const signIn of signIns) if (signIn.id === extension.id) signIn.close()
    for (const wc of kept.keys()) dropRequest(wc, extension.id)
    for (const [tabId, entry] of debugging) {
      if (entry.extensionId !== extension.id) continue
      entry.stop()
      const wc = webContents.fromId(tabId)
      if (wc && !wc.isDestroyed() && wc.session === ses && wc.debugger.isAttached()) wc.debugger.detach()
    }
  })

  // The Command Bar offers no extension keywords (Arc's has none either): the suggestion is taken and nothing shows.
  handle('omnibox.setDefaultSuggestion', () => undefined)
  ext.onDispose(() => {
    uiBySession.delete(ses)
    for (const debug of debugging.values()) debug.stop()
  })
  // Unloading an extension closes these, so an automatic update waits for them. Removal and the user's own changes never do.
  const isBusy = (id: string): boolean => ui.showing(id) || [...signIns].some(signIn => signIn.interactive && signIn.id === id) ||
    tabsApi.ids().some(tabId => tabsApi.contents(tabId)?.getURL().startsWith(`chrome-extension://${id}/`))
  return { ...events, isBusy, dispose: ext.dispose }
}
