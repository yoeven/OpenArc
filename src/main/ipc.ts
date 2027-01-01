import { nativeWindows } from './nativeWindows'
import { changedDestinations, cleanLinkRouting, linkSettings } from '@shared/linkRouting'
import { protectionSettings } from './threatProtection'
import { pushNetworkReady } from './pushNetwork'
import { systemAccessStatus, systemTarget } from './systemAccess'
import { pageContentPolicy } from './siteContent'
import { screenSources, clearDesktopSources, previewTab, openScreenSettings, respondToScreenShare, screenCaptureStarted } from './displayCapture'
import { folderTree, removeFolderTree } from './folderTree'
import { downloadDragIcon, openDownload } from './downloadSecurity'
import { downloadThumbnail } from './downloadThumbnail'
import { isUiRequest, lockUiView } from './uiSecurity'
import { app, BrowserWindow, dialog, ipcMain, Menu, shell, webContents, type WebContents } from 'electron'
import { lstat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extensionUiFor, pinnedBadges } from './extensionApis'
import { toggleDevTools } from './devtools'
import { GLOBAL_SWITCHES, type ActionMap, type ActionName, type SearchProvider } from '@shared/actions'
import { folderPreviews, selectionSpaceId } from '@shared/sidebar'
import { COMMANDS_BY_ID, formatAccelerator, shortcutConflict } from '@shared/commands'
import type { SearchResult, Settings, Tab, PageLiveState } from '@shared/types'
import { DEFAULT_THEME } from '@shared/theme'
import { bestHostMatch, matchPage, searchResults } from '@shared/searchResults'
import { unicodeHostAddress, unicodeHostPrefix } from './searchAddress'
import { barEntries, barTarget, localFolderPath } from '@shared/barActions'
import { recentResults, searchableTab } from '@shared/recentTabs'
import { cleanSiteSearches, compactUrl, encodeInput, hostOf, hostPortOf, isExternalAddress, isLikelyUrl, isRelativeFilePath, localSearchShortcut, normalizeInput, SEARCH_ENGINES, shownUrl, SITE_SEARCHES, siteSettingsUrl } from '@shared/urls'
import {
  applyBrowserSettings,
  applyNetworkSettings,
  browserInfo,
  storageUsage,
  cookieSettings,
  clearBrowsingData,
  deleteSite,
  hasEmbeddedCookieAccess,
  listPermissions,
  listSites,
  openSystem,
  permissionBlockedByDefault,
  relaunch,
  sessionOverrides,
  tabMemory,
  unloadTabs
} from './browserSettings'
import { forgetLocalStorage, noteLocalStorage } from './siteData'
import { appearanceCurrent, finishAppearance, pendingAppearance, releaseSiteAppearance } from './siteAppearance'
import { importAppearance } from './importAppearance'
import { forgetStorageInteraction } from './embeddedStorage'
import { startupRecovery } from './startupRecovery'
import { clearWebNotifications, notificationClientForFrame } from './webNotifications'
import { planSidebarMove, runCommand, setDefaultBrowser, setDispatcher, spaceProfileMenu, stepTabs } from './commands'
import { dropProfileHistory, onHistoryInvalidated, profileHistory } from './history'
import { canDeleteProfile, removeProfileFiles } from './profileData'
import { forgetCertificateExceptions } from './certificateExceptions'
import { availableSources, importFromBrowser, importProfiles, previewBrowserImport, quitImportSource, requestImportAccess, retryStorageImport } from './importers'
import { dropImportedStorage, latestImportBackup } from './storageImport'
import { isolatedTestVault } from './vaultIsolation'
import { editPassword, forgetPassword, savedPasswords } from './passwordManager'
import { rebuildMenu } from './menu'
import { answerProfileMove, moveFolderTarget, withProfileMove } from './moveConfirm'
import { preloadPath } from './paths'
import { automaticDownloadPermission, contentOwner, downloadMissed, privatePeers, retirePrivateUiAfterUse, permissionRule, refreshSiteControls, setPdfDownloads, setSoundDefault, siteSound, setSiteContentDefault, siteContentSetting, extensionContentSetting, releaseProfileSession, downloadItem, extensionManagerFor, getSitePermissions, profileIdForSession, profileSession, requestExternalAddress, requestWebProtocol, webProtocolsFor, resetSitePermissions, respondToPermission, setSitePermission, permissionStates, broadcastPermissionStates } from './profiles'
import { cancelExtensionShortcut, recordExtensionShortcut, setEditing, setShortcutRecording } from './shortcuts'
import { webShareBlocked } from './webSharePolicy'
import { installingWidevine, watchWidevine } from './widevine'
import { activateExtension, captureTab, copyCapture, splitToolbarMenu, extensionMenu, extensionToolbarMenu, reloadMenu, shareLink, shareTab, showSiteCertificate, siteMenu, toggleDevMode, webShare } from './siteControls'
import { DEFAULT_SETTINGS, isArchiveAfter, restrictSplitSelections, store, uid } from './store'
import { repairReferences } from './tabHistory'
import { automaticPipAllowed, pip } from './pip'
import { autofillHover, autofillManage, autofillPick, deleteAddress, deleteCard, listAddresses, listCards, removeProfileAutofill, respondToAutofillSave, saveAddress, saveCard, setupAutofill } from './autofill'
import { tabs } from './tabs'
import { revertTranslation, setupTranslate, translateMenu, translatePage, translateSettingsChanged } from './translate'
import { checkForUpdates } from './updater'
import { windows, type BrowserWindowController } from './windows'
import { respondToDeviceChooser } from './devices'
import { cancelProfilePasskeys, deletePasskey, hasProfilePasskeys, listPasskeys, respondToPasskey } from './passkeys'
import { registerAutomation } from './automation'
import { prepareCookieReset } from './browserSettings'

interface Ctx {
  sender: WebContents
  win: BrowserWindowController | null
}

type Handler<K extends ActionName> = (payload: ActionMap[K][0], ctx: Ctx) => ActionMap[K][1] | Promise<ActionMap[K][1]>
type Handlers = { [K in ActionName]?: Handler<K> }

function requireWin(ctx: Ctx): BrowserWindowController {
  const win = ctx.win ?? windows.focused()
  if (!win) throw new Error('No window for action')
  return win
}

const targetTab = (ctx: Ctx, tabId?: string): string | null => tabId ?? requireWin(ctx).focusedTabId()

/** Crossing profiles drops window-local documents. Keep the initiating window's address, never its session. */
function resetForProfileMove(tab: Tab, profileId: string, win: BrowserWindowController | null): void {
  if (tab.profileId === profileId) return
  const page = win && tabs.get(win.pageId(tab.id))
  tabs.resetSession(tab.id)
  if (page?.sharedTabId === tab.id && page.profileId === tab.profileId) {
    tabs.patch(tab.id, { url: page.url, title: page.title, favicon: page.favicon })
  }
}

/** Resolve explicit local paths on submission, never while searching and never for a website. */
function submittedAddress(input: string, ctx: Ctx): string {
  if (!isRelativeFilePath(input)) return input
  if (!ctx.win?.ownsUi(ctx.sender)) return 'about:blank'
  const home = app.getPath('home')
  if (input.startsWith('~/')) return pathToFileURL(join(home, input.slice(2))).href
  const current = tabs.get(ctx.win.focusedTabId() ?? '')?.url
  let directory = home
  if (current?.startsWith('file:')) {
    try {
      const path = fileURLToPath(current)
      directory = path.endsWith('/') ? path : dirname(path)
    } catch {
      return 'about:blank'
    }
  }
  return pathToFileURL(join(directory, input)).href
}


function ownsPageTool(ctx: Ctx, id: string): boolean {
  const tab = tabs.get(id)
  return !!tab && !!ctx.win && (tab.windowScope === null ? ctx.win.kind === 'main' : tab.windowScope === ctx.win.id)
}

// A dismissed or replaced popover can still dispatch input while its exit animation runs.
function pageToolTarget(ctx: Ctx, kind: 'siteControls' | 'translate', tabId: string | undefined, overlayId?: number): string | null {
  const id = targetTab(ctx, tabId)
  if (!id || !ctx.win || !ownsPageTool(ctx, id)) return null
  if (overlayId === undefined && ctx.sender === ctx.win.shell.webContents) return id
  return ctx.win.showingPageTool(kind, id, overlayId, ctx.sender) ? id : null
}

/** The profile of the page or window an action came from. */
const profileOf = (ctx: Ctx): string => tabs.tabForWebContents(ctx.sender)?.profileId ?? store.state.windows[ctx.win?.id ?? -1]?.profileId ?? store.state.profiles[0].id

function browserSettingsSession({ sender }: Ctx): Electron.Session {
  if (!tabs.tabForWebContents(sender) || !/^openarc:\/\/browser-settings(?:[/?#]|$)/.test(sender.getURL())) throw Error('Untrusted settings page')
  return sender.session
}

/** An Incognito tab still has a profileId. Never use that ID to manage a persistent vault. */
function vaultProfile(ctx: Ctx, requested?: string): string | null {
  if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return null
  const tab = tabs.tabForWebContents(ctx.sender)
  const id = tab?.profileId ?? (ctx.sender === settingsDialog?.webContents ? requested : undefined)
  if (!id || (requested !== undefined && requested !== id) || !store.state.profiles.some((p) => p.id === id)) return null
  return tab && profileSession(id) !== ctx.sender.session ? null : id
}

function extensionManager(ctx: Ctx, profileId: string) {
  const tab = !ctx.sender.isDestroyed() && tabs.tabForWebContents(ctx.sender)
  if (!tab || tab.profileId !== profileId || ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent() ||
      !/^openarc:\/\/extensions(?:[/?#]|$)/.test(ctx.sender.getURL()) || profileSession(profileId) !== ctx.sender.session) {
    throw new Error('Open the Extensions page in this profile to manage its extensions.')
  }
  return extensionManagerFor(ctx.sender.session)
}

let settingsDialog: BrowserWindow | null = null
let pendingSection: ActionMap['settings.context'][1]['request']
let settingsOwner: { profileId: string; spaceId: string } | undefined

/** Where a browser import started from this page goes. */
function importTarget(ctx: Ctx): { spaceId: string; profileId?: string } {
  const sender = tabs.tabForWebContents(ctx.sender)
  const owner = settingsOwner && ctx.sender === settingsDialog?.webContents ? settingsOwner : undefined
  return { spaceId: sender?.spaceId ?? owner?.spaceId ?? (ctx.win ?? windows.anyMain())?.state.activeSpaceId ?? store.state.spaces[0].id, profileId: sender?.profileId ?? owner?.profileId }
}

// Preferences has its own native window even when IPC resolves ctx.win to a regular one.
function settingsSheet({ sender, win }: Ctx) {
  if (sender.isDestroyed()) return
  const standalone = sender === settingsDialog?.webContents
  const parent = standalone ? settingsDialog : win?.win
  if (!parent || parent.isDestroyed()) return
  const frame = sender.mainFrame
  const url = frame.url
  if (!/^openarc:\/\/(?:browser-settings|settings)(?:[/?#]|$)/.test(url)) return
  const current = (): boolean => {
    if (parent.isDestroyed() || sender.isDestroyed() || frame.detached || sender.mainFrame !== frame || frame.url !== url) return false
    if (standalone) return settingsDialog === parent
    const tab = tabs.tabForWebContents(sender)
    return !!tab && !!win?.isShowing(tab.id)
  }
  return current() ? { parent, current } : undefined
}

function privateDataDestination(ctx: Ctx, requested: string, importing = false) {
  const { sender, win } = ctx
  if (!requested || sender.isDestroyed() || !sender.session.isPersistent() || win?.kind === 'incognito') return
  if (!importing && !/^openarc:\/\/browser-settings(?:[/?#]|$)/.test(sender.getURL())) return
  const atImport = () => !store.state.settings.onboarded && store.state.settings.onboarding?.step === 'import'
  const setup = importing && win?.kind === 'main' && sender === win.shell.webContents && atImport()
  const sheet = setup ? {
    parent: win.win,
    current: () => !win.win.isDestroyed() && !sender.isDestroyed() && sender === win.shell.webContents && atImport()
  } : settingsSheet(ctx)
  if (!sheet) return
  const general = importing && /^openarc:\/\/settings(?:[/?#]|$)/.test(sender.getURL())
  const resolve = () => setup ? win.state.profileId : general ? requested : vaultProfile(ctx, requested)
  const id = resolve()
  if (!id || requested !== id) return
  const profile = store.state.profiles.find(p => p.id === id)
  if (!profile?.partition.startsWith('persist:')) return
  const name = profile.name
  const partition = profile.partition
  const current = () => sheet.current() && resolve() === id && store.state.profiles.some(p => p.id === id && p.name === name && p.partition === partition)
  return { parent: sheet.parent, current, name, profileId: id }
}

export function settingsWindow(section?: string, profileId?: string): void {
  const existing = settingsDialog
  // The renderer consumes the latest explicit request after subscribing, including during first load.
  if (section) pendingSection = { section, profileId }
  if (existing && !existing.isDestroyed()) {
    if (!existing.webContents.isLoadingMainFrame()) existing.focus()
    existing.webContents.send('settingsSection')
    return
  }
  const win = new BrowserWindow({
    width: 680,
    height: 650,
    minWidth: 620,
    minHeight: 480,
    titleBarStyle: 'hiddenInset',
    vibrancy: 'under-window',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    show: false,
    title: 'Settings',
    webPreferences: { session: profileSession(store.state.profiles[0].id), preload: preloadPath('tab'), sandbox: true }
  })
  lockUiView(win.webContents, 'settings')
  settingsDialog = win
  win.once('closed', () => {
    if (settingsDialog === win) {
      settingsDialog = null
      settingsOwner = undefined
      pendingSection = undefined
    }
  })
  store.addTarget(win.webContents)
  win.loadURL(`openarc://settings/${section ? `#${section}` : ''}`)
  win.once('ready-to-show', () => win.show())
}

const pendingSuggestions = new WeakMap<BrowserWindowController, AbortController>()

async function fetchSuggestions(text: string, win: BrowserWindowController): Promise<string[]> {
  if (!text || win.kind === 'incognito' || isLikelyUrl(text) || /^(https?:\/\/|localhost\b)/i.test(text)) return []
  const profileId = win.state.profileId
  const ses = profileSession(profileId)
  const suggest = SEARCH_ENGINES[store.state.settings.searchEngine]?.suggest
  if (!suggest || !(sessionOverrides(ses).searchSuggestions ?? store.state.settings.searchSuggestions)) return []
  // Do not send local paths, URL credentials or partial schemes to a suggestion service.
  if (/^(?:[^\s:/\\]+:|[~/\\])/.test(text) || /(?:^|\s)["']?(?:file:|(?:~|\.{1,2}|[a-z]:)?[/\\]\S|\S+@)/i.test(text)) return []
  // Incomplete IP addresses are still treated as searches until the last octet or bracket.
  if (/^\d{1,3}\.[\d.]*(?::\d*)?$/.test(text) || /^(?:\[[\da-f:.]*\]?(?::\d*)?|[\da-f]*:[\da-f:.]*)$/i.test(text)) return []
  pendingSuggestions.get(win)?.abort()
  const ctrl = new AbortController()
  pendingSuggestions.set(win, ctrl)
  const timer = setTimeout(() => ctrl.abort(), 900)
  try {
    const url = suggest.replace('%s', encodeInput(text))
    const res = await ses.fetch(url, { signal: ctrl.signal, credentials: 'omit', redirect: 'error', cache: 'no-store' })
    if (!res.ok) return []
    const data = (await res.json()) as unknown
    if (!Array.isArray(data) || ctrl.signal.aborted || win.state?.profileId !== profileId) return []
    const items = Array.isArray(data[1]) ? data[1] : data
    const seen = new Set([text.normalize().toLowerCase()])
    const terms: string[] = []
    for (const item of items) {
      const value = typeof item === 'string' ? item : item?.phrase
      if (typeof value !== 'string') continue
      const term = value.trim()
      const key = term.normalize().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      terms.push(term)
      if (terms.length === 5) break
    }
    return terms
  } catch {
    /* offline or slow */
  } finally {
    clearTimeout(timer)
    if (pendingSuggestions.get(win) === ctrl) pendingSuggestions.delete(win)
  }
  return []
}

function tabTitle(t: Tab): string {
  return t.customTitle || t.title || hostOf(t.url) || 'New Tab'
}

// Arc groups repeat visits to the same named document even when a site changes its URL.
const documentHosts = new Set(['figma.com', 'maps.google.com', 'notion.so', 'app.notion.com', 'zoom.us', 'opentable.com', 'zillow.com', 'github.com', 'app.mode.com', 'console.cloud.google.com'])

function documentKey(url: string, title: string): string | undefined {
  if (!title) return
  const host = hostOf(url)
  if (documentHosts.has(host)) return host + '/' + title.normalize()
}

function currentProvider(provider: SearchProvider): boolean {
  const { searchEngine, siteSearches } = store.state.settings
  if (typeof provider === 'string') return provider === searchEngine
  if (!provider) return false
  const { keyword, name, url } = provider
  // An explicit Tab search can target a built-in engine other than the default.
  if (Object.hasOwn(SEARCH_ENGINES, keyword)) return SEARCH_ENGINES[keyword as Settings['searchEngine']].url === url
  return (siteSearches ?? SITE_SEARCHES).some(site => site.keyword === keyword && site.name === name && site.url === url)
}

async function search(text: string, ctx: Ctx, limit = 5, tabsOnly = false): Promise<SearchResult[]> {
  const win = requireWin(ctx)
  pendingSuggestions.get(win)?.abort()
  const wide = limit > 5
  const trimmed = text.trim()
  const q = trimmed.toLowerCase()
  const bare = q.replace(/^https?:\/\//, '')
  const engine = store.state.settings.searchEngine
  const rows = store.tabsForSearch(ctx.sender)
  if (!q) return recentResults({ ...store.state, tabs: rows }, win.state).slice(0, limit)

  const profileId = win.state.profileId
  const literal = matchPage(trimmed)
  const aliasPrefix = /[^\x00-\x7f]/.test(trimmed) ? unicodeHostPrefix : undefined
  const matchesPage = aliasPrefix ? (title: string, url: string) => {
    if (literal(title, url)) return true
    const alias = unicodeHostAddress(url)
    return !!alias && literal('', alias)
  } : literal
  // In a private window Switch to Tab offers the other copies, never the page underneath the picker.
  const current = win.kind === 'incognito' ? win.focusedTabId() : null
  const openTabs = Object.values(rows)
    .filter((t) => t.id !== current && searchableTab(t, win.state) && matchesPage(tabTitle(t), t.url))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  // Promote before truncating so recent title-only matches cannot hide the host.
  const best = bestHostMatch(openTabs, bare.normalize(), aliasPrefix)
  if (best && best !== openTabs[0]) openTabs.unshift(...openTabs.splice(openTabs.indexOf(best), 1))
  openTabs.splice(wide ? 8 : 4)

  const matches: SearchResult[] = []
  const seenUrls = new Set<string>()
  const documents = new Set<string>()
  for (const t of openTabs) {
    const key = documentKey(t.url, tabTitle(t))
    if (key) documents.add(key)
    seenUrls.add(t.url)
    matches.push({
      kind: 'tab',
      id: `tab-${t.id}`,
      title: tabTitle(t),
      subtitle: compactUrl(t.url),
      url: t.url,
      searchAlias: aliasPrefix && unicodeHostAddress(t.url),
      favicon: t.favicon,
      tabId: t.id
    })
  }
  if (tabsOnly) return matches.length ? searchResults(trimmed, matches, engine, limit, aliasPrefix) : []

  const history = win.kind === 'incognito' ? [] : await profileHistory(profileId).searchHistory(trimmed, wide ? 8 : 5)
  if (!win.state || win.state.profileId !== profileId) return []
  for (const h of history) {
    if (seenUrls.has(h.url)) continue
    const key = documentKey(h.url, h.title)
    if (key && documents.has(key) && h.url.toLowerCase().replace(/^https?:\/\//, '') !== bare) continue
    if (key) documents.add(key)
    seenUrls.add(h.url)
    matches.push({ kind: 'history', id: `history-${h.id}`, title: h.title || hostPortOf(h.url), subtitle: compactUrl(h.url), url: h.url, searchAlias: aliasPrefix && unicodeHostAddress(h.url), favicon: h.favicon })
  }
  if (win.kind !== 'incognito' && matches.length < 4) {
    let remaining = 2
    for (const a of store.state.archive) {
      if (a.profileId !== profileId || seenUrls.has(a.url)) continue
      if (!matchesPage(a.title, a.url)) continue
      seenUrls.add(a.url)
      matches.push({ kind: 'archive', id: `archive-${a.id}`, title: a.title || hostPortOf(a.url), subtitle: compactUrl(a.url), url: a.url, searchAlias: aliasPrefix && unicodeHostAddress(a.url), favicon: a.favicon })
      if (--remaining === 0) break
    }
  }

  return searchResults(trimmed, matches, engine, limit, aliasPrefix)
}

const downloadOwner = (ctx: Ctx): number | undefined => ctx.win?.kind === 'incognito' ? ctx.win.id : undefined
const findDownload = (ctx: Ctx, id: string) => store.downloadsFor(downloadOwner(ctx)).find((d) => d.id === id)

function nextPinnedOrder(spaceId: string, parentId: string | null): number {
  let last = 0
  for (const f of Object.values(store.state.folders)) if (f.spaceId === spaceId && f.parentId === parentId) last = Math.max(last, f.order)
  for (const t of Object.values(store.state.tabs)) if (t.spaceId === spaceId && t.location === 'pinned' && t.folderId === parentId) last = Math.max(last, t.order)
  return last + 1
}

// Check the whole selection before any side effects. In particular, a normal tab
// shares its profile ID with private tabs, and private siblings share their session.
function canTargetSelection(win: BrowserWindowController | null, name: string, payload: unknown): boolean {
  if (win?.kind === 'incognito' && /^(archive|folder|space|profile)\./.test(name)) return false
  if (!payload || typeof payload !== 'object' || name === 'tabs.menu') return true
  if (!/^(tab|tabs|split)\./.test(name) && name !== 'site.reloadMenu' && !name.startsWith('extension.')) return true
  const target = (id: unknown) => typeof id === 'string' && !!win?.canTargetTab(id)
  const { tabId, tabIds, withTabId, afterTabId } = payload as Record<string, unknown>
  return (tabId === undefined || target(tabId)) && (tabIds === undefined || Array.isArray(tabIds) && tabIds.every(target)) &&
    (withTabId === undefined || target(withTabId)) && (afterTabId === undefined || target(afterTabId))
}

// Sidebar edits use the shared row. Translate only document operations, after
// validating the sender and the original selection, for both IPC and native menus.
const pageActions = new Set<ActionName>([
  'tab.navigate', 'tab.back', 'tab.forward', 'tab.reload', 'tab.recover', 'tab.stop', 'tab.mute',
  'tab.copyUrl', 'tab.share', 'tab.captureFrame', 'tab.copyCapture', 'tab.capture', 'tab.media', 'tab.focusPane',
  'site.permissions', 'site.setPermission', 'site.devtools', 'site.toggleDevMode', 'site.reloadMenu', 'site.action', 'site.certificate',
  'extension.badges', 'extension.toolbarMenu', 'extension.menu', 'extension.activate',
  'translate.run', 'translate.revert', 'translate.menu', 'split.toolbarMenu'
])

function pageTarget(win: BrowserWindowController | null, name: string, payload: unknown): unknown {
  if (!win || !payload || typeof payload !== 'object' || !('tabId' in payload) || typeof payload.tabId !== 'string') return payload
  const id = win.pageId(payload.tabId)
  if (id === payload.tabId) return payload
  const tool = name === 'overlay.open' && 'kind' in payload && ['commandBar', 'toolbarExtensions', 'captureArea', 'siteControls', 'translate'].includes(String(payload.kind))
  return tool || pageActions.has(name as ActionName) ? { ...payload, tabId: id } : payload
}

const handlers: Handlers = {
  'state.get': (_p, ctx) => store.stateFor(ctx.sender),
  'session.recovery': (p, ctx) => startupRecovery(ctx.sender, p?.action),

  'tab.new': (p, ctx) => {
    const standaloneSettings = ctx.sender === settingsDialog?.webContents
    const win = (standaloneSettings ? windows.anyMain() : ctx.win ?? windows.focused()) ?? windows.createMain()
    const url = p.url && submittedAddress(p.url, ctx)
    if (url && p.route && !p.spaceId && !p.location && !p.background) {
      const routed = win.routeLink(url)
      if (routed) return routed.tabId
    }
    const id = win.newTab({ url, background: p.background, afterTabId: p.afterTabId, spaceId: p.spaceId, location: p.location, folderId: p.folderId, notify: p.notify })
    if ((standaloneSettings || !ctx.win) && !p.background) win.win.focus()
    return id
  },
  'tab.activate': ({ tabId, fromSidebar }, ctx) => {
    const win = requireWin(ctx)
    win.activateTab(tabId, false, fromSidebar)
  },
  'tab.close': ({ tabId }, ctx) => tabs.requestClose(tabId, 'closed', { owner: ctx.win }),
  'tab.archive': ({ tabId }, ctx) => tabs.requestClose(tabId, 'manual', { owner: ctx.win }),
  'tab.removeSaved': ({ tabId }) => tabs.removeSaved(tabId),
  'tab.navigate': ({ tabId, input }, ctx) => {
    const id = targetTab(ctx, tabId)
    const address = submittedAddress(input.trim(), ctx)
    if (id) tabs.navigate(id, address)
    else requireWin(ctx).newTab({ url: normalizeInput(address, store.state.settings.searchEngine) })
  },
  'tab.back': ({ tabId }, ctx) => {
    const id = targetTab(ctx, tabId)
    if (id) tabs.back(id)
  },
  'tab.forward': ({ tabId }, ctx) => {
    const id = targetTab(ctx, tabId)
    if (id) tabs.forward(id)
  },
  'tab.reload': ({ tabId, hard }, ctx) => {
    const id = targetTab(ctx, tabId)
    if (id) tabs.reload(id, hard)
  },
  'tab.recover': (request, ctx) => {
    if (ctx.win?.canRecoverPage(request.tabId, ctx.sender)) tabs.recover(request)
  },
  'tab.stop': ({ tabId }, ctx) => {
    const id = targetTab(ctx, tabId)
    if (id) tabs.stop(id)
  },
  'tab.mute': ({ tabId }) => tabs.toggleMute(tabId),
  'tab.pin': ({ tabId, folderId, spaceId }, ctx) => store.action(() => {
    const tab = tabs.get(tabId)
    if (!tab) return
    const win = requireWin(ctx)
    if (tab.windowScope !== null) return
    const source = selectionSpaceId(store.state, tab)
    const target = spaceId ?? source ?? win.state.activeSpaceId
    if (!store.state.spaces.some((sp) => sp.id === target && sp.profileId === tab.profileId)) return
    if (folderId && store.state.folders[folderId]?.spaceId !== target) return
    if (source && source !== target) {
      handlers['tab.move']!({ tabId, spaceId: target, location: 'pinned', folderId, index: Number.MAX_SAFE_INTEGER }, ctx)
      return
    }
    const page = tabs.get(win.pageId(tabId)) ?? tab
    const order = nextPinnedOrder(target, folderId ?? null)
    store.update((s) => {
      const t = s.tabs[tabId]
      t.location = 'pinned'
      t.spaceId = target
      t.folderId = folderId ?? null
      t.order = order
      t.savedUrl = page.url
      t.savedTitle = t.customTitle ?? page.title
      restrictSplitSelections(s, t)
    })
  }),
  'tab.unpin': ({ tabId }, ctx) => store.action(() => {
    const tab = tabs.get(tabId)
    if (!tab) return
    const win = requireWin(ctx)
    const spaceId = selectionSpaceId(store.state, tab) ?? win.state.activeSpaceId
    const first = Object.values(store.state.tabs).filter((t) => t.location === 'today' && t.spaceId === spaceId).sort((a, b) => a.order - b.order)[0]
    store.update((s) => {
      const t = s.tabs[tabId]
      t.location = 'today'
      t.spaceId = spaceId
      t.folderId = null
      t.savedUrl = null
      t.savedTitle = null
      t.order = (first?.order ?? Date.now()) - 1
      restrictSplitSelections(s, t)
    })
  }),
  'tab.favorite': ({ tabId }, ctx) => store.action(() => {
    const tab = tabs.get(tabId)
    if (!tab) return
    if (tab.windowScope !== null) return
    const page = tabs.get(requireWin(ctx).pageId(tabId)) ?? tab
    const favs = Object.values(store.state.tabs).filter((t) => t.location === 'favorite' && t.profileId === tab.profileId)
    store.update((s) => {
      const t = s.tabs[tabId]
      t.location = 'favorite'
      t.spaceId = null
      t.folderId = null
      t.order = Math.max(0, ...favs.map((f) => f.order)) + 1
      t.savedUrl = page.url
      t.savedTitle = t.customTitle ?? page.title
    })
  }),
  'tab.unfavorite': ({ tabId }, ctx) => store.action(() => {
    const win = requireWin(ctx)
    store.update((s) => {
      const t = s.tabs[tabId]
      if (!t) return
      t.spaceId = selectionSpaceId(s, t) ?? win.state.activeSpaceId
      t.location = 'pinned'
      t.order = Date.now()
      restrictSplitSelections(s, t)
    })
  }),
  'tab.reset': ({ tabId }, ctx) => {
    const tab = tabs.get(tabId)
    if (!tab?.savedUrl) return
    tabs.navigate(requireWin(ctx).pageId(tabId), tab.savedUrl)
  },
  'tab.setIcon': ({ tabId, icon }) => store.update((s) => void (s.tabs[tabId] && (s.tabs[tabId].customIcon = icon || undefined))),
  'tab.replacePin': ({ tabId }, ctx) => {
    const tab = tabs.get(tabId)
    if (!tab || tab.location === 'today') return
    const win = requireWin(ctx)
    const page = tabs.get(win.pageId(tabId)) ?? tab
    tabs.patch(tabId, { savedUrl: page.url, savedTitle: page.title }, true)
    win.toast('Pinned URL updated')
  },
  'tab.rename': ({ tabId, title }) => store.action(() => {
    tabs.patch(tabId, { customTitle: title?.trim() || null }, true)
  }),
  'tab.duplicate': ({ tabId }, ctx) => {
    const win = requireWin(ctx)
    if (tabs.get(tabId)?.windowScope !== (win.kind === 'main' ? null : win.id)) return
    const copy = tabs.duplicate(win.pageId(tabId), true)
    if (copy && copy.profileId !== win.state.profileId) win.activateTab(copy.id)
  },
  'tabs.move': ({ tabIds, ...target }, ctx) => store.action(() => {
    const ids = [...new Set(tabIds)]
    const scope = ctx.win?.kind === 'incognito' ? ctx.win.id : null
    if (!ids.length || ids.some((id) => tabs.get(id)?.windowScope !== scope) || (target.anchorId && ids.includes(target.anchorId))) return
    if (scope === null && target.spaceId && !store.state.spaces.some((sp) => sp.id === target.spaceId)) return
    if (target.folderId && store.state.folders[target.folderId]?.spaceId !== target.spaceId) return
    const move = () => ids.forEach((tabId, i) => {
      handlers['tab.move']!({ ...target, tabId, ...(i ? { anchorId: ids[i - 1], after: true } : {}) }, ctx)
    })
    // A Favorite can drag its entire split from a different Space.
    if (ctx.win?.kind === 'main' && target.spaceId && target.location !== 'favorite' && ids.some(id => store.state.tabs[id].splitId && store.state.tabs[id].spaceId !== target.spaceId)) {
      planSidebarMove(ctx.win, ids).apply(target.spaceId, move)
    } else move()
  }),
  'tab.move': ({ tabId, location, spaceId, folderId, index, anchorId, after }, ctx) => store.action(() => {
    const tab = tabs.get(tabId)
    if (!tab) return
    const win = requireWin(ctx)
    const scope = win.kind === 'incognito' ? win.id : null
    if (tab.windowScope !== scope || (scope !== null && location !== 'today')) return
    const fromSpace = selectionSpaceId(store.state, tab)
    const space = scope !== null || location === 'favorite' ? null : spaceId ?? fromSpace ?? win.state.activeSpaceId
    const folder = location === 'pinned' ? folderId ?? null : null
    const leaving = !!fromSpace && !!space && fromSpace !== space
    const destination = space ? store.state.spaces.find((sp) => sp.id === space) : null
    if ((space && !destination) || (folder && store.state.folders[folder]?.spaceId !== space)) return
    const page = tabs.get(win.pageId(tabId)) ?? tab
    const profileId = destination?.profileId ?? tab.profileId
    if (leaving || (tab.splitId && profileId !== tab.profileId)) {
      for (const w of windows.all()) w.beforeTabRemoved(tabId)
      tabs.leaveSplit(tabId)
    }
    resetForProfileMove(tab, profileId, win)
    const siblings = Object.values(store.state.tabs)
      .filter(
        (t) =>
          t.id !== tabId &&
          t.windowScope === scope &&
          t.location === location &&
          (location === 'favorite' ? t.profileId === tab.profileId : t.spaceId === space) &&
          (location === 'pinned' ? t.folderId === folder : true)
      )
      .sort((a, b) => a.order - b.order)
    const folders = location === 'pinned' ? Object.values(store.state.folders).filter((f) => f.spaceId === space && f.parentId === folder) : []
    const items = [...siblings.map((t) => ({ id: t.id, order: t.order, folder: false })), ...folders.map((f) => ({ id: f.id, order: f.order, folder: true }))].sort((a, b) => a.order - b.order)
    const anchor = anchorId ? items.findIndex((it) => it.id === anchorId) : -1
    const clamped = anchor >= 0 ? anchor + (after ? 1 : 0) : Math.max(0, Math.min(index, items.length))
    items.splice(clamped, 0, { id: tabId, order: 0, folder: false })
    store.update((s) => {
      items.forEach((it, i) => {
        if (it.folder) s.folders[it.id].order = i
        else if (s.tabs[it.id]) s.tabs[it.id].order = i
      })
      const t = s.tabs[tabId]
      const wasToday = t.location === 'today'
      t.location = location
      t.spaceId = space
      t.folderId = folder
      t.profileId = profileId
      restrictSplitSelections(s, t)
      if (leaving) for (const w of Object.values(s.windows)) if (w.activeTabBySpace[fromSpace] === tabId) w.activeTabBySpace[fromSpace] = null
      if (location !== 'today' && wasToday) {
        t.savedUrl = page.url
        t.savedTitle = t.customTitle ?? page.title
      }
      if (location === 'today') {
        t.savedUrl = null
        t.savedTitle = null
      }
    })
  }),
  'tab.moveToSpace': ({ tabId, spaceId }, ctx) => store.action(() => {
    const tab = tabs.get(tabId)
    if (tab?.windowScope !== null || tab.spaceId === spaceId) return
    const space = store.state.spaces.find((s) => s.id === spaceId)
    if (!space) return
    for (const win of windows.all()) win.beforeTabRemoved(tabId)
    tabs.leaveSplit(tabId)
    resetForProfileMove(tab, space.profileId, ctx.win)
    store.update((s) => {
      const t = s.tabs[tabId]
      if (!t) return
      t.spaceId = spaceId
      t.profileId = space.profileId
      if (t.location === 'favorite') t.location = 'pinned'
      t.folderId = null
      let first = 0
      for (const sibling of Object.values(s.tabs)) {
        if (sibling !== t && sibling.spaceId === spaceId && sibling.location === t.location && !sibling.folderId) first = Math.min(first, sibling.order)
      }
      if (t.location === 'pinned') for (const folder of Object.values(s.folders)) {
        if (folder.spaceId === spaceId && !folder.parentId) first = Math.min(first, folder.order)
      }
      t.order = first - 1
    })
  }),
  'tabs.drop': ({ profileId, splitWith, ...drop }, ctx) => {
    const win = requireWin(ctx)
    const { spaceId, location, folderId, anchorId, tabIds } = drop
    const space = store.state.spaces.find(sp => sp.id === spaceId && sp.profileId === profileId && !sp.draft)
    if (win.kind !== 'main' || !space || !Array.isArray(tabIds) || !tabIds.length || new Set(tabIds).size !== tabIds.length ||
        (location !== 'today' && location !== 'pinned') || (location === 'today' && folderId)) return false
    const rows = planSidebarMove(win, tabIds)
    const pathMatches = moveFolderTarget(spaceId, folderId)
    const base = splitWith ? tabs.get(splitWith) : undefined
    const baseMatches = base && tabs.sidebarTarget(base)
    const valid = () => {
      if (!rows.valid() || !pathMatches()) return false
      if (splitWith && (!base || !baseMatches?.() || base.location !== location || base.folderId !== folderId || !win.canDropIntoSplit(base, tabIds, space))) return false
      if (!anchorId) return true
      if (tabIds.includes(anchorId)) return false
      const folder = store.state.folders[anchorId]
      const tab = tabs.get(anchorId)
      return folder ? location === 'pinned' && folder.spaceId === spaceId && folder.parentId === folderId
        : tab?.windowScope === null && tab.location === location && tab.spaceId === spaceId && tab.folderId === folderId
    }
    if (!valid()) return false
    return withProfileMove(win, tabIds, spaceId, prompted => {
      if (prompted && !valid()) return false
      store.action(() => {
        handlers['tabs.move']!(drop, ctx)
        if (base) win.joinDroppedTabs(base, tabIds, space, drop.after ? 'end' : 'start')
      })
      return true
    })
  },
  'tab.answerMove': ({ requestId, ok, dontAsk }, ctx) => {
    if (ctx.win?.showingRequest('moveTab', requestId, ctx.sender)) answerProfileMove(ctx.win, requestId, ok === true, dontAsk === true)
  },
  'tab.menu': ({ tabId }, ctx) => runCommand(requireWin(ctx), 'menu.tab', tabId),
  'tabs.menu': ({ tabIds }, ctx) => runCommand(requireWin(ctx), 'menu.tabs', tabIds),
  'tab.clearToday': ({ spaceId }, ctx) => {
    const win = requireWin(ctx)
    const list = win.kind === 'main' ? Object.values(store.state.tabs).filter((t) => t.spaceId === spaceId && t.location === 'today' && t.windowScope === null) : []
    return tabs.requestCloseMany(list.map((t) => t.id), win)
  },
  'tab.reopenClosed': (_p, ctx) => {
    const win = requireWin(ctx)
    if (win.kind !== 'main') return
    const tab = tabs.reopenClosed(win.state.profileId)
    if (tab) win.activateTab(tab.id)
  },
  'tab.copyUrl': ({ tabId }, ctx) => {
    const id = targetTab(ctx, tabId)
    if (id) tabs.copyUrl(id, false, requireWin(ctx))
  },
  'tab.share': ({ tabId, anchor }, ctx) => shareTab(requireWin(ctx), tabId, anchor),
  'toast.share': ({ shareId, anchor }, ctx) => {
    const win = requireWin(ctx)
    const url = win.copiedLink(shareId, ctx.sender)
    const bounds = win.hudView('toast')?.getBounds()
    if (url && bounds) shareLink(win, url, { ...anchor, x: anchor.x + bounds.x, y: anchor.y + bounds.y })
  },
  'tab.captureFrame': async ({ tabId, overlayId }, { win, sender }) => {
    const view = tabs.view(tabId)
    if (!view || !win?.showingPageTool('captureArea', tabId, overlayId, sender)) return null
    const rect = view.getBounds()
    const image = await view.webContents.capturePage()
    if (image.isEmpty() || !win.showingPageTool('captureArea', tabId, overlayId, sender) || tabs.view(tabId) !== view) return null
    return { rect, png: image.toPNG({ scaleFactor: Math.max(...image.getScaleFactors()) }) }
  },
  'tab.copyCapture': ({ tabId, overlayId, png }, { win, sender }) => {
    if (win?.showingPageTool('captureArea', tabId, overlayId, sender)) return copyCapture(tabId, png)
  },
  'tab.capture': ({ tabId, fullPage }, { win, sender }) => {
    if (win?.focusedTabId() === tabId && win.ownsUi(sender)) return captureTab(tabId, fullPage)
  },
  'tab.media': ({ tabId, command }) => tabs.mediaCommand(tabId, command),
  'pip.command': ({ command, value }, ctx) => pip.command(ctx.sender, command, value),
  'pip.drag': ({ phase }, ctx) => pip.drag(ctx.sender, phase),
  'pip.resize': ({ phase, edge }, ctx) => pip.resize(ctx.sender, phase, edge),
  'pip.scale': ({ factor }, ctx) => pip.scale(ctx.sender, factor),
  'pip.state': (_p, ctx) => pip.currentState(ctx.sender),
  'tab.focusPane': ({ tabId }, ctx) => {
    const win = requireWin(ctx)
    win.onPaneFocused(tabId)
    // New Tab keeps the keyboard. A targeted editor returns it when the pane change dismisses it.
    if (win.overlayKind() !== 'commandBar' && win.focusedTabId() === tabId) win.focusActiveTab()
  },
  'tab.undo': (_p, ctx) => stepTabs(requireWin(ctx)),
  'tab.redo': (_p, ctx) => stepTabs(requireWin(ctx), true),

  'sidebar.move': async ({ ids, spaceId, parentId, anchorId, after }, ctx) => {
    const win = requireWin(ctx)
    if (win.kind !== 'main' || !Array.isArray(ids) || !ids.length) return false
    const selected = new Set(ids)
    const plan = () => {
      const s = store.state
      const destination = s.spaces.find(sp => sp.id === spaceId && !sp.draft)
      if (!destination || (parentId !== null && s.folders[parentId]?.spaceId !== spaceId)) return
      if (anchorId !== undefined) {
        const folder = s.folders[anchorId]
        const tab = s.tabs[anchorId]
        if (selected.has(anchorId)) return
        if (folder ? folder.spaceId !== spaceId || folder.parentId !== parentId
          : tab?.windowScope !== null || tab.location !== 'pinned' || tab.spaceId !== spaceId || tab.folderId !== parentId) return
      }
      const tree = new Set<string>()
      for (const id of selected) {
        if (typeof id !== 'string') return
        if (!Object.hasOwn(s.folders, id)) {
          if (s.tabs[id]?.windowScope !== null) return
        } else if (!tree.has(id)) {
          for (const child of folderTree(id)) tree.add(child)
        }
      }
      if (parentId && tree.has(parentId)) return
      // A selected descendant already travels with its parent. Keep it in place inside the subtree.
      const roots = [...selected].filter(id => {
        const parent = s.folders[id]?.parentId ?? s.tabs[id]?.folderId
        return !parent || !tree.has(parent)
      })
      const tabIds = Object.values(s.tabs).filter(t => selected.has(t.id) || (t.folderId && tree.has(t.folderId))).map(t => t.id)
      const structure = JSON.stringify([...tree].map(id => [id, s.folders[id].spaceId, s.folders[id].parentId]))
      return { roots, tabIds, structure, profileId: destination.profileId }
    }
    const move = plan()
    if (!move || !move.roots.length) return false
    const pages = planSidebarMove(win, move.tabIds)
    const pathMatches = moveFolderTarget(spaceId, parentId)
    return withProfileMove(win, move.tabIds, spaceId, prompted => {
      // The sheet may stay open while another window edits the same tree.
      const current = prompted ? plan() : move
      if (!pathMatches() || !current || current.profileId !== move.profileId || current.structure !== move.structure || current.roots.length !== move.roots.length ||
        current.roots.some((id, i) => id !== move.roots[i]) || current.tabIds.length !== move.tabIds.length ||
        current.tabIds.some((id, i) => id !== move.tabIds[i])) return false
      return pages.apply(spaceId, () => {
        move.roots.forEach((id, i) => {
          const target = { spaceId, index: Number.MAX_SAFE_INTEGER, anchorId: i ? move.roots[i - 1] : anchorId, after: i ? true : after }
          if (store.state.folders[id]) handlers['folder.move']!({ ...target, folderId: id, parentId }, ctx)
          else handlers['tab.move']!({ ...target, tabId: id, location: 'pinned', folderId: parentId }, ctx)
        })
      })
    })
  },

  'folder.new': ({ spaceId, parentId = null, name, tabIds }, ctx) => store.action(() => {
    const space = store.state.spaces.find((sp) => sp.id === spaceId)
    if (!space || (parentId && store.state.folders[parentId]?.spaceId !== spaceId)) return ''
    const members = [...new Set(tabIds)]
    for (const tabId of members) {
      const tab = tabs.get(tabId)
      if (!tab || tab.windowScope !== null || tab.profileId !== space.profileId || (selectionSpaceId(store.state, tab) ?? spaceId) !== spaceId) return ''
    }
    const id = uid()
    store.update((s) => {
      space.pinnedOpen = true
      for (let parent = parentId; parent; parent = s.folders[parent].parentId) s.folders[parent].open = true
      s.folders[id] = {
        id,
        spaceId,
        parentId,
        name: name?.trim() || 'New Folder',
        open: true,
        order: nextPinnedOrder(spaceId, parentId)
      }
      members.forEach((tid, i) => {
        const t = s.tabs[tid]
        if (!t) return
        const page = s.tabs[ctx.win?.pageId(tid) ?? tid] ?? t
        t.location = 'pinned'
        t.spaceId = spaceId
        t.folderId = id
        t.order = i
        t.savedUrl = t.savedUrl ?? page.url
        t.savedTitle = t.savedTitle ?? t.customTitle ?? page.title
        restrictSplitSelections(s, t)
      })
    })
    return id
  }),
  'sidebar.editing': (edit, ctx) => requireWin(ctx).setSidebarEditing(ctx.sender, edit),
  'folder.setIcon': ({ folderId, icon }) => {
    const folder = store.state.folders[folderId]
    if (folder && folder.customIcon !== (icon || undefined)) store.action(() => store.update(() => { folder.customIcon = icon || undefined }))
  },
  'folder.rename': ({ folderId, name }) => {
    const folder = store.state.folders[folderId]
    const value = name.trim()
    if (!folder || !value || value === folder.name) return
    store.action(() => store.update(() => { folder.name = value }))
  },
  'folder.toggle': ({ folderId, open }, ctx) => store.update((s) => {
    const folder = s.folders[folderId]
    if (!folder) return
    const win = ctx.win?.state
    if (win && !folder.open && open === undefined) {
      const active = win.activeTabBySpace[folder.spaceId]
      const shown = folderPreviews(s, win, folder.spaceId)
      // First tuck away any other surfaced rows. A separate click opens the full folder.
      if (Object.keys(shown).some(id => shown[id] === folderId && id !== active)) open = false
    }
    for (const w of Object.values(s.windows)) {
      if (!w.folderPreviews || (!folder.open && open === false && w !== win)) continue
      for (const id of Object.keys(w.folderPreviews)) if (w.folderPreviews[id] === folderId) delete w.folderPreviews[id]
    }
    folder.open = open ?? !folder.open
  }),
  'folder.delete': ({ folderId }, ctx) => store.action(() => {
    if (!store.state.folders[folderId]) return
    const ids = folderTree(folderId)
    const removing = new Set(Object.values(store.state.tabs).filter((t) => t.folderId && ids.has(t.folderId)).map((t) => t.id))
    const atRisk = [...removing].some(id => tabs.documentIds(id).some(pageId => {
      const state = tabs.liveState(pageId)
      return state?.formEdited || state?.sharing || state?.capturing
    }))
    if (atRisk && dialog.showMessageBoxSync(requireWin(ctx).win as BrowserWindow, {
      type: 'warning', message: 'Delete this folder and its tabs?', detail: 'Unsaved changes may be lost and active media sessions will end.',
      buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0
    }) !== 1) return
    for (const win of windows.all()) {
      const active = win.activeTabId()
      if (active && removing.has(active)) win.beforeTabRemoved(active, removing)
    }
    removeFolderTree(folderId)
  }),
  'folder.move': ({ folderId, parentId, spaceId, index, anchorId, after }, ctx) => store.action(() => {
    const folder = store.state.folders[folderId]
    if (!folder || anchorId === folderId) return
    const subtree = folderTree(folderId)
    if (parentId && (!store.state.folders[parentId] || subtree.has(parentId))) return
    const oldSpace = folder.spaceId
    const target = (parentId ? store.state.folders[parentId]?.spaceId : spaceId) ?? folder.spaceId
    const space = store.state.spaces.find((sp) => sp.id === target)
    if (!space || (spaceId && target !== spaceId)) return
    const moving = target !== folder.spaceId ? Object.values(store.state.tabs).filter((t) => t.location === 'pinned' && t.folderId && subtree.has(t.folderId)) : []
    const removing = new Set(moving.map((t) => t.id))
    for (const t of moving) {
      for (const w of windows.all()) w.beforeTabRemoved(t.id, removing)
      if (t.splitId && store.state.splits[t.splitId]?.tabIds.some(id => !removing.has(id))) tabs.leaveSplit(t.id)
      resetForProfileMove(t, space.profileId, ctx.win)
    }
    const items = [
      ...Object.values(store.state.folders).filter((f) => f.spaceId === target && f.parentId === parentId && f.id !== folderId).map((f) => ({ id: f.id, order: f.order, folder: true })),
      ...Object.values(store.state.tabs).filter((t) => t.spaceId === target && t.location === 'pinned' && t.folderId === parentId).map((t) => ({ id: t.id, order: t.order, folder: false }))
    ].sort((a, b) => a.order - b.order)
    const anchor = anchorId ? items.findIndex((it) => it.id === anchorId) : -1
    items.splice(anchor >= 0 ? anchor + (after ? 1 : 0) : Math.max(0, Math.min(index, items.length)), 0, { id: folderId, order: 0, folder: true })
    store.update((s) => {
      for (const id of subtree) s.folders[id].spaceId = target
      for (const { id } of moving) {
        s.tabs[id].spaceId = target
        s.tabs[id].profileId = space.profileId
        for (const w of Object.values(s.windows)) if (w.activeTabBySpace[oldSpace] === id) w.activeTabBySpace[oldSpace] = null
      }
      s.folders[folderId].parentId = parentId
      items.forEach((it, i) => {
        if (it.folder) s.folders[it.id].order = i
        else s.tabs[it.id].order = i
      })
    })
  }),
  'folder.menu': ({ folderId }, ctx) => runCommand(requireWin(ctx), 'menu.folder', folderId),

  'space.new': ({ name, icon, theme, profileId }, ctx) => {
    const id = uid()
    const win = requireWin(ctx)
    if (profileId && !store.state.profiles.some((p) => p.id === profileId)) throw new Error('Unknown profile')
    store.update((s) => {
      s.spaces.push({ id, name: name || 'New Space', icon: icon || '●', profileId: profileId ?? win.state.profileId, theme: theme ?? { ...DEFAULT_THEME } })
    })
    win.activateSpace(id)
    return id
  },
  'space.togglePinned': ({ spaceId, open }) =>
    store.update((s) => {
      const sp = s.spaces.find((x) => x.id === spaceId)
      if (!sp) return
      sp.pinnedOpen = open ?? sp.pinnedOpen === false
    }),
  'space.preview': (payload, ctx) => {
    const win = requireWin(ctx)
    if (!win.shell.webContents.isDestroyed()) win.shell.webContents.send('themePreview', payload)
  },
  'space.update': ({ spaceId, ...fields }) => {
    const previousProfile = store.state.spaces.find((s) => s.id === spaceId)?.profileId
    if (!previousProfile || (fields.profileId && !store.state.profiles.some((p) => p.id === fields.profileId))) return
    store.update((s) => {
      const sp = s.spaces.find((x) => x.id === spaceId)
      if (!sp) return
      if (fields.name !== undefined) sp.name = fields.name
      if (fields.icon !== undefined) sp.icon = fields.icon
      if (fields.theme) sp.theme = fields.theme
      if (fields.profileId) sp.profileId = fields.profileId
      if (fields.pinnedOpen !== undefined) sp.pinnedOpen = fields.pinnedOpen
      if (fields.askProfile === false) delete sp.askProfile
      if (fields.draft === false) {
        delete sp.draft
        delete sp.returnTo
        delete sp.askProfile
      }
    })
    if (fields.theme) tabs.syncAllThemeData(spaceId)
    if (fields.profileId && fields.profileId !== previousProfile) {
      // Old undo entries belong to a different profile and cannot restore into this Space.
      store.clearUndo()
      for (const t of Object.values(store.state.tabs)) {
        if (t.spaceId !== spaceId || t.location === 'favorite') continue
        if (t.splitId && store.state.splits[t.splitId]?.tabIds.some((id) => tabs.get(id)?.spaceId !== spaceId)) tabs.leaveSplit(t.id)
        tabs.resetSession(t.id)
        tabs.patch(t.id, { profileId: fields.profileId }, true)
      }
      for (const w of windows.all()) {
        const id = w.state.activeTabBySpace[spaceId]
        if (id && tabs.get(id)?.profileId !== fields.profileId) w.state.activeTabBySpace[spaceId] = null
        if (w.state.activeSpaceId !== spaceId) continue
        w.activateSpace(spaceId)
        for (const shown of w.shownTabIds()) if (tabs.get(shown)?.profileId === fields.profileId) {
          tabs.ensureView(shown)
          w.restorePageView(shown)
        }
      }
    }
  },
  'space.delete': ({ spaceId }) => {
    const fallback = store.state.spaces.find((s) => s.id !== spaceId && !s.draft)
    if (!fallback) return
    const space = store.state.spaces.find(s => s.id === spaceId)
    if (!space) return
    if (!space.draft) {
      store.captureSpace(spaceId)
      store.clearUndo()
    }
    for (const w of windows.all()) if (w.state.activeSpaceId === spaceId) w.activateSpace(fallback.id)
    for (const t of Object.values(store.state.tabs)) if (t.spaceId === spaceId && t.location !== 'favorite') tabs.resetSession(t.id)
    store.update((s) => {
      s.spaces = s.spaces.filter((x) => x.id !== spaceId)
      for (const t of Object.values(s.tabs)) if (t.spaceId === spaceId && t.location !== 'favorite') delete s.tabs[t.id]
      for (const f of Object.values(s.folders)) if (f.spaceId === spaceId) delete s.folders[f.id]
      repairReferences(s)
    })
  },
  'space.cancelDraft': ({ spaceId }, ctx) => {
    const space = store.state.spaces.find((s) => s.id === spaceId)
    if (!space?.draft) return
    const back = store.state.spaces.find((s) => s.id === space.returnTo && s.id !== spaceId)
    if (back) requireWin(ctx).activateSpace(back.id)
    handlers['space.delete']!({ spaceId }, ctx)
  },
  'space.profileMenu': ({ spaceId, anchor }, ctx) => {
    const win = requireWin(ctx)
    spaceProfileMenu(win, spaceId, win.windowAnchor(anchor, ctx.sender))
  },
  'space.activate': ({ spaceId, source, slideRemaining }, ctx) => {
    const win = requireWin(ctx)
    win.activateSpace(spaceId, source, slideRemaining)
    return win.state.activeSpaceId === spaceId ? win.state.spaceRevision ?? 0 : null
  },
  'space.next': (_p, ctx) => requireWin(ctx).cycleSpace(1),
  'space.previous': (_p, ctx) => requireWin(ctx).cycleSpace(-1),
  'space.reorder': ({ spaceId, index }) =>
    store.update((s) => {
      const i = s.spaces.findIndex((x) => x.id === spaceId)
      if (i < 0) return
      const [sp] = s.spaces.splice(i, 1)
      s.spaces.splice(Math.max(0, Math.min(index, s.spaces.length)), 0, sp)
    }),
  'space.menu': ({ spaceId, anchor }, ctx) => {
    const win = requireWin(ctx)
    runCommand(win, 'menu.space', { spaceId, anchor: anchor && win.windowAnchor(anchor, ctx.sender) })
  },

  'profile.new': ({ name }) => {
    const id = uid()
    store.update((s) => s.profiles.push({ id, name: name || 'New Profile', partition: `persist:profile-${id}`, blockedPermissions: [], allowPopups: false }))
    profileSession(id)
    rebuildMenu()
    return id
  },
  'profile.rename': ({ profileId, name, previousName }) => {
    const profile = store.state.profiles.find(p => p.id === profileId)
    if (!profile || (previousName !== undefined && previousName !== profile.name)) return false
    if (profile.name !== name) store.update(() => { profile.name = name })
  },
  'profile.setArchiveAfter': ({ profileId, archiveAfter }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent() || !isArchiveAfter(archiveAfter)) return
    const profile = store.state.profiles.find(p => p.id === profileId)
    if (profile && profile.archiveAfter !== archiveAfter) store.update(() => { profile.archiveAfter = archiveAfter })
  },
  'profile.delete': async ({ profileId }, ctx) => {
    const ready = () => {
      const profile = store.state.profiles.find(p => p.id === profileId)
      if (!profile || profile === store.state.profiles[0] || ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return 'unavailable'
      if (Object.values(store.state.windows).some(w => w.kind === 'incognito' && w.profileId === profileId)) return 'incognito'
      if (!canDeleteProfile(profile, store.state.profiles)) return 'storage'
      if (store.state.downloads.some(d => d.profileId === profileId && (d.state === 'progressing' || d.state === 'paused' || d.canResume || downloadItem(d.id)))) return 'downloads'
      try {
        return hasProfilePasskeys(profileId) ? 'passkeys' : 'ready'
      } catch {
        return 'vault'
      }
    }
    let state: ReturnType<typeof ready> = ready()
    try {
      if (state === 'ready') await removeProfileAutofill(profileId)
    } catch {
      return 'vault'
    }
    // Autofill waits for its turn. Everything from here to the deletion happens at once.
    if (state === 'ready') state = ready()
    if (state === 'unavailable') return
    if (state !== 'ready') return state
    cancelProfilePasskeys(profileId)
    const fallback = store.state.profiles[0].id
    for (const sp of store.state.spaces.filter((s) => s.profileId === profileId)) handlers['space.update']!({ spaceId: sp.id, profileId: fallback }, { sender: null as never, win: null })
    for (const w of windows.all()) {
      if (w.state.profileId !== profileId) continue
      if (w.kind === 'little') w.closeNow()
      else w.state.profileId = fallback
    }
    for (const t of Object.values(store.state.tabs)) {
      if (t.profileId !== profileId) continue
      if (t.windowScope === null) tabs.resetSession(t.id)
      t.profileId = fallback
    }
    store.clearUndo()
    store.update((s) => {
      s.profiles = s.profiles.filter((p) => p.id !== profileId)
      s.archive = s.archive.filter((a) => a.profileId !== profileId)
      s.downloads = s.downloads.filter(d => d.profileId !== profileId)
      delete s.extensions[profileId]
      delete s.settings.defaultExtensionsInstalled?.[profileId]
    })
    const target = releaseProfileSession(profileId)
    dropProfileHistory(profileId)
    rebuildMenu()
    try {
      store.commitProfileDeletion(profileId)
      if (target) {
        for (const popup of BrowserWindow.getAllWindows()) if (popup.webContents.session === target) popup.destroy()
        forgetLocalStorage(target)
        releaseSiteAppearance(target)
        forgetStorageInteraction(target)
      }
      await Promise.all([
        removeProfileFiles(profileId, store.state.profiles, false),
        target?.closeAllConnections(), target?.clearStorageData(), target?.clearCache(), target?.clearAuthCache()
      ])
    } catch {
      return 'cleanup'
    }
  },

  'split.addMany': ({ tabId, tabIds, direction, position }, ctx) => store.action(() => {
    const win = requireWin(ctx)
    const base = tabs.get(tabId)
    if ((direction !== 'row' && direction !== 'column') || (position !== 'start' && position !== 'end')) return
    if (!base || !Array.isArray(tabIds) || !tabIds.length || tabId === win.state?.peekTabId || !win.canAddSplit(tabId, tabIds)) return
    if (base.location !== 'favorite') handlers['tabs.move']!({ tabIds, location: base.location, spaceId: base.spaceId, folderId: base.folderId, index: 0, anchorId: tabId, after: position === 'end' }, ctx)
    for (const id of position === 'start' ? tabIds.slice().reverse() : tabIds) win.addSplit({ tabId, withTabId: id, direction, position })
  }),
  'split.add': (p, ctx) => requireWin(ctx).addSplit(p),
  'split.remove': ({ tabId }, ctx) => store.action(() => {
    const splitId = tabs.get(tabId)?.splitId
    if (!splitId || !requireWin(ctx).canEditSplit(splitId)) return
    tabs.leaveSplit(tabId)
    requireWin(ctx).activateTab(tabId)
  }),
  'split.resize': ({ splitId, sizes }, ctx) => {
    if (!requireWin(ctx).canEditSplit(splitId) || !Array.isArray(sizes) || sizes.length !== store.state.splits[splitId].tabIds.length || sizes.some(n => !Number.isFinite(n) || n <= 0)) return
    if (Math.abs(sizes.reduce((sum, n) => sum + n, 0) - 1) > 1e-6) return
    store.update((s) => (s.splits[splitId].sizes = sizes))
  },
  'split.expand': ({ tabId }, ctx) => requireWin(ctx).expandSplit(tabId),
  'split.toolbarMenu': ({ tabId }, ctx) => splitToolbarMenu(requireWin(ctx), tabId),
  'split.menu': ({ splitId }, ctx) => {
    const win = requireWin(ctx)
    if (win.canEditSplit(splitId)) runCommand(win, 'menu.split', splitId)
  },
  'split.rename': ({ splitId, title }, ctx) => {
    if (requireWin(ctx).canEditSplit(splitId)) store.update((s) => (s.splits[splitId].title = title.trim() || undefined))
  },
  'split.setDirection': ({ splitId, direction }, ctx) => {
    if ((direction === 'row' || direction === 'column') && requireWin(ctx).canEditSplit(splitId)) store.update((s) => (s.splits[splitId].direction = direction))
  },

  'peek.open': ({ url }, ctx) => requireWin(ctx).openPeek(submittedAddress(normalizeInput(url, store.state.settings.searchEngine), ctx)),
  'peek.expand': (_p, ctx) => {
    if (ctx.win?.shell.webContents === ctx.sender) ctx.win.expandPeek()
  },
  'peek.close': (_p, ctx) => {
    if (ctx.win?.shell.webContents === ctx.sender && ctx.win.overlayKind() === 'peek') ctx.win.closeOverlay()
  },
  'peek.frame': ({ tabId, rect }, ctx) => requireWin(ctx).peekFrame(tabId, rect),
  'peek.dismiss': ({ tabId, reduced }, ctx) => requireWin(ctx).finishPeekExit(tabId, reduced),
  'peek.control': ({ tabId, overlayId, action }, ctx) => {
    const win = requireWin(ctx)
    if (!win.showingPeek(ctx.sender, tabId, overlayId)) return
    if (action === 'close') win.closeOverlay()
    else if (action === 'expand' || action === 'split') win.expandPeek(action === 'split' ? 'split' : 'tab')
  },
  'peek.slot': ({ tabId, rect }, ctx) => requireWin(ctx).setPeekRect(tabId, rect),

  'layout.slots': ({ slots }, ctx) => requireWin(ctx).applySlots(slots),
  'layout.freeze': (p, ctx) => requireWin(ctx).freeze(!!p?.hold),
  'layout.hideViews': (_p, ctx) => requireWin(ctx).hideViews(),
  'layout.unfreeze': ({ slots }, ctx) => requireWin(ctx).unfreeze(slots),
  'layout.edgeHover': (_p, ctx) => requireWin(ctx).edgeHover(),

  'sidebar.toggle': (_p, ctx) => requireWin(ctx).toggleSidebar(),
  'sidebar.scrollPosition': (position, ctx) => requireWin(ctx).syncSidebarScroll(ctx.sender, position),
  'sidebar.slidePosition': (sample, ctx) => requireWin(ctx).syncSidebarSlide(ctx.sender, sample),
  'sidebar.pendingPaint': (sample, ctx) => requireWin(ctx).setPendingSidebarPaint(ctx.sender, sample),
  'sidebar.setWidth': ({ width }) => {
    store.update((s) => (s.settings.sidebarWidth = Math.round(Math.max(180, Math.min(420, width)))))
    for (const w of windows.all()) w.updateSidebarGeometry()
  },

  'overlay.open': (state, ctx) => requireWin(ctx).openOverlay(state, ctx.sender),
  'overlay.reloadAddress': ({ overlayId }, ctx) => requireWin(ctx).reloadAddress(ctx.sender, overlayId),
  'overlay.commandDraft': (draft, ctx) => requireWin(ctx).setCommandDraft(ctx.sender, draft),
  'overlay.choose': (choice, ctx) => {
    const win = requireWin(ctx)
    const bar = win.currentCommandBar(ctx.sender, choice)
    if (!bar) return
    const preview = !!bar.peekBehind
    if (choice.kind === 'calculate') {
      win.closeOverlay()
      return runCommand(win, 'calculator.copy', choice.expression)
    }
    if (choice.kind === 'action') {
      // Rebuild the offered actions with the current window's local document.
      // A delayed toggle must not reverse a change already made elsewhere.
      const app = store.stateFor(ctx.sender)
      const page = win.focusedTabId()
      const tab = page ? app.tabs[tabs.rowId(page)] : undefined
      const context = { app, win: win.state, tab, fullscreen: win.win.isFullScreen() }
      const entry = barEntries(context).find(item => item.id === choice.actionId)
      if (!entry || barTarget(context, entry) !== choice.target) return
      const { intent } = entry
      win.closeOverlay(preview && 'url' in intent)
      if ('command' in intent) return runCommand(win, intent.command, intent.arg)
      if ('url' in intent) win.newTab({ url: intent.url })
      else if ('pinnedOpen' in intent) handlers['space.togglePinned']!({ spaceId: choice.spaceId, open: intent.pinnedOpen }, ctx)
      else if (page) activateExtension(win, page, intent.extensionId, { x: Math.round(win.win.getContentBounds().width / 2), y: 40, width: 0, height: 0 })
      return
    }
    if ('tabId' in choice) {
      const tab = tabs.get(choice.tabId)
      if (!tab || !searchableTab(tab, win.state) || !win.canTargetTab(tab.id)) return
      // Modified Return copies the same window-local page that plain Return selects.
      const page = tabs.get(win.pageId(tab.id))
      if (!page || shownUrl(page) !== choice.url || selectionSpaceId(store.state, tab) !== choice.destination) return
      if (choice.kind === 'select') {
        win.closeOverlay(preview)
        win.activateTab(tab.id)
        return
      }
    }
    if (choice.provider !== undefined && !currentProvider(choice.provider)) return
    if (typeof choice.url !== 'string' || !choice.url) return
    if (isExternalAddress(choice.url)) return requestExternalAddress(win, choice.url)
    const url = submittedAddress(choice.url, ctx)
    if (choice.kind === 'little') {
      if (win.kind === 'incognito') return
      win.closeOverlay()
      windows.createLittle({ url, profileId: win.state.profileId })
      return
    }
    if (choice.kind === 'peek') return win.openPeek(normalizeInput(url, store.state.settings.searchEngine))
    if (choice.kind !== 'open' && choice.kind !== 'new' && choice.kind !== 'split') return
    const base = preview ? win.activeTabId() : win.focusedTabId()
    if (choice.kind === 'split') {
      if (win.kind === 'little' || (preview && !base)) return
      if (base && !win.canAddSplit(tabs.rowId(base), [], true)) return
    }
    win.closeOverlay(preview)
    if (choice.kind === 'split' && base) win.openInSplit(win.pageId(base), url)
    else if (choice.kind === 'open' && !preview && bar.mode === 'current' && bar.tabId) tabs.navigate(bar.tabId, url)
    else if (!choice.route || !win.routeLink(url)) win.newTab({ url })
  },
  'overlay.scrollBehind': (wheel, ctx) => requireWin(ctx).scrollBehindOverlay(ctx.sender, wheel),
  'overlay.pickSidebar': (point, ctx) => requireWin(ctx).pickSidebar(ctx.sender, point),
  'overlay.close': (_p, ctx) => requireWin(ctx).closeOverlay(),
  'overlay.sidebarPointerDown': ({ overlayId }, ctx) => ctx.win?.sidebarPointerDown(ctx.sender, overlayId),
  'overlay.dismissRequest': ({ requestId }, ctx) => ctx.win?.dismissRequest(requestId, ctx.sender),
  'hud.ready': ({ hud }, ctx) => ctx.win?.hudReady(hud, ctx.sender),
  'sidebar.libraryWidth': ({ width }, ctx) => requireWin(ctx).setLibraryWidth(width),
  'sidebar.resizing': ({ active }, ctx) => requireWin(ctx).setSidebarResizing(active),

  'search.removeHistory': ({ id, url, context }, ctx) => {
    const win = requireWin(ctx)
    if (win.kind === 'incognito' || !context || !win.currentCommandBar(ctx.sender, context)) return
    const { profileId } = context
    if (!Number.isSafeInteger(id) || typeof url !== 'string' || !url) return
    profileHistory(profileId).deleteHistory({ id, url })
    forgetStorageInteraction(profileSession(profileId))
  },
  'search.query': async ({ text, limit, context, searchEngine, tabsOnly }, ctx) => {
    const win = requireWin(ctx)
    // Shell callers can search directly. Picker edits must still belong to the
    // visible profile both when a worker read starts and when it returns.
    if (!context) return ctx.sender === win.shell.webContents ? search(text, ctx, limit) : []
    const current = () => win.currentCommandBar(ctx.sender, context) && currentProvider(searchEngine)
    if (!current()) return []
    const results = await search(text, ctx, limit, tabsOnly)
    return current() ? results : []
  },
  'search.suggest': async ({ text, context, searchEngine, searchSuggestions }, ctx) => {
    const win = requireWin(ctx)
    const current = () => {
      const settings = store.state.settings
      if (localSearchShortcut(text, settings.siteSearches) || localFolderPath(store.state, text)) return false
      if (!context) return ctx.sender === win.shell.webContents
      return win.currentCommandBar(ctx.sender, context) && currentProvider(searchEngine) && settings.searchSuggestions === searchSuggestions
    }
    if (!current()) return []
    const terms = await fetchSuggestions(text.trim(), win)
    return current() ? terms : []
  },
  'search.site': async ({ site, text, context }, ctx) => {
    const win = requireWin(ctx)
    const current = () => context && win.currentCommandBar(ctx.sender, context) && currentProvider(site)
    if (win.kind === 'incognito' || !current()) return []
    const terms = await profileHistory(context.profileId).siteSearchTerms(site.url, text)
    return current() ? terms : []
  },
  'command.run': ({ id, arg }, ctx) => {
    if (ctx.sender === settingsDialog?.webContents && id === 'library.downloads') {
      if (!ctx.win) {
        // The shell subscribes after did-finish-load. Supply its initial panel with the window.
        windows.createMain({ library: 'downloads', sidebarCollapsed: false })
        return
      }
      ctx.win.reveal('tab')
    }
    return runCommand(requireWin(ctx), id, arg)
  },

  'find.start': ({ text, forward, findNext }, ctx) => requireWin(ctx).find(text, forward, findNext),
  'find.stop': (_p, ctx) => requireWin(ctx).setFindOpen(false),

  'history.list': (p, ctx) => ctx.win?.kind === 'incognito' ? [] : profileHistory(profileOf(ctx)).listHistory(p),
  'history.delete': (p, ctx) => {
    if (ctx.win?.kind === 'incognito') return
    const profile = profileOf(ctx)
    forgetStorageInteraction(profileSession(profile))
    return profileHistory(profile).deleteHistory(p)
  },
  'archive.restore': ({ id }, ctx) => {
    const entry = store.state.archive.find((a) => a.id === id)
    if (!entry || entry.profileId !== profileOf(ctx)) return
    if (ctx.win?.kind === 'incognito') return
    const owner = ctx.win?.kind === 'main' ? ctx.win : windows.anyMain()
    if (owner?.routeLink(entry.url, { archive: entry })) {
      store.removeArchived(a => a.id === entry.id)
      return
    }
    if (entry.reason === 'little') {
      windows.createLittle({ url: entry.url, profileId: entry.profileId })
      store.removeArchived((a) => a.id === entry.id)
      return
    }
    const win = ctx.win?.kind === 'main' ? ctx.win : windows.anyMain()
    if (!win) return
    const tab = tabs.restoreArchived(entry)
    if (tab) win.activateTab(tab.id)
  },
  'archive.delete': ({ id, all }, ctx) => {
    const profileId = profileOf(ctx)
    if (ctx.win?.kind === 'incognito') return
    if (all) store.forgetSidebar(profileId)
    else {
      const entry = store.state.archive.find(a => a.id === id && a.profileId === profileId)
      if (entry) store.forgetSidebar(profileId, new Set([entry.url]))
    }
    store.removeArchived((a) => a.profileId === profileId && (!!all || a.id === id))
    store.retireBackup()
  },

  'download.thumbnail': async ({ id }, ctx) => {
    const { sender, win } = ctx
    const frame = sender.mainFrame
    if (!win || (sender !== win.shell.webContents && new URL(frame.url).hostname !== 'library')) return null
    const file = findDownload(ctx, id)
    if (!file || file.state !== 'completed') return null
    const current = (): boolean => !sender.isDestroyed() && !frame.detached && sender.mainFrame === frame && windows.forContents(sender) === win &&
      findDownload(ctx, id) === file && (win.kind === 'incognito' || (file.profileId ?? 'default') === profileOf(ctx))
    if (!current()) return null
    const thumbnail = await downloadThumbnail(file)
    return current() ? thumbnail : null
  },
  'download.open': async ({ id }, ctx) => {
    const d = findDownload(ctx, id)
    const { sender, win } = ctx
    if (!win || d?.state !== 'completed') return
    const frame = sender.mainFrame
    const source = frame.url
    if (!win.ownsUi(sender) && new URL(source).hostname !== 'library') return
    const path = d.savePath
    const current = (): boolean => !win.win.isDestroyed() && !sender.isDestroyed() && !sender.isCrashed() && !frame.isDestroyed() && !frame.detached &&
      sender.mainFrame === frame && frame.url === source && windows.forContents(sender) === win &&
      findDownload(ctx, id) === d && d.state === 'completed' && d.savePath === path
    const error = await openDownload(path, { session: win.kind === 'incognito' ? undefined : profileSession(d.profileId ?? 'default'), url: d.url, mimeType: d.mimeType, owner: win.win, current })
    if (error && !error.includes('cancelled') && current()) win.toast(error)
  },
  'download.reveal': async ({ id }, ctx) => {
    const d = findDownload(ctx, id)
    if (d?.state !== 'completed') return
    if (await lstat(d.savePath).catch(() => null)) shell.showItemInFolder(d.savePath)
    else ctx.win?.toast('File no longer exists')
  },
  'download.drag': async ({ id }, ctx) => {
    const d = findDownload(ctx, id)
    const { sender, win } = ctx
    if (!win || d?.state !== 'completed') return
    const frame = sender.mainFrame
    const path = d.savePath
    const icon = await downloadDragIcon(path)
    if (sender.isDestroyed() || frame.detached || sender.mainFrame !== frame || windows.forContents(sender) !== win ||
      findDownload(ctx, id) !== d || d.state !== 'completed' || d.savePath !== path) return
    if (!icon) return win.toast('Couldn’t drag this download. Check the file and try again.')
    sender.startDrag({ file: path, icon })
  },
  'download.retry': ({ id }, ctx) => {
    const d = findDownload(ctx, id)
    if (!d || d.state !== 'interrupted' || !/^https?:/i.test(d.url)) return
    const owner = downloadOwner(ctx)
    if (owner !== undefined) {
      const session = tabs.privateSession(owner)
      const active = ctx.win?.focusedTabId()
      const tab = active && tabs.get(active)?.windowScope === owner ? active : Object.values(store.state.tabs).find(t => t.windowScope === owner && tabs.view(t.id))?.id
      const page = tab && tabs.view(tab)?.webContents
      if (page && !page.isDestroyed() && page.session === session) page.downloadURL(d.url)
      return
    }
    const profileId = d.profileId ?? 'default'
    if (store.state.profiles.some(p => p.id === profileId)) profileSession(profileId).downloadURL(d.url)
  },
  'download.cancel': ({ id }, ctx) => { if (findDownload(ctx, id)) downloadItem(id)?.cancel() },
  'download.pause': ({ id }, ctx) => { if (findDownload(ctx, id)) downloadItem(id)?.pause() },
  'download.resume': ({ id }, ctx) => { if (findDownload(ctx, id)) downloadItem(id)?.resume() },
  'download.clear': (_p, ctx) => {
    const owner = downloadOwner(ctx)
    if (owner !== undefined) return store.clearPrivateDownloads(owner)
    store.update((s) => (s.downloads = s.downloads.filter((d) => d.state === 'progressing' || d.state === 'paused' || d.canResume)))
    store.retireBackup()
  },

  'translate.run': ({ tabId, target, overlayId }, ctx) => {
    const id = pageToolTarget(ctx, 'translate', tabId, overlayId)
    if (id) void translatePage(id, target)
  },
  'translate.revert': ({ tabId, overlayId }, ctx) => {
    const id = pageToolTarget(ctx, 'translate', tabId, overlayId)
    if (id) revertTranslation(id)
  },
  'translate.menu': ({ tabId, overlayId }, ctx) => {
    const id = pageToolTarget(ctx, 'translate', tabId, overlayId)
    const win = requireWin(ctx)
    if (id) win.popupMenu(translateMenu(id, () => void win.newTab({ url: 'openarc://browser-settings/languages' }), () => pageToolTarget(ctx, 'translate', id, overlayId) === id))
  },

  'settings.toggle': ({ key }, ctx) => {
    if (!GLOBAL_SWITCHES.includes(key) || !ctx.sender.session.isPersistent() || !/^openarc:\/\/(?:browser-)?settings(?:[/?#]|$)/.test(ctx.sender.getURL())) return
    // Two clicks can arrive before the first settings patch reaches the renderer.
    return handlers['settings.update']!({ [key]: !store.state.settings[key] }, ctx)
  },
  'settings.update': async (patch, ctx) => {
    if ('googleHashLookups' in patch || 'threatListAutomatic' in patch) throw Error('Use the Security settings')
    if ('siteSearches' in patch) {
      const siteSearches = cleanSiteSearches(patch.siteSearches)
      if (!siteSearches) throw Error('Invalid site search shortcuts')
      patch = { ...patch, siteSearches }
    }
    if (('linkRouting' in patch || 'openExternalLinksInLittleArc' in patch) && (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent())) {
      patch = { ...patch }
      delete patch.linkRouting
      delete patch.openExternalLinksInLittleArc
      if (!Object.keys(patch).length) return
    }
    if ('openExternalLinksInLittleArc' in patch && typeof patch.openExternalLinksInLittleArc !== 'boolean') throw Error('Invalid link default')
    if ('linkRouting' in patch) {
      const routing = cleanLinkRouting(patch.linkRouting!, store.state.spaces)
      if (!Array.isArray(patch.linkRouting?.routes) || routing.routes.length !== patch.linkRouting.routes.length || routing.defaultSpaceId !== patch.linkRouting.defaultSpaceId) throw Error('Invalid link route')
      patch = { ...patch, linkRouting: routing, openExternalLinksInLittleArc: routing.defaultSpaceId ? false : patch.openExternalLinksInLittleArc ?? store.state.settings.openExternalLinksInLittleArc }
    } else if (patch.openExternalLinksInLittleArc && store.state.settings.linkRouting?.defaultSpaceId) {
      patch = { ...patch, linkRouting: { routes: store.state.settings.linkRouting.routes } }
    }
    if ('thirdPartyCookies' in patch) {
      if (!['allow', 'incognito', 'block', 'filter'].includes(patch.thirdPartyCookies ?? '')) throw Error('Invalid cookie setting')
      if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) {
        patch = { ...patch }
        delete patch.thirdPartyCookies
        if (!Object.keys(patch).length) return
      }
    }
    // Per-host zoom is owned by the tab's session, never by a generic settings patch.
    if ('siteZoom' in patch) {
      patch = { ...patch }
      delete patch.siteZoom
      if (!Object.keys(patch).length) return
    }
    const includesDefaults = 'blockedPermissions' in patch || 'allowPopups' in patch
    const privateDefaults = includesDefaults && (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent())
    const id = includesDefaults && !privateDefaults ? profileOf(ctx) : undefined
    if ('proxy' in patch || 'secureDns' in patch) await applyNetworkSettings(patch)
    const { blockedPermissions, allowPopups, ...shared } = patch
    store.update((s) => {
      if (includesDefaults) {
        const owners = privateDefaults ? privatePeers(ctx.win?.id ?? -1) : [id === 'default' ? s.settings : s.profiles.find(p => p.id === id)]
        for (const owner of owners) {
          if (!owner) continue
          if (Array.isArray(blockedPermissions) && blockedPermissions.every(key => typeof key === 'string')) {
            owner.blockedPermissions = [...new Set(blockedPermissions.filter(key => !privateDefaults || key !== 'notifications'))]
          }
          if (typeof allowPopups === 'boolean') owner.allowPopups = allowPopups
        }
      }
      if (shared.developerModeOnLocalhost !== undefined && shared.developerModeOnLocalhost !== s.settings.developerModeOnLocalhost) delete s.settings.localDevModeOverrides
      Object.assign(s.settings, shared)
    }, { persist: !privateDefaults || Object.keys(shared).length > 0 })
    if (Object.keys(patch).some((key) => key.startsWith('translate')) || patch.preferredLanguages) translateSettingsChanged()
    if (includesDefaults) {
      const session = privateDefaults ? tabs.privateSession(ctx.win?.id ?? -1) : id && store.state.profiles.some(p => p.id === id) ? profileSession(id) : undefined
      if (session && blockedPermissions) broadcastPermissionStates(session)
      else if (session) refreshSiteControls(session)
    }
    if (patch.shortcuts) rebuildMenu()
    if (patch.sidebarPosition || patch.sidebarWidth !== undefined) for (const w of windows.all()) w.updateSidebarGeometry()
    if (patch.archiveLittleArcsAfter !== undefined) for (const w of windows.all()) w.scheduleLittleArchive()
    if (patch.shareThemeData !== undefined) tabs.syncAllThemeData()
    if (patch.linkRouting !== undefined || patch.passwordOffers !== undefined || patch.passwordSuggestions !== undefined || patch.dragFromTopOfWebpages !== undefined || patch.sharedQuotes !== undefined || patch.peekOnShiftClick !== undefined || patch.littleArcOptionCmdClick !== undefined) {
      const pagePatch = {
        passwordOffers: !isolatedTestVault && store.state.settings.passwordOffers === true,
        passwordSuggestions: !isolatedTestVault && store.state.settings.passwordSuggestions === true,
        dragFromTop: store.state.settings.dragFromTopOfWebpages !== false,
        sharedQuotes: !!store.state.settings.sharedQuotes,
        routeLinks: !!store.state.settings.linkRouting?.routes.length,
        peekOnShift: store.state.settings.peekOnShiftClick !== false,
        littleOnOptCmd: store.state.settings.littleArcOptionCmdClick !== false
      }
      for (const wc of tabs.allWebContents()) wc.send('page-settings', wc.session.isPersistent() ? pagePatch : { ...pagePatch, routeLinks: false, littleOnOptCmd: false, passwordOffers: false, passwordSuggestions: false })
    }
    applyBrowserSettings(patch)
  },
  'settings.open': ({ section }, ctx) => {
    if (ctx.sender !== settingsDialog?.webContents) {
      settingsOwner = ctx.win?.kind === 'main' && ctx.sender.session.isPersistent()
        ? { profileId: profileOf(ctx), spaceId: ctx.win.state.activeSpaceId } : undefined
    }
    settingsWindow(section, section === 'profiles' ? settingsOwner?.profileId : undefined)
  },
  'settings.context': (_p, { sender }) => {
    const profileId = profileIdForSession(sender.session) ?? null
    if (sender !== settingsDialog?.webContents) return { profileId }
    const request = pendingSection
    pendingSection = undefined
    const owner = settingsOwner?.profileId
    return { profileId: owner && store.state.profiles.some(p => p.id === owner) ? owner : profileId, request }
  },
  'settings.shortcutRecording': ({ active }, ctx) => setShortcutRecording(ctx.sender, active),
  'settings.shortcut': async ({ id, accelerator, menu }, ctx) => {
    const inSettings = (): boolean => !ctx.sender.isDestroyed() && ctx.sender.getURL().startsWith('openarc://settings/')
    if (!inSettings() || !Object.hasOwn(COMMANDS_BY_ID, id)) return null
    if (menu) {
      const window = ctx.sender === settingsDialog?.webContents ? settingsDialog : ctx.win?.win
      if (!window || window.isDestroyed()) return null
      const reset = await new Promise<boolean>((resolve) => {
        Menu.buildFromTemplate([{
          label: 'Reset Shortcut to Default',
          enabled: Object.hasOwn(store.state.settings.shortcuts, id),
          click: () => resolve(true)
        }]).popup({ window, callback: () => setImmediate(() => resolve(false)) })
      })
      if (!reset || !inSettings()) return null
      accelerator = null
    }
    // Another Settings view may have saved a shortcut while this editor was open.
    const { shortcuts, littleArcGlobalShortcut } = store.state.settings
    const defaultKey = COMMANDS_BY_ID[id].accelerator
    const next = accelerator ?? defaultKey
    const conflict = next && shortcutConflict(id, next, shortcuts, littleArcGlobalShortcut !== false)
    if (conflict) return `${formatAccelerator(next)} is already used for ${conflict}.`
    const updated = { ...shortcuts }
    if (accelerator && formatAccelerator(accelerator) !== formatAccelerator(defaultKey)) updated[id] = accelerator
    else delete updated[id]
    await handlers['settings.update']!({ shortcuts: updated }, ctx)
    return null
  },
  'settings.saveLinkRouting': async ({ config, expected, profiles }, ctx) => {
    if (!settingsSheet(ctx) || ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) throw Error('Open regular Settings to edit routes')
    const { settings, spaces } = store.state
    if (JSON.stringify(linkSettings(settings, spaces)) !== JSON.stringify(expected) || changedDestinations(config.linkRouting, profiles, spaces).length) return false
    // Only pass the two routing fields. Neither needs asynchronous network setup.
    await handlers['settings.update']!({ linkRouting: config.linkRouting, openExternalLinksInLittleArc: config.openExternalLinksInLittleArc }, ctx)
    return true
  },
  'settings.chooseLinkSource': async (_p, ctx) => {
    const sheet = settingsSheet(ctx)
    if (!sheet || ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return null
    const res = await dialog.showOpenDialog(sheet.parent, {
      defaultPath: '/Applications', title: 'Choose a Source App', properties: ['openFile'], filters: [{ name: 'Applications', extensions: ['app'] }]
    })
    if (res.canceled || !res.filePaths[0] || !sheet.current()) return null
    const bundleId = nativeWindows()?.appBundleId?.(res.filePaths[0])
    if (!bundleId) throw Error('Could not read the app identifier')
    return bundleId
  },
  'settings.chooseDownloadPath': async (_p, ctx) => {
    const sheet = settingsSheet(ctx)
    if (!sheet) return null
    const res = await dialog.showOpenDialog(sheet.parent, { properties: ['openDirectory', 'createDirectory'] })
    if (res.canceled || !res.filePaths[0] || !sheet.current()) return null
    store.update((s) => (s.settings.downloadPath = res.filePaths[0]))
    return res.filePaths[0]
  },
  'app.setDefaultBrowser': () => setDefaultBrowser(),
  'app.openLittleArc': ({ url }, ctx) => {
    if (url && ctx.win?.kind === 'incognito') return
    windows.createLittle({ url: url && submittedAddress(url, ctx), profileId: ctx.win?.kind === 'incognito' ? undefined : ctx.win?.state.profileId })
  },
  'app.newWindow': ({ incognito }, ctx) => {
    if (incognito) windows.createIncognito({ profileId: ctx.win?.state.profileId })
    else windows.newWindow()
  },
  'app.importSources': (_p, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return []
    return availableSources()
  },
  'app.importAccess': ({ source }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return { granted: false, error: 'Open a regular window to import browser data.' }
    return requestImportAccess(source, settingsSheet(ctx)?.parent ?? ctx.win?.win)
  },
  'app.importProfiles': ({ source }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return []
    return importProfiles(source)
  },
  'app.importPreview': ({ source, sourceProfile }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return { found: false, error: 'Open a regular window to import browser data.' }
    const { spaceId } = importTarget(ctx)
    return previewBrowserImport(source, sourceProfile, store.state.spaces.find(sp => sp.id === spaceId)?.profileId)
  },
  'app.importQuitSource': async ({ source }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return { closed: false, wasRunning: false }
    return quitImportSource(source)
  },
  'app.retryStorageImport': ({ token }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return { staged: false, error: 'Open a regular window to retry.' }
    return retryStorageImport(token)
  },
  'app.importRelaunch': (_p, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return
    relaunch()
  },
  'app.importBackup': (_p, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return { path: null }
    return { path: latestImportBackup() }
  },
  'app.importShowBackup': (_p, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return false
    const path = latestImportBackup()
    if (!path) return false
    shell.showItemInFolder(path)
    return true
  },
  'app.import': async ({ source, sourceProfile, what }, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return { bookmarks: 0, history: 0, error: 'Open a regular window to import browser data.' }
    const win = ctx.win ?? windows.anyMain()
    const first = store.state.spaces[0]
    const starter = !store.state.settings.onboarded && store.state.spaces.length === 1 && !first.arcSpaceId && !first.draft ? first.id : null
    const emptyUndoHistory = !store.state.canUndo && !store.state.canRedo
    const { spaceId: target, profileId: expected } = importTarget(ctx)
    if (source !== 'arc' && source !== 'arcmod' && expected && !store.state.spaces.some(sp => sp.id === target && sp.profileId === expected)) {
      return { bookmarks: 0, history: 0, error: 'Choose a Space in this profile before importing browser data.' }
    }
    const extensionSheet = Array.isArray(what) && what.includes('extensions') && (source === 'arc' || source === 'arcmod')
      ? settingsSheet(ctx) ?? (ctx.win && ctx.sender === ctx.win.shell.webContents ? privateDataDestination(ctx, ctx.win.state.profileId, true) : undefined)
      : undefined
    const { patch, focusSpaceId, ...result } = await importFromBrowser(source, what, target, sourceProfile, extensionSheet)
    const importCheckpoint = starter && emptyUndoHistory && store.state.canUndo ? store.checkpoints : null
    if (patch) {
      const { archiveAfter, secureDns, ...other } = patch
      // Arc's legacy setting has no per-profile key. Its Default profile maps to the first OpenArc profile.
      if (archiveAfter) handlers['profile.setArchiveAfter']!({ profileId: store.state.profiles[0].id, archiveAfter }, ctx)
      if (Object.keys(other).length) await handlers['settings.update']!(other, ctx)
      if (secureDns) {
        try {
          await handlers['settings.update']!({ secureDns }, ctx)
        } catch {
          if (result.settings) result.settings--
          result.error = [result.error, 'The secure DNS provider could not be imported. Check the address in Settings.'].filter(Boolean).join(' ')
        }
      }
    }
    // During onboarding the Arc setup takes over: its current Space opens and the untouched starter Space goes away.
    if (starter && focusSpaceId && win?.kind === 'main' && win.state && store.state.spaces.some(sp => sp.id === focusSpaceId)) {
      win.activateSpace(focusSpaceId)
      const used = store.state.spaces.some(sp => sp.id === starter && sp.arcSpaceId) || Object.values(store.state.tabs).some((t) => t.spaceId === starter) || Object.values(store.state.folders).some((f) => f.spaceId === starter)
      if (!used && store.checkpoints === importCheckpoint) {
        // Only the import is undoable. None of its rows refer to the empty starter.
        for (const w of windows.all()) if (w.state?.activeSpaceId === starter) w.activateSpace(focusSpaceId)
        store.update(s => {
          s.spaces = s.spaces.filter(sp => sp.id !== starter)
          repairReferences(s)
        })
      } else if (!used) handlers['space.delete']!({ spaceId: starter }, ctx)
    }
    return result
  },
  'app.importAppearance': ({ profileId }, ctx) => {
    const target = privateDataDestination(ctx, profileId, true)
    return target ? importAppearance(target, profileSession(target.profileId)) : { error: 'Choose a regular profile to import site settings.' }
  },
  'passwords.list': ({ profileId }, ctx) => {
    const target = privateDataDestination(ctx, profileId)
    return target ? savedPasswords(target) : { items: [], canceled: true }
  },
  'passwords.edit': (request, ctx) => {
    const target = privateDataDestination(ctx, request.profileId)
    return target ? editPassword(target, request) : {}
  },
  'passwords.remove': ({ profileId, id }, ctx) => {
    const target = privateDataDestination(ctx, profileId)
    return target ? forgetPassword(target, id) : false
  },
  'app.checkForUpdates': () => checkForUpdates(true),
  'app.dismissUpdated': () => store.update((s) => { s.updatedTo = null }),
  'app.exportData': async (_p, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return false
    const sheet = settingsSheet(ctx)
    if (!sheet) return false
    const res = await dialog.showSaveDialog(sheet.parent, { defaultPath: `OpenArc-export-${new Date().toISOString().slice(0, 10)}.json` })
    if (res.canceled || !res.filePath || !sheet.current()) return false
    const history = store.state.profiles.flatMap(({ id }) => profileHistory(id).listHistory({ limit: 100_000 }).map((entry) => ({ ...entry, profileId: id })))
    await writeFile(res.filePath, JSON.stringify({ exportedAt: new Date().toISOString(), version: app.getVersion(), state: JSON.parse(store.serialize()), history }, null, 2), { mode: 0o600 })
    return true
  },
  'profile.clearData': async ({ profileId, what }) => {
    if (!store.state.profiles.some((p) => p.id === profileId)) throw new Error('Unknown profile')
    const ses = profileSession(profileId)
    if (what.includes('history') || what.includes('siteData') || what.includes('cookies')) forgetStorageInteraction(ses)
    if (what.includes('history')) {
      await profileHistory(profileId).deleteHistory({ all: true })
      forgetCertificateExceptions(ses)
    }
    if (what.includes('archive')) {
      store.forgetSidebar(profileId)
      store.removeArchived((a) => a.profileId === profileId)
      store.retireBackup()
    }
    if (what.includes('cache')) await ses.clearCache()
    const storages: ('cookies' | 'localstorage' | 'indexdb' | 'serviceworkers' | 'cachestorage' | 'filesystem' | 'shadercache')[] = []
    if (what.includes('cookies')) storages.push('cookies')
    if (what.includes('siteData')) storages.push('localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem')
    if (storages.length) await ses.clearStorageData({ storages })
    if (what.includes('siteData')) {
      forgetLocalStorage(ses)
      await clearWebNotifications(ses)
    }
    if (what.includes('cookies')) await ses.clearAuthCache()
    if (what.includes('siteData')) await dropImportedStorage(profileId)
  },

  'little.moveToSpace': ({ spaceId }, ctx) => requireWin(ctx).moveToSpace(spaceId),

  'browser.info': (_p, ctx) => browserInfo(ctx.sender),
  'browser.cookieSettings': (change, ctx) => cookieSettings(browserSettingsSession(ctx), change),
  'browser.threatList': (action, ctx) => {
    const session = browserSettingsSession(ctx)
    if (action === 'refresh' && !pushNetworkReady(session)) throw Error('Check the profile network settings')
    return protectionSettings(session, action)
  },
  'browser.clearData': (p, ctx) => clearBrowsingData(ctx.sender, p),
  'browser.cacheSize': (_p, ctx) => ctx.sender.session.getCacheSize(),
  'browser.storageUsage': (_p, ctx) => storageUsage(ctx.sender.session),
  'browser.openSystem': ({ target }) => openSystem(target),
  'browser.sites': (_p, ctx) => listSites(ctx.sender.session),
  'browser.webProtocols': (change, ctx) => {
    if (!/^openarc:\/\/browser-settings(?:[/?#]|$)/.test(ctx.sender.getURL())) throw Error('Untrusted settings page')
    return webProtocolsFor(ctx.sender.session)?.settings(change) ?? null
  },
  'browser.deleteSite': ({ domain, resetPermissions }, ctx) => deleteSite(ctx.sender.session, domain, resetPermissions),
  'browser.setContentDefault': ({ key, blocked }, ctx) => setSiteContentDefault(ctx.sender.session, key, blocked),
  'browser.setSoundDefault': ({ blocked }, ctx) => setSoundDefault(ctx.sender.session, blocked),
  'browser.setPdfDownloads': ({ download }, ctx) => {
    const session = ctx.win?.kind === 'incognito' ? tabs.privateSession(ctx.win.id) : ctx.sender.session
    if (session) setPdfDownloads(session, download)
  },
  'browser.permissions': (_p, ctx) => listPermissions(ctx.sender.session),
  'browser.setPermission': ({ origin, permission, setting }, ctx) => setSitePermission(origin, permission, setting, ctx.sender.session),
  'browser.resetPermissions': ({ origin }, ctx) => resetSitePermissions(origin, ctx.sender.session),
  'browser.zoomLevels': (_p, ctx) => tabs.zoomLevels(browserSettingsSession(ctx)),
  'browser.resetZoom': (p, ctx) => tabs.resetHostZoom(browserSettingsSession(ctx), p?.host),
  'browser.tabMemory': (_p, { win }) => tabMemory(win?.kind === 'incognito' ? win.id : undefined),
  'browser.unloadTab': ({ tabId }, { win }) => unloadTabs(tabId, win?.kind === 'incognito' ? win.id : undefined),
  'browser.resetSettings': async (_p, ctx) => {
    const session = tabs.tabForWebContents(ctx.sender) ? ctx.sender.session : ctx.win?.kind === 'incognito' ? tabs.privateSession(ctx.win.id) : profileSession(profileOf(ctx))
    const resetCookies = session && prepareCookieReset(session)
    const reset: Partial<Settings> = {
      ...structuredClone(DEFAULT_SETTINGS),
      frameGap: undefined, frameRadius: undefined, swipeThreshold: undefined, translateNeverLanguages: undefined
    }
    // Leave personal choices untouched even if they change while network settings apply.
    for (const key of ['onboarded', 'promptedDefaultBrowser', 'shortcuts', 'defaultExtensionsInstalled', 'pinnedExtensions',
      'linkRouting', 'openExternalLinksInLittleArc', 'archiveAfter', 'archiveLittleArcsAfter', 'passwordOffers', 'passwordSuggestions', 'autofillCardAuth', 'autofillCards', 'autofillAddresses'] as const) delete reset[key]
    await handlers['settings.update']!(reset, ctx)
    if (session) {
      resetCookies?.()
      tabs.resetSiteZoom(session)
      setSiteContentDefault(session, 'javascript', false)
      setSiteContentDefault(session, 'images', false)
      setSoundDefault(session, false)
      setPdfDownloads(session, false)
      webProtocolsFor(session)?.settings({ action: 'toggle', enabled: true })
    }
  },
  'browser.relaunch': () => relaunch(),

  'site.permissions': ({ tabId }, ctx) => {
    if (!ownsPageTool(ctx, tabId)) return []
    const tab = tabs.get(tabId)
    if (!tab) return []
    let origin = ''
    try {
      origin = new URL(shownUrl(tab)).origin
    } catch {
      return []
    }
    const wc = tabs.view(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return []
    const saved = getSitePermissions(origin, wc.session)
    const list: ActionMap['site.permissions'][1] = []
    for (const [key, state] of Object.entries(permissionStates(origin, wc, true))) {
      const explicit = saved[key] ?? ((key === 'camera' || key === 'microphone') && saved['camera+microphone'])
      const controlled = !!permissionRule(wc.session, origin, key)
      const inherited = !controlled && !explicit && permissionBlockedByDefault(key, wc.session)
      if (key === 'notifications' && !wc.session.isPersistent()) continue
      if (state === 'denied' && !explicit && !inherited && !controlled) continue
      const target = systemTarget(key)
      const system = state === 'granted' && target ? systemAccessStatus(target) : undefined
      list.push({
        permission: key, setting: state === 'granted' ? 'allow' : state === 'denied' ? 'block' : 'ask',
        controlled, inherited, inheritedAllow: !controlled && !explicit && state === 'granted' && !target,
        systemStatus: system === 'granted' ? undefined : system
      })
    }
    for (const [permission, setting] of Object.entries(saved)) {
      if (permission.startsWith('openExternal:')) list.push({ permission, setting })
    }
    if (/^https?:\/\//.test(origin)) {
      for (const permission of ['javascript', 'images'] as const) {
        const rule = extensionContentSetting(wc.session, permission, tab.url)
        const controlled = rule === 'block' || rule === 'allow'
        const setting = controlled ? rule : siteContentSetting(wc.session, origin, permission)
        if (controlled || saved[permission] || setting === 'block') {
          list.push({ permission, setting, inherited: !controlled && !saved[permission], controlled })
        }
      }
      const downloads = automaticDownloadPermission(wc.session, origin)
      if (downloads.setting !== 'ask' || downloadMissed(tab, origin)) list.push(downloads)
      list.push({ permission: 'automaticPictureInPicture', setting: automaticPipAllowed(wc) ? 'allow' : 'block' })
      const sound = siteSound(wc.session, origin)
      list.push({ permission: 'sound', setting: sound.blocked ? 'block' : 'allow', inherited: sound.inherited && sound.blocked, inheritedAllow: sound.inherited && !sound.blocked && !tab.audible && !tab.muted, controlled: sound.controlled })
    }
    // Like Chrome's omnibox icon: once a pop-up was blocked here, Site Controls offers to allow them.
    const popupRule = extensionContentSetting(wc.session, 'popups', tab.url)
    if (popupRule === 'allow' || popupRule === 'block') list.push({ permission: 'popups', setting: popupRule, controlled: true })
    else if (saved.popups) list.push({ permission: 'popups', setting: saved.popups })
    else if (tabs.popupBlocked(tab.id)) {
      const allowed = contentOwner(wc.session)?.allowPopups ?? store.state.settings.allowPopups
      list.push({ permission: 'popups', setting: allowed ? 'allow' : 'block', inherited: !allowed })
    }
    return list
  },
  'site.setPermission': ({ tabId, permission, setting, overlayId }, ctx) => {
    if (!pageToolTarget(ctx, 'siteControls', tabId, overlayId)) return
    const tab = tabs.get(tabId)
    if (!tab) return
    try {
      const wc = tabs.view(tabId)?.webContents
      if (!wc || wc.isDestroyed()) return
      const origin = new URL(shownUrl(tab)).origin
      if (permissionRule(wc.session, origin, permission)) return
      if (['javascript', 'images', 'popups', 'sound', 'automaticDownloads'].includes(permission) &&
          extensionContentSetting(wc.session, permission, permission === 'sound' || permission === 'automaticDownloads' ? origin + '/' : tab.url)) return
      setSitePermission(origin, permission, setting, wc.session)
    } catch {
      /* not a site URL */
    }
  },
  'site.devtools': ({ tabId, panel }, ctx) => {
    const id = ctx.win?.focusedTabId()
    if (!id || (tabId !== undefined && tabId !== id) || !ctx.win?.ownsUi(ctx.sender) || !ctx.win.isShowing(id) || !ownsPageTool(ctx, id)) return
    const wc = tabs.view(id)?.webContents
    if (wc) toggleDevTools(wc, panel)
  },
  'site.toggleDevMode': ({ tabId, overlayId }, ctx) => {
    if (pageToolTarget(ctx, 'siteControls', tabId, overlayId)) toggleDevMode(tabId)
  },
  'site.reloadMenu': ({ tabId, anchor }, ctx) => {
    const win = requireWin(ctx)
    reloadMenu(win, tabId, win.windowAnchor(anchor, ctx.sender))
  },
  'extension.badges': ({ tabId }, ctx) => requireWin(ctx).kind === 'incognito' ? {} : pinnedBadges(tabId),
  'extension.toolbarMenu': ({ tabId, extensionId }, ctx) => extensionToolbarMenu(requireWin(ctx), tabId, extensionId),
  'extension.menu': ({ tabId, anchor }, ctx) => extensionMenu(requireWin(ctx), tabId, anchor),
  'site.action': ({ tabId, overlayId, action, anchor }, { win, sender }) => {
    const tab = tabs.get(tabId)
    if (!tab || !win?.showingPageTool('siteControls', tabId, overlayId, sender)) return
    if (action === 'menu') {
      if (anchor) siteMenu(win, tabId, anchor, () => win.showingPageTool('siteControls', tabId, overlayId, sender))
      return
    }
    if (action === 'region') return win.openOverlay({ kind: 'captureArea', tabId })
    win.closeOverlay(action === 'share')
    switch (action) {
      case 'share': return shareTab(win, tabId, anchor)
      case 'copy': return tabs.copyUrl(tabId, false, win)
      case 'fullPage': return captureTab(tabId, true)
      case 'reload': return tabs.reload(tabId)
      case 'settings': return void win.newTab({ url: siteSettingsUrl(shownUrl(tab)) ?? 'openarc://browser-settings/privacy/content', spaceId: tab.spaceId ?? undefined })
      case 'fileSystem': return void win.newTab({ url: 'openarc://browser-settings/privacy/content/fileSystem' })
      case 'extensions': return runCommand(win, 'extensions.manage')
      case 'addExtension': return runCommand(win, 'extensions.store')
    }
  },

  'extension.list': (_p, ctx) => {
    if (ctx.win?.kind === 'incognito' || !ctx.sender.session.isPersistent()) return null
    const profileId = profileOf(ctx)
    extensionManager(ctx, profileId).refresh()
    return profileId
  },
  'extension.commands': ({ profileId }, ctx) => {
    extensionManager(ctx, profileId)
    return extensionUiFor(ctx.sender.session).commands()
  },
  'extension.recordShortcut': async ({ profileId, id, name, clear }, ctx) => {
    const manager = extensionManager(ctx, profileId)
    const ui = extensionUiFor(ctx.sender.session)
    if (clear) return ui.setShortcut(id, name, null)
    const input = await recordExtensionShortcut(ctx.sender)
    if (input && extensionManager(ctx, profileId) === manager) ui.setShortcut(id, name, input)
  },
  'extension.cancelShortcut': (_p, ctx) => cancelExtensionShortcut(ctx.sender),
  'extension.details': ({ profileId, id }, ctx) => extensionManager(ctx, profileId).details(id),
  'extension.setSiteAccess': ({ profileId, id, version, previous, access }, ctx) => {
    const manager = extensionManager(ctx, profileId)
    const page = ctx.sender.mainFrame
    return manager.setSiteAccess(id, version, previous, access, () => !page.isDestroyed() && !ctx.sender.isDestroyed() &&
      ctx.sender.mainFrame === page && extensionManager(ctx, profileId) === manager)
  },
  'extension.removeSiteGrant': ({ profileId, id, origin }, ctx) => extensionManager(ctx, profileId).removeSiteGrant(id, origin),
  'extension.remove': ({ profileId, id }, ctx) => extensionManager(ctx, profileId).uninstall(id),
  'extension.toggle': ({ profileId, id, enabled }, ctx) => extensionManager(ctx, profileId).setEnabled(id, enabled),
  'extension.reload': ({ profileId, id }, ctx) => extensionManager(ctx, profileId).reload(id),
  'extension.reviewUpdate': ({ profileId, id }, ctx) => extensionManager(ctx, profileId).confirmUpdate(id, ctx.sender.mainFrame),
  'extension.openStore': (_p, ctx) => {
    requireWin(ctx).newTab({ url: 'https://chromewebstore.google.com/category/extensions' })
  },
  'extension.loadUnpacked': async ({ profileId }, ctx) => {
    const manager = extensionManager(ctx, profileId)
    const frame = ctx.sender.mainFrame
    const res = await dialog.showOpenDialog(requireWin(ctx).win, { properties: ['openDirectory'], message: 'Select an unpacked extension folder' })
    if (res.canceled || !res.filePaths[0] || ctx.sender.isDestroyed() || ctx.sender.mainFrame !== frame || extensionManager(ctx, profileId) !== manager) return
    await manager.loadUnpacked(res.filePaths[0])
  },
  'extension.activate': ({ tabId, extensionId, anchor }, ctx) => activateExtension(requireWin(ctx), tabId, extensionId, requireWin(ctx).windowAnchor(anchor, ctx.sender)),

  'permission.respond': ({ requestId, allow, remember }, ctx) => {
    const win = requireWin(ctx)
    if (!win.showingRequest('permission', requestId, ctx.sender)) return
    respondToPermission(requestId, allow, remember)
    win.dismissRequest(requestId)
  },
  'device.choose': ({ requestId, deviceId }, ctx) => {
    const win = requireWin(ctx)
    if (!win.showingRequest('deviceChooser', requestId, ctx.sender)) return
    respondToDeviceChooser(requestId, deviceId)
    win.dismissRequest(requestId)
  },
  'passkey.respond': ({ requestId, action, credentialId }, ctx) => {
    if (ctx.win?.showingRequest('passkey', requestId, ctx.sender)) return respondToPasskey(ctx.win, requestId, action, credentialId)
  },
  'passkey.list': ({ profileId }, ctx) => {
    const owner = vaultProfile(ctx, profileId)
    return owner ? listPasskeys(owner) : []
  },
  'passkey.delete': async ({ id }, ctx) => {
    const owner = vaultProfile(ctx)
    if (owner && listPasskeys(owner).some((p) => p.id === id)) await deletePasskey(id)
  },

  'autofill.pick': ({ index }, ctx) => void (ctx.win?.hudView('autofill')?.webContents === ctx.sender && autofillPick(ctx.win, index)),
  'autofill.hover': ({ index }, ctx) => void (ctx.win?.hudView('autofill')?.webContents === ctx.sender && autofillHover(ctx.win, index)),
  'autofill.manage': (_p, ctx) => void (ctx.win?.hudView('autofill')?.webContents === ctx.sender && autofillManage(ctx.win)),
  'autofill.respondSave': ({ requestId, save }, ctx) => {
    if (ctx.win?.showingRequest('autofillSave', requestId, ctx.sender)) respondToAutofillSave(ctx.win, requestId, save === true)
  },
  'autofill.addresses': ({ profileId }, ctx) => {
    const owner = vaultProfile(ctx, profileId)
    return owner ? listAddresses(owner) : []
  },
  'autofill.saveAddress': async (address, ctx) => {
    const owner = vaultProfile(ctx, address.profileId)
    if (owner && (!address.id || listAddresses(owner).some((a) => a.id === address.id))) await saveAddress({ ...address, profileId: owner })
  },
  'autofill.deleteAddress': async ({ id }, ctx) => {
    const owner = vaultProfile(ctx)
    if (owner && listAddresses(owner).some((a) => a.id === id)) await deleteAddress(id)
  },
  'autofill.cards': ({ profileId }, ctx) => {
    const owner = vaultProfile(ctx, profileId)
    return owner ? listCards(owner) : []
  },
  'autofill.saveCard': async (card, ctx) => {
    const owner = vaultProfile(ctx, card.profileId)
    if (owner && (!card.id || listCards(owner).some((c) => c.id === card.id))) await saveCard({ ...card, profileId: owner })
  },
  'autofill.deleteCard': async ({ id }, ctx) => {
    const owner = vaultProfile(ctx)
    if (owner && listCards(owner).some((c) => c.id === id)) await deleteCard(id)
  },
  'site.certificate': ({ tabId, overlayId }, ctx) => {
    if (pageToolTarget(ctx, 'siteControls', tabId, overlayId)) return showSiteCertificate(requireWin(ctx), tabId)
  },
  'screenShare.sources': (payload, ctx) => screenSources(payload, ctx.sender),
  'screenShare.clearDesktop': ({ requestId }, ctx) => clearDesktopSources(requestId, ctx.sender),
  'screenShare.preview': ({ requestId, sourceId }, ctx) => previewTab(requestId, sourceId, ctx.sender),
  'screenShare.settings': ({ requestId }, ctx) => openScreenSettings(requestId, ctx.sender),
  'screenShare.respond': ({ requestId, sourceId, shareAudio }, ctx) => {
    const win = requireWin(ctx)
    if (!win.showingRequest('screenShare', requestId, ctx.sender)) return
    const blocked = respondToScreenShare(requestId, sourceId, shareAudio)
    if (blocked) return blocked
    win.dismissRequest(requestId)
  }
}

export function registerIpc(widevine: Promise<boolean>): void {
  watchWidevine(widevine, (page, origin) => permissionStates(origin, page, true).mediaKeySystem === 'granted', (message, affected) => {
    for (const win of windows.all()) {
      const id = win.focusedTabId()
      const page = id && tabs.view(id)?.webContents
      if (page && affected(page)) win.toast(message, undefined, { onlyIfIdle: true })
    }
  })
  void widevine.then(() => {
    for (const page of webContents.getAllWebContents()) {
      if (!page.isDestroyed() && /^openarc:\/\/browser-settings(?:[/?#]|$)/.test(page.getURL())) page.send('widevineChanged')
    }
  })
  onHistoryInvalidated((profileId, change) => {
    const deleted = change && !('visited' in change) ? change : undefined
    if (deleted) store.forgetSidebar(profileId, deleted.urls && new Set(deleted.urls), deleted.since, deleted.until)
    for (const win of windows.all()) {
      if (win.kind === 'incognito' || win.state?.profileId !== profileId || win.overlayKind() !== 'commandBar') continue
      if (change && 'visited' in change) {
        win.send('siteHistoryChanged', hostPortOf(change.visited))
        continue
      }
      pendingSuggestions.get(win)?.abort()
      win.send('historyInvalidated')
    }
  })
  store.privateWindowFor = (wc) => {
    const win = windows.forContents(wc)
    return win?.kind === 'incognito' ? win.id : undefined
  }
  setupTranslate()
  setupAutofill()
  ipcMain.handle('action', async (event, name: ActionName, payload: unknown) => {
    if (!isUiRequest(event)) throw new Error('Untrusted sender')
    const handler = Object.hasOwn(handlers, name) && handlers[name] as Handler<ActionName> | undefined
    if (!handler) throw new Error(`Unknown action ${name}`)
    let win = windows.forSender(event.sender)
    // The standalone Preferences window has a persistent session, even if Incognito was last focused.
    if (event.sender === settingsDialog?.webContents) {
      win = windows.anyMain()
    } else if (!win) {
      const tab = tabs.tabForWebContents(event.sender)
      win = tab ? windows.forTab(tab.id) : windows.focused()
    }
    if (!canTargetSelection(win, name, payload)) {
      if (name === 'tab.captureFrame') return null
      if (name === 'tabs.drop') return false
      if (name === 'extension.badges') return {}
      return
    }
    // A site-data operation can outlive its initiating UI document.
    if (name.startsWith('browser.') && !event.sender.session.isPersistent()) retirePrivateUiAfterUse(event.sender.session)
    return handler(pageTarget(win, name, payload) as never, { sender: event.sender, win })
  })
  ipcMain.on('subscribe', (event) => {
    if (isUiRequest(event)) store.addTarget(event.sender)
  })
  ipcMain.on('editing', (event, value: boolean) => setEditing(event.sender, !!value))
  ipcMain.on('web-protocol-request', (event, scheme: string, template: string, remove: boolean) => {
    const frame = event.senderFrame
    if (frame && typeof scheme === 'string' && typeof template === 'string' && typeof remove === 'boolean') requestWebProtocol(event.sender, frame, scheme, template, remove)
  })
  ipcMain.handle('embedded-cookie-access', ({ sender, senderFrame: frame }) => {
    if (!frame || frame.isDestroyed() || frame.detached || sender.isDestroyed() || sender.isCrashed() || frame.top !== sender.mainFrame) return false
    return hasEmbeddedCookieAccess(sender.session, frame)
  })
  ipcMain.handle('web-share', (event, data: { title?: string; text?: string; url?: string }) => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame || !/^https?:\/\//.test(frame.url)) return false
    if (!data || webShareBlocked(event.sender, frame.url)) return false
    if ([data.title, data.text, data.url].some(value => value !== undefined && typeof value !== 'string')) return false
    if (data.url !== undefined && (!URL.canParse(data.url) || !/^https?:$/.test(new URL(data.url).protocol))) return false
    return webShare(event.sender, data)
  })
  ipcMain.handle('appearance-current', ({ sender, senderFrame }, id: string) =>
    !sender.isDestroyed() && typeof id === 'string' && appearanceCurrent(sender, senderFrame, id))
  ipcMain.on('appearance-applied', ({ sender, senderFrame }, id: string, applied: unknown) => {
    if (sender.isDestroyed() || typeof id !== 'string' || !Array.isArray(applied) || !applied.length || applied.length > 5) return
    const origin = finishAppearance(sender, senderFrame, id, applied)
    if (origin && applied.includes('preferences')) noteLocalStorage(sender, origin, true, Date.now())
  })
  // One blocking call per document from the tab preload (tabInit.ts), answered before the page's scripts run.
  ipcMain.on('tab-init', (event) => {
    let states: ReturnType<typeof permissionStates> | null = null
    try {
      const url = new URL(event.senderFrame?.url || event.sender.getURL())
      if (/^https?:$/.test(url.protocol)) states = permissionStates(url.origin, event.sender)
    } catch {
      // No origin to report for.
    }
    const st = store.state.settings
    event.returnValue = {
      reportPaint: !!states && event.senderFrame === event.sender.mainFrame && tabs.beginFirstPaint(event.sender),
      swipeThreshold: st.swipeThreshold ?? null,
      installingWidevine: installingWidevine && states?.mediaKeySystem === 'granted',
      permissionStates: states,
      notificationClient: notificationClientForFrame(event.sender, event.senderFrame),
      siteAppearance: pendingAppearance(event.sender, event.senderFrame),
      contentPolicy: states && event.senderFrame === event.sender.mainFrame ? pageContentPolicy(event.sender.session, event.senderFrame.url) : null,
      webShareBlocked: webShareBlocked(event.sender, event.senderFrame?.url || event.sender.getURL()),
      passwordOffers: !isolatedTestVault && st.passwordOffers === true && event.sender.session.isPersistent(),
      passwordSuggestions: !isolatedTestVault && st.passwordSuggestions === true && event.sender.session.isPersistent(),
      passkeysEnabled: st.passkeysEnabled !== false,
      dragFromTop: st.dragFromTopOfWebpages !== false,
      sharedQuotes: !!st.sharedQuotes,
      routeLinks: !!st.linkRouting?.routes.length && event.sender.session.isPersistent(),
      peekOnShift: st.peekOnShiftClick !== false,
      littleOnOptCmd: st.littleArcOptionCmdClick !== false && event.sender.session.isPersistent()
    }
  })
  ipcMain.on('tab-painted', (event) => {
    if (event.senderFrame === event.sender.mainFrame) tabs.finishFirstPaint(event.sender)
  })
  ipcMain.on('document-pip-handler', (event, registered: boolean) => {
    const tab = tabs.tabForWebContents(event.sender)
    if (tab && event.senderFrame === event.sender.mainFrame) pip.handlerChanged(tab.id, registered === true)
  })
  ipcMain.on('meet-pip-live', (event, active: boolean) => {
    const tab = tabs.tabForWebContents(event.sender)
    if (tab && event.senderFrame === event.sender.mainFrame && event.sender.getURL().startsWith('https://meet.google.com/')) pip.meetLive(tab.id, active === true)
  })
  ipcMain.on('screen-capture-start', (event, result: unknown) => {
    const frame = event.senderFrame
    if (frame && (result === 'started' || result === 'audio-unavailable' || result === 'failed')) screenCaptureStarted(event.sender, frame, result)
  })
  ipcMain.on('tab-live-state', (event, state: PageLiveState | 'frame-draft', origin?: string) => {
    const wc = event.sender
    const frame = event.senderFrame
    if (wc.isDestroyed() || !frame || frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame) return
    const tab = tabs.tabForWebContents(wc)
    if (!tab || tabs.view(tab.id)?.webContents !== wc) return
    if (state === 'frame-draft') {
      if (!frame.parent || tabs.liveState(tab.id)?.formEdited) return
    } else {
      if (origin !== undefined && origin !== frame.origin) return
      if (frame.parent && (!origin || !/^https?:\/\//.test(origin))) return
      if (!state || typeof state.camera !== 'boolean' || typeof state.microphone !== 'boolean' || typeof state.sharing !== 'boolean') return
    }
    tabs.setLiveState(tab.id, frame, state)
  })
  ipcMain.on('swipe-frame-wheel', (event, x: number, y: number, consumed: boolean) => {
    const frame = event.senderFrame
    if (!frame || !frame.parent || frame.top !== event.sender.mainFrame || !Number.isFinite(x) || !Number.isFinite(y)) return
    if (tabs.tabForWebContents(event.sender)) event.sender.send('swipe-frame-wheel', x, y, consumed === true)
  })
  ipcMain.on('swipe-nav', (event, { progress, done }: { progress: number; done: boolean }) => {
    const tab = tabs.tabForWebContents(event.sender)
    if (tab) windows.forTab(tab.id)?.swipeNavigate(tab.id, progress, done)
  })
  ipcMain.on('tab-edge', (event, side: 'left' | 'right') => {
    const wc = event.sender
    if (side !== store.state.settings.sidebarPosition || wc.isDestroyed() || event.senderFrame !== wc.mainFrame) return
    const tab = tabs.tabForWebContents(wc)
    if (!tab) return
    const view = tabs.view(tab.id)
    const win = windows.forTab(tab.id)
    // A late mousemove can arrive after the page lost its slot to another Space.
    if (view?.webContents !== wc || !view.getVisible() || !win?.isShowing(tab.id) || !win.shownTabIds().includes(tab.id)) return
    win.edgeHover()
  })
  ipcMain.handle('copy-quote', (event, text: string) => {
    if (event.senderFrame !== event.sender.mainFrame || !store.state.settings.sharedQuotes) return
    const tab = tabs.tabForWebContents(event.sender)
    if (tab) return tabs.copyQuote(tab.id, text)
  })
  ipcMain.handle('open-peek-url', (event, url: string) => {
    const tab = tabs.tabForWebContents(event.sender)
    const win = tab && windows.forTab(tab.id)
    if (win && event.senderFrame === event.sender.mainFrame && win.isShowing(tab.id) && typeof url === 'string' && /^https?:/i.test(url) && URL.canParse(url)) win.openPeek(url)
  })
  ipcMain.handle('open-little-url', (event, url: string) => {
    if (!event.sender.session.isPersistent() || store.state.settings.littleArcOptionCmdClick === false) return
    const tab = tabs.tabForWebContents(event.sender)
    if (!tab || store.privateWindowFor(event.sender) !== undefined) return
    if (typeof url === 'string' && /^https?:/i.test(url) && URL.canParse(url)) windows.createLittle({ url, profileId: tab.profileId })
  })
  ipcMain.on('window-drag-move', (event, { dx, dy }: { dx: number; dy: number }) => {
    if (!store.state.settings.dragFromTopOfWebpages) return
    const tab = tabs.tabForWebContents(event.sender)
    const win = tab ? windows.forTab(tab.id) : null
    if (!win || win.win.isFullScreen()) return
    const [x, y] = win.win.getPosition()
    // + 0: Math.round gives -0 just under zero, and setPosition throws on -0.
    win.win.setPosition(Math.round(x + dx) + 0, Math.round(y + dy) + 0)
  })
  registerAutomation((win, action, tabId, spaceId) => {
    const ctx = { sender: win.shell.webContents, win }
    if (typeof action === 'object') handlers['tab.move']!({ tabId, ...action }, ctx)
    else if (action === 'unsplit') handlers['split.remove']!({ tabId }, ctx)
    else if (action === 'move') handlers['tab.moveToSpace']!({ tabId, spaceId }, ctx)
    else if (action === 'pin') handlers['tab.pin']!({ tabId, spaceId }, ctx)
    else if (action === 'favorite') handlers['tab.favorite']!({ tabId }, ctx)
    else if (action === 'unfavorite') handlers['tab.unfavorite']!({ tabId }, ctx)
    else handlers['tab.unpin']!({ tabId }, ctx)
  })
  setDispatcher((win, name, payload) => {
    if (!canTargetSelection(win, name, payload)) return
    const handler = handlers[name as ActionName] as Handler<ActionName> | undefined
    Promise.resolve(handler?.(pageTarget(win, name, payload) as never, { sender: win.shell.webContents, win })).catch((err) => console.error(name, err))
  })
}
