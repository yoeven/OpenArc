import { cleanPoint, missingSidebar, type SidebarPoint, snapshot, applyEntry, changesSince, repairReferences, regularRecentIds, type UndoEntry } from './tabHistory'
import { selectionSpaceId } from '@shared/sidebar'
import { isUiDocument } from './uiSecurity'
import { app, nativeTheme, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppState, Download, Profile, Rect, Settings, SiteDataPolicy, Space, StatePatch, Tab, WindowState } from '@shared/types'
import { cookiePattern } from '@shared/cookiePatterns'
import { cookieDomain } from '@shared/domains'
import { DEFAULT_THEME } from '@shared/theme'
import { cleanSiteSearches, SEARCH_ENGINES, shownUrl } from '@shared/urls'
import { timed } from './perf'
import { replaceable } from './selfUpdate'

export const uid = (): string => randomUUID().replace(/-/g, '').slice(0, 12)

export const DEFAULT_SETTINGS: Settings = {
  searchEngine: 'google',
  archiveAfter: '12h',
  sidebarPosition: 'left',
  sidebarWidth: 242,
  appearance: 'system',
  openExternalLinksInLittleArc: true,
  littleArcGlobalShortcut: true,
  littleArcOptionCmdClick: true,
  archiveLittleArcsAfter: '1h',
  peekEnabled: true,
  peekOnShiftClick: true,
  autoPip: true,
  developerModeOnLocalhost: true,
  localDevModeOverrides: {},
  devModeSites: [],
  showUrlInSidebar: true,
  hibernateAfterMinutes: 60,
  siteZoom: {},
  allowPopups: false,
  defaultExtensionsInstalled: {},
  downloadPath: null,
  askWhereToSave: false,
  onboarded: false,
  promptedDefaultBrowser: false,
  shortcuts: {},
  autoUpdate: true,
  warnBeforeQuit: true,
  searchSuggestions: true,
  restoreSession: true,
  defaultZoom: 1,
  spellcheck: true,
  spellcheckLanguages: [],
  hardwareAcceleration: true,
  proxy: { mode: 'system', server: '' },
  pinnedExtensions: [],
  keepActiveSites: [],
  thirdPartyCookies: 'incognito',
  httpsFirst: false,
  secureDns: { enabled: true, server: '' },
  blockedPermissions: [],
  fontSize: 16,
  preferredLanguages: [],
  passkeysEnabled: true,
  confirmProfileMove: true,
  dragFromTopOfWebpages: true,
  showFullUrlInToolbar: false,
  sharedQuotes: false,
  shareThemeData: true,
  translateEnabled: true,
  translateTarget: null,
  translateAlwaysLanguages: [],
  translateNeverSites: [],
  autofillAddresses: true,
  passwordOffers: true,
  passwordSuggestions: true,
  autofillCards: true,
  autofillCardAuth: false
}

/** Both are plain X.Y.Z versions and the first is higher. */
function newerVersion(version: string, than: unknown): boolean {
  if (typeof than !== 'string' || ![version, than].every(v => /^\d+\.\d+\.\d+$/.test(v))) return false
  const [a, b] = [version, than].map(v => v.split('.').map(Number))
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0
}

function defaultState(): AppState {
  const profileId = 'default'
  const space: Space = { id: uid(), name: 'Personal', icon: '✦', profileId, theme: { ...DEFAULT_THEME } }
  const updatable = !!app.isPackaged && !['oa-isolated-test', 'oa-visible-test', 'use-mock-keychain'].some(flag => app.commandLine.hasSwitch(flag))
  const feed = updatable && existsSync(join(process.resourcesPath, 'app-update.yml'))
  return {
    profiles: [{ id: profileId, name: 'Default', partition: 'persist:profile-default' }],
    spaces: [space],
    tabs: {},
    folders: {},
    splits: {},
    windows: {},
    archive: [],
    downloads: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    extensions: {},
    lastSession: { mru: [], activeSpaceId: space.id, activeTabBySpace: {}, sidebarCollapsed: false, bounds: null },
    canUndo: false,
    canRedo: false,
    isDefaultBrowser: false,
    platform: process.platform,
    appVersion: app.getVersion(),
    hasUpdateFeed: feed,
    selfUpdates: updatable && !feed && replaceable(),
    updateReady: null,
    updatedTo: null,
    updateCheckedAt: 0
  }
}

const RUNTIME_TAB_FIELDS: Partial<Tab> = {
  live: false,
  loading: false,
  audible: false,
  siteMuted: false,
  canGoBack: false,
  canGoForward: false,
  crashed: false,
  failure: undefined,
  webContentsId: null,
  media: null,
  recording: null,
  certError: false,
  devErrors: undefined,
  uncommitted: undefined,
  translate: undefined
}

type Listener = (patch: StatePatch | null) => void

const ENTRY_KEYS = ['tabs', 'folders', 'splits', 'windows'] as const
type EntryKey = (typeof ENTRY_KEYS)[number]
const isEntryKey = (k: string): k is EntryKey => (ENTRY_KEYS as readonly string[]).includes(k)

/** Cheap change signature; archive entries are immutable so ends + length identify the list. */
function signature(key: keyof AppState, value: unknown): string {
  if (key === 'archive') {
    const list = value as AppState['archive']
    return `${list.length}:${list[0]?.id ?? ''}:${list[list.length - 1]?.id ?? ''}`
  }
  return JSON.stringify(value)
}

const record = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value)

function validSession(data: Partial<AppState> | null): boolean {
  if (!data || !record(data) || (data.settings !== undefined && !record(data.settings))) return false
  if (data.settings && Object.keys(data).length === 1) return true
  const rows = (v: unknown): boolean => Array.isArray(v) && v.every((row) => typeof row?.id === 'string' && row.id.length > 0)
  const unique = (v?: { id: string }[]): boolean => !!v && rows(v) && new Set(v.map(row => row.id)).size === v.length
  // A map key is sufficient to restore a missing row ID. Profiles and Spaces have no such fallback.
  const records = (v?: object): boolean => !!v && record(v) && Object.entries(v).every(([id, row]) => id.length > 0 && record(row))
  return unique(data.spaces) && unique(data.profiles) && records(data.tabs) && records(data.folders ?? {}) &&
    records(data.splits ?? {}) && rows(data.downloads ?? []) && rows(data.archive ?? [])
}

export function isArchiveAfter(value: unknown): value is Settings['archiveAfter'] {
  return value === '12h' || value === '24h' || value === '7d' || value === '30d' || value === 'never'
}

function restoredSettings(defaults: Settings, saved?: Settings): Settings {
  const settings = { ...defaults, ...saved }
  for (const key of Object.keys(defaults) as (keyof Settings)[]) {
    const value = settings[key]
    const fallback = defaults[key]
    if (Array.isArray(fallback)) {
      Reflect.set(settings, key, Array.isArray(value) ? value.filter(item => typeof item === 'string') : [])
    } else if (fallback === null) {
      if (typeof value !== 'string') Reflect.set(settings, key, null)
    } else if (typeof fallback === 'object' ? !record(value) : typeof value !== typeof fallback) {
      Reflect.set(settings, key, fallback)
    }
  }
  if (settings.siteSearches !== undefined) settings.siteSearches = cleanSiteSearches(settings.siteSearches)
  if (!Object.hasOwn(SEARCH_ENGINES, settings.searchEngine)) settings.searchEngine = defaults.searchEngine
  // Missing timers use fresh defaults. A damaged timer must never turn archiving back on.
  if (saved && Object.hasOwn(saved, 'archiveAfter') && !isArchiveAfter(saved.archiveAfter)) settings.archiveAfter = 'never'
  if (saved && Object.hasOwn(saved, 'archiveLittleArcsAfter') && !['1h', '12h', '24h', 'never'].includes(saved.archiveLittleArcsAfter)) settings.archiveLittleArcsAfter = 'never'
  if (!['left', 'right'].includes(settings.sidebarPosition)) settings.sidebarPosition = defaults.sidebarPosition
  if (!['allow', 'incognito', 'block', 'filter'].includes(settings.thirdPartyCookies)) settings.thirdPartyCookies = defaults.thirdPartyCookies
  if (!Number.isFinite(settings.sidebarWidth) || settings.sidebarWidth < 180 || settings.sidebarWidth > 420) settings.sidebarWidth = defaults.sidebarWidth
  if (!Number.isInteger(settings.fontSize) || settings.fontSize < 6 || settings.fontSize > 72) settings.fontSize = defaults.fontSize
  if (!Number.isFinite(settings.hibernateAfterMinutes) || settings.hibernateAfterMinutes < 0) settings.hibernateAfterMinutes = defaults.hibernateAfterMinutes
  const validZoom = (zoom: number): boolean => typeof zoom === 'number' && zoom >= 0.25 && zoom <= 5
  if (!validZoom(settings.defaultZoom)) settings.defaultZoom = defaults.defaultZoom
  for (const [host, zoom] of Object.entries(settings.siteZoom)) if (!validZoom(zoom)) delete settings.siteZoom[host]
  if (Array.isArray(settings.translateNeverLanguages)) settings.translateNeverLanguages = settings.translateNeverLanguages.filter(item => typeof item === 'string')
  else delete settings.translateNeverLanguages
  for (const key of ['frameGap', 'frameRadius', 'swipeThreshold'] as const) {
    const value = settings[key]
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || (key !== 'swipeThreshold' && value > 100))) delete settings[key]
  }
  for (const key of ['pipPlacement', 'callPipPlacement'] as const) {
    const placement = settings[key]
    if (placement !== undefined && (!placement || !restoredBounds({ x: placement.x ?? 0, y: placement.y ?? 0, width: placement.width, height: placement.height }))) delete settings[key]
  }
  if (settings.littleSize !== undefined && (!settings.littleSize || !restoredBounds({ x: 0, y: 0, width: settings.littleSize.width, height: settings.littleSize.height }))) delete settings.littleSize
  for (const [host, enabled] of Object.entries(settings.localDevModeOverrides ?? {})) if (typeof enabled !== 'boolean') delete settings.localDevModeOverrides![host]
  if (!['system', 'light', 'dark'].includes(settings.appearance)) settings.appearance = defaults.appearance
  if (!['system', 'direct', 'manual'].includes(settings.proxy.mode) || typeof settings.proxy.server !== 'string') settings.proxy = defaults.proxy
  if (typeof settings.secureDns.enabled !== 'boolean' || typeof settings.secureDns.server !== 'string') settings.secureDns = defaults.secureDns
  for (const [id, value] of Object.entries(settings.shortcuts)) if (typeof value !== 'string') delete settings.shortcuts[id]
  for (const [id, value] of Object.entries(settings.defaultExtensionsInstalled)) {
    if (Array.isArray(value)) settings.defaultExtensionsInstalled[id] = value.filter(item => typeof item === 'string')
    else delete settings.defaultExtensionsInstalled[id]
  }
  if ('soundEffects' in settings) delete settings.soundEffects
  return settings
}

const validCookieException = (value: unknown): value is string => typeof value === 'string' && cookiePattern(value) === value

function validExitPolicy(policy: SiteDataPolicy): boolean {
  // Losing even one keep exception can turn a damaged preference into a wider deletion.
  return record(policy) && Object.keys(policy).length === 2 && (policy.mode === 'allow' || policy.mode === 'clear') &&
    Array.isArray(policy.domains) && [...policy.domains].every(domain => typeof domain === 'string' && cookieDomain(domain) === domain)
}

function restoreCookieRules(profile: Profile): void {
  const rules = profile.cookieRules
  if (!rules || !record(rules) || profile.partition !== 'persist:profile-' + profile.id) {
    delete profile.cookieRules
    return
  }
  if (typeof rules.doNotTrack !== 'boolean') delete rules.doNotTrack
  if (Array.isArray(rules.exceptions)) rules.exceptions = [...new Set(rules.exceptions.filter(validCookieException))]
  else delete rules.exceptions
  if (rules.onExit !== undefined) {
    if (validExitPolicy(rules.onExit)) rules.onExit.domains = [...new Set(rules.onExit.domains)]
    else delete rules.onExit
  }
}

function restoreOwners(state: AppState, base: AppState): void {
  const { profiles, spaces, settings } = state
  const index = profiles.findIndex(p => p.id === 'default')
  if (index < 0) profiles.unshift(base.profiles[0])
  else if (index > 0) profiles.unshift(profiles.splice(index, 1)[0])
  const owners = new Map<string, Profile>()
  const used = new Set<string>()
  for (const profile of profiles) {
    owners.set(profile.id, profile)
    // Chromium partitions and profile files must agree, including on case-insensitive volumes.
    if (!/^[a-z0-9_-]+$/i.test(profile.id) || used.has(profile.id.toLowerCase()) || Object.hasOwn(Object.prototype, profile.id)) profile.id = uid()
    used.add(profile.id.toLowerCase())
    restoreCookieRules(profile)
    profile.partition = 'persist:profile-' + profile.id
    if (typeof profile.name !== 'string' || !profile.name.trim()) profile.name = profile.id === 'default' ? 'Default' : 'Recovered Profile'
    // Copy the old shared choice once so a migration cannot silently remove a block.
    if (profile.id !== 'default') {
      if (!Array.isArray(profile.blockedPermissions)) profile.blockedPermissions = [...settings.blockedPermissions]
      if (typeof profile.allowPopups !== 'boolean') profile.allowPopups = settings.allowPopups
    }
    if (profile.archiveAfter !== undefined && !isArchiveAfter(profile.archiveAfter)) profile.archiveAfter = 'never'
  }
  const recovered = new Set<string>()
  const owner = (key: string): Profile => {
    const known = owners.get(key)
    if (known) return known
    // Older versions could leave Favorites behind after profile deletion. Keep the tabs,
    // without opening the deleted partition or silently switching them to Default.
    const id = uid()
    const profile: Profile = { id, name: 'Recovered Profile ' + (recovered.size + 1), partition: 'persist:profile-' + id, archiveAfter: 'never', blockedPermissions: [...settings.blockedPermissions], allowPopups: false }
    profiles.push(profile)
    owners.set(key, profile)
    recovered.add(id)
    return profile
  }
  const bySpace = new Map<string, Profile>()
  for (const space of spaces) {
    const profile = owner(space.profileId || 'default')
    bySpace.set(space.id, profile)
    space.profileId = profile.id
  }
  const represented = new Set(spaces.map(sp => sp.profileId))
  for (const tab of Object.values(state.tabs)) {
    const profile = tab.profileId ? owner(tab.profileId) : bySpace.get(tab.spaceId ?? '') ?? profiles[0]
    tab.profileId = profile.id
    if (!represented.has(profile.id) && (tab.location !== 'favorite' || recovered.has(profile.id))) {
      spaces.push({ ...base.spaces[0], id: uid(), name: profile.name, profileId: profile.id })
      represented.add(profile.id)
    }
  }
  for (const entry of state.archive) entry.profileId = owners.get(entry.profileId)?.id ?? entry.profileId
  for (const item of state.downloads ?? []) if (item.profileId) item.profileId = owners.get(item.profileId)?.id ?? item.profileId
}

function restoredBounds(bounds?: Rect | null): Rect | null {
  if (!bounds) return null
  // Electron takes signed 32-bit coordinates, including negative origins on other displays.
  const { x, y, width, height } = bounds
  if (![x, y, width, height].every(v => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) || width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

export type RecoveryWindow = Pick<WindowState, 'profileId' | 'activeSpaceId' | 'activeTabBySpace' | 'sidebarCollapsed' | 'mru'> & { kind: 'main'; bounds: Rect | null }

// Only regular windows have durable selections. Peek, browser UI and native window IDs are process-local.
function recoveryWindow(state: AppState, row: WindowState | RecoveryWindow, bounds?: Rect | null): RecoveryWindow | undefined {
  if (row?.kind !== 'main' || !record(row.activeTabBySpace)) return
  const active = state.spaces.find(sp => sp.id === row.activeSpaceId)
  const space = active?.draft ? state.spaces.find(sp => sp.id === active.returnTo) : active
  if (!space || space.draft || space.profileId !== row.profileId) return
  const selections: [string, string | null][] = []
  for (const [spaceId, id] of Object.entries(row.activeTabBySpace)) {
    const target = state.spaces.find(sp => sp.id === spaceId && !sp.draft)
    if (!target) continue
    const tab = typeof id === 'string' && state.tabs[id]
    const valid = tab && tab.windowScope === null && tab.profileId === target.profileId && (selectionSpaceId(state, tab) ?? spaceId) === spaceId
    selections.push([spaceId, valid ? tab.id : null])
  }
  return {
    kind: 'main', profileId: space.profileId, activeSpaceId: space.id,
    activeTabBySpace: Object.fromEntries(selections), sidebarCollapsed: row.sidebarCollapsed === true,
    mru: regularRecentIds(state.tabs, Array.isArray(row.mru) ? row.mru : []), bounds: restoredBounds(bounds)
  }
}

type SidebarChoice = { id: string; profileId: string; time: number; tabs: number; folders: number; spaces: number; signature: string }

function choice(p: SidebarPoint): SidebarChoice {
  const signature = JSON.stringify([p.id, ...[p.spaces, p.folders, p.tabs, p.splits].map(rows => rows.map(row => row.id))])
  return { id: p.id, profileId: p.profileId, time: p.time, spaces: p.spaces.length, folders: p.folders.length, tabs: p.tabs.length, signature }
}

const pointSizes = new WeakMap<SidebarPoint, number>()
const recentPoint = (p: SidebarPoint): boolean => p.time >= Date.now() - 30 * 86400000

function boundedPoints(points: SidebarPoint[]): SidebarPoint[] {
  let remaining = 2 * 1024 * 1024
  return points.filter(recentPoint).filter(p => {
    const bytes = pointSizes.get(p) ?? Buffer.byteLength(JSON.stringify(p))
    pointSizes.set(p, bytes)
    if (bytes > remaining) return false
    remaining -= bytes
    return true
  }).slice(0, 10)
}

type SavedState = Partial<AppState> & { sidebarRecovery?: SidebarPoint[]; pendingProfileDeletions?: string[]; recoveryWindows?: RecoveryWindow[] }
let savedState: SavedState | null | undefined

/** state.json as the last run left it, parsed once: the GPU switch needs one setting before the app is ready, and load() needs the rest. */
export function readSavedState(): SavedState | null {
  if (savedState !== undefined) return savedState
  const file = join(app.getPath('userData'), 'state.json')
  for (const path of [file, file + '.bak']) {
    if (!existsSync(path)) continue
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      if (!validSession(data)) throw new Error('Invalid session')
      // An older recovery copy can predate an opt-out or a new keep exception.
      if (path !== file) for (const profile of data.profiles ?? []) {
        if (record(profile.cookieRules)) delete profile.cookieRules.onExit
      }
      savedState = data
      break
    } catch (err) {
      console.error('Failed to load session', err)
      if (path === file) {
        try {
          renameSync(path, path + '.invalid-' + Date.now())
        } catch (error) {
          console.error('Could not preserve damaged session', error)
        }
      }
    }
  }
  savedState ??= null
  return savedState
}

// Saved zoom hosts are browsing data. Settings fetches them for its own session via browser.zoomLevels.
function rendererFields<T extends Partial<AppState>>(state: T): T {
  if (!state.settings && !state.profiles) return state
  const result = { ...state }
  if (state.settings) result.settings = { ...state.settings, siteZoom: {} }
  if (state.profiles) result.profiles = state.profiles.map(profile => {
    if (!profile.siteZoom && !profile.cookieRules) return profile
    const { siteZoom, cookieRules, ...visible } = profile
    return visible
  })
  return result
}

/** The last save is already on disk, so a link to it is too. Some volumes only take a copy. */
function linked(from: string, to: string): boolean {
  try {
    linkSync(from, to)
    return true
  } catch {
    return false
  }
}

type ReopenRedo = { profileId: string; tabId: string; close: () => void }

type RendererTarget = { hudWindow?: number; pages?: ReadonlyMap<string, string> }

class Store {
  state: AppState = defaultState()
  deferDormantIcons = false
  private file = ''
  private targets = new Map<WebContents, RendererTarget>()
  private broadcastQueued = false
  private persistTimer: NodeJS.Timeout | null = null
  private acting = false
  private revision = 0
  private undoStack: UndoEntry[] = []
  /** How many undo points were ever recorded. */
  checkpoints = 0
  private redoStack: (UndoEntry | ReopenRedo)[] = []
  private listeners = new Set<Listener>()
  private sentKeys = new Map<string, string>()
  private sentEntries = new Map<EntryKey, Map<string, string>>()
  /** Tabs changed through patchTab since the last broadcast; null once update() ran, which may have touched any of them. */
  private dirtyTabs: Set<string> | null = null
  private windowsChanged = false
  private privateDownloads = new Map<number, Download[]>()
  private lastDownloads?: Download[]
  privateWindowFor: (wc: WebContents) => number | undefined = () => undefined

  downloadsFor(id?: number): Download[] {
    return id === undefined ? this.state.downloads : this.privateDownloads.get(id) ?? []
  }

  private privateOwner(tab: Tab): number | undefined {
    const id = tab.windowScope
    return id !== null && this.state.windows[id]?.kind === 'incognito' ? id : undefined
  }

  private visibleEntries(entries: StatePatch['entries'], owner?: number): StatePatch['entries'] {
    const { tabs, windows, splits, folders } = entries
    const visible = (t: Tab) => this.privateOwner(t) === owner
    const result: StatePatch['entries'] = {}
    if (tabs) result.tabs = Object.fromEntries(Object.entries(tabs).filter(([, tab]) => !tab || visible(tab)))
    if (windows) result.windows = Object.fromEntries(Object.entries(windows).filter(([, w]) => !w || (w.kind === 'incognito' ? w.id : undefined) === owner))
    if (splits) result.splits = Object.fromEntries(Object.entries(splits).filter(([, split]) => !split || split.tabIds.every((id) => this.state.tabs[id] && visible(this.state.tabs[id]))))
    if (folders && owner === undefined) result.folders = folders
    return result
  }

  // Even hidden Spaces mount images. A blank startup must not contact sites for saved icons.
  private rendererEntries<T extends StatePatch['entries']>(entries: T): T {
    if (!entries.tabs) return entries
    let tabs: StatePatch['entries']['tabs']
    for (const [id, tab] of Object.entries(entries.tabs)) {
      if (!tab) continue
      const deferred = this.deferDormantIcons && !tab.webContentsId && !!tab.favicon && /^https?:/i.test(tab.favicon)
      if (!deferred && !tab.uncommitted) continue
      tabs ??= { ...entries.tabs }
      tabs[id] = { ...tab, url: shownUrl(tab), favicon: deferred ? null : tab.favicon }
    }
    return tabs ? { ...entries, tabs } : entries
  }

  /** Keep row identity and placement shared while each window sees its own page state. */
  private localEntries<T extends StatePatch['entries']>(entries: T, pages?: ReadonlyMap<string, string>): T {
    if (!entries.tabs || !pages?.size) return entries
    let tabs: StatePatch['entries']['tabs']
    for (const [id, pageId] of pages) {
      if (!(id in entries.tabs || pageId in entries.tabs)) continue
      const row = this.state.tabs[id]
      const page = this.state.tabs[pageId]
      if (!row || !page || row.profileId !== page.profileId) continue
      tabs ??= { ...entries.tabs }
      tabs[id] = {
        ...page, id, sharedTabId: undefined, windowScope: null, arcItemId: row.arcItemId, arcItemAliases: row.arcItemAliases,
        spaceId: row.spaceId, location: row.location, folderId: row.folderId, order: row.order,
        splitId: row.splitId, createdAt: row.createdAt, customTitle: row.customTitle, customIcon: row.customIcon,
        savedTitle: row.savedTitle, savedUrl: row.savedUrl
      }
    }
    return tabs ? { ...entries, tabs } : entries
  }

  // Project only the document overrides during typing. Search still filters rows by window and profile.
  tabsForSearch(wc: WebContents): AppState['tabs'] {
    const { tabs } = this.localEntries(this.state, this.targets.get(wc)?.pages)
    const waiting = Object.values(tabs).filter(tab => tab.uncommitted)
    return waiting.length ? { ...tabs, ...Object.fromEntries(waiting.map(tab => [tab.id, { ...tab, url: shownUrl(tab) }])) } : tabs
  }

  stateFor(wc: WebContents): AppState {
    const s = this.rendererEntries(this.localEntries(rendererFields(this.state), this.targets.get(wc)?.pages))
    const hud = this.targets.get(wc)?.hudWindow
    if (hud !== undefined) {
      const win = s.windows[hud]
      return {
        ...s, windows: win ? { [hud]: win } : {}, tabs: {}, folders: {}, splits: {}, extensions: {}, downloads: [], archive: [],
        lastSession: { ...s.lastSession, mru: [], activeTabBySpace: {} }
      }
    }
    if (!Object.values(s.windows).some((w) => w.kind === 'incognito')) return s
    const owner = this.privateWindowFor(wc)
    const visible = this.visibleEntries(s, owner)
    const state = { ...s, ...visible } as AppState
    if (owner === undefined) return state
    return { ...state, lastSession: { ...state.lastSession, mru: [], activeTabBySpace: {} }, downloads: this.downloadsFor(owner), archive: [], extensions: {}, folders: {}, canUndo: false, canRedo: false }
  }

  private patchFor(patch: StatePatch, owner?: number): StatePatch | null {
    const entries = this.visibleEntries(patch.entries, owner)
    // Empty maps are required in snapshots, but in patches they make each renderer copy the entire map.
    for (const key of ENTRY_KEYS) {
      const changes = entries[key]
      if (changes && !Object.keys(changes).length) delete entries[key]
    }
    let set = patch.set
    if (owner !== undefined) {
      set = { ...set }
      if (set.lastSession) set.lastSession = { ...set.lastSession, mru: [], activeTabBySpace: {} }
      delete set.archive
      delete set.extensions
      delete set.downloads
      delete set.canUndo
      delete set.canRedo
    }
    return Object.keys(entries).length || Object.keys(set).length ? { entries, set } : null
  }

  setDownload(d: Download, owner?: number): void {
    if (owner !== undefined && !this.state.windows[owner]) return
    if (d.profileId && this.pendingProfileDeletions.has(d.profileId)) return
    const list = this.downloadsFor(owner)
    if (owner !== undefined) this.privateDownloads.set(owner, list)
    const i = list.findIndex((row) => row.id === d.id)
    if (i < 0) list.unshift(d)
    else list[i] = d
    for (const [wc, opts] of this.targets) {
      if (opts.hudWindow === undefined && isUiDocument(wc) && this.privateWindowFor(wc) === owner) wc.send('statePatch', { set: {}, entries: {}, download: d })
    }
    if (owner === undefined && (i < 0 || d.state !== 'progressing')) this.schedulePersist()
  }

  clearPrivateDownloads(id: number, closing = false, since = 0): void {
    if (closing) return void this.privateDownloads.delete(id)
    const downloads = this.downloadsFor(id).filter((d) => d.state === 'progressing' || d.state === 'paused' || d.canResume || d.startedAt < since)
    this.privateDownloads.set(id, downloads)
    for (const [wc, opts] of this.targets) {
      if (opts.hudWindow === undefined && isUiDocument(wc) && this.privateWindowFor(wc) === id) wc.send('statePatch', { set: { downloads }, entries: {} })
    }
  }

  private writing = false
  private dirty = false
  private replaceBackup = false
  private pendingProfileDeletions = new Set<string>()
  private placements = new WeakMap<WindowState, { bounds: Rect; focus: number }>()
  private focusSequence = 0
  recoveryWindows?: RecoveryWindow[]

  load(): void {
    const dir = app.getPath('userData')
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'state.json')
    const data = readSavedState()
    savedState = null
    if (!data) return
    const { pendingProfileDeletions, recoveryWindows, sidebarRecovery, ...saved } = data
    try {
      const base = defaultState()
      this.state = {
        ...base,
        ...saved,
        settings: restoredSettings(base.settings, saved.settings),
        lastSession: {
          activeSpaceId: saved.lastSession?.activeSpaceId ?? null,
          activeTabBySpace: saved.lastSession?.activeTabBySpace ?? {},
          mru: saved.lastSession?.mru ?? [],
          sidebarCollapsed: saved.lastSession?.sidebarCollapsed === true,
          bounds: restoredBounds(saved.lastSession?.bounds)
        },
        folders: saved.folders ?? {},
        splits: saved.splits ?? {},
        archive: saved.archive ?? [],
        windows: {},
        extensions: {},
        canUndo: false,
        canRedo: false,
        platform: process.platform,
        appVersion: app.getVersion(),
        hasUpdateFeed: base.hasUpdateFeed,
        selfUpdates: base.selfUpdates,
        updateReady: null,
        // Versions before 1.0.0 didn't save theirs.
        updatedTo: newerVersion(base.appVersion, saved.appVersion ?? (app.isPackaged ? '0.0.0' : null)) || saved.updatedTo === base.appVersion ? base.appVersion : null,
        updateCheckedAt: typeof saved.updateCheckedAt === 'number' ? saved.updateCheckedAt : 0
      }
      if (!this.state.profiles?.length) this.state.profiles = base.profiles
      if (!this.state.spaces?.length) this.state.spaces = base.spaces
      const session = this.state.lastSession
      if (!record(session.activeTabBySpace)) session.activeTabBySpace = {}
      const draft = this.state.spaces.find(sp => sp.draft && sp.id === session.activeSpaceId)
      if (draft?.returnTo) session.activeSpaceId = draft.returnTo
      if (this.state.spaces.some(sp => !sp.draft)) this.state.spaces = this.state.spaces.filter(sp => !sp.draft)
      else for (const sp of this.state.spaces) delete sp.draft
      for (const sp of this.state.spaces) {
        if (typeof sp.name !== 'string' || !sp.name.trim()) sp.name = 'New Space'
        if (typeof sp.icon !== 'string') sp.icon = '●'
        const colors = sp.theme?.colors
        if (!Array.isArray(colors) || !colors.length || !colors.every(c => typeof c === 'string')) sp.theme = { ...DEFAULT_THEME }
      }
      for (const [id, f] of Object.entries(this.state.folders)) {
        f.id = id
        if (typeof f.name !== 'string' || !f.name.trim()) f.name = 'New Folder'
        if (typeof f.customIcon !== 'string') delete f.customIcon
      }
      for (const [id, split] of Object.entries(this.state.splits)) {
        split.id = id
        if (typeof split.title !== 'string') delete split.title
        if (!Array.isArray(split.tabIds)) split.tabIds = []
        if (!Array.isArray(split.sizes)) split.sizes = []
      }
      const restoreLabels = (page: Pick<Tab, 'title' | 'favicon'>, custom?: Pick<Tab, 'customTitle' | 'customIcon'>): void => {
        if (typeof page.title !== 'string') page.title = ''
        if (typeof page.favicon !== 'string') page.favicon = null
        if (!custom) return
        if (typeof custom.customTitle !== 'string') custom.customTitle = null
        if (typeof custom.customIcon !== 'string') delete custom.customIcon
      }
      for (const [id, t] of Object.entries(this.state.tabs)) {
        if (t.windowScope != null) {
          delete this.state.tabs[id]
          continue
        }
        Object.assign(t, RUNTIME_TAB_FIELDS, { id, windowScope: null })
        restoreLabels(t, t)
        if (typeof t.savedTitle !== 'string') t.savedTitle = null
        if (typeof t.savedUrl !== 'string') t.savedUrl = null
        if (typeof t.url !== 'string') t.url = t.savedUrl ?? 'about:blank'
        if (!['today', 'pinned', 'favorite'].includes(t.location)) t.location = 'today'
        t.folderId ??= null
      }
      for (const entry of this.state.archive) {
        if (typeof entry.url !== 'string') entry.url = 'about:blank'
        if (entry.reopen && typeof entry.reopen.id !== 'string') delete entry.reopen
        restoreLabels(entry, entry.reopen)
      }
      restoreOwners(this.state, base)
      // Older sessions only recorded timestamps. Recover their order once, without waking any pages.
      if (!Array.isArray(saved.lastSession?.mru)) {
        this.state.lastSession.mru = Object.values(this.state.tabs)
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.createdAt - a.createdAt)
          .map((t) => t.id)
      }
      repairReferences(this.state)
      if (Array.isArray(sidebarRecovery)) {
        this.sidebarRecovery = boundedPoints(sidebarRecovery.slice(0, 10).flatMap(raw => {
          const p = cleanPoint(raw)
          return p && this.state.profiles.some(profile => profile.id === p.profileId) ? [p] : []
        }))
      }
      if (Array.isArray(recoveryWindows)) {
        this.recoveryWindows = recoveryWindows.flatMap(row => recoveryWindow(this.state, row, row?.bounds) ?? [])
      }
      this.state.downloads = (this.state.downloads ?? []).map((d) =>
        d.state === 'progressing' || d.state === 'paused' || d.canResume ? { ...d, state: 'interrupted', canResume: false, secondsLeft: undefined } : d
      )
      if (Array.isArray(pendingProfileDeletions)) this.pendingProfileDeletions = new Set(pendingProfileDeletions.filter(id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id)))
    } catch (err) {
      this.state = defaultState()
      console.error('Failed to load state, starting fresh', err)
    }
  }

  get systemDark(): boolean {
    return nativeTheme.shouldUseDarkColors
  }

  update(fn: (s: AppState) => void, opts: { persist?: boolean } = {}): void {
    fn(this.state)
    this.dirtyTabs = null
    this.scheduleBroadcast()
    if (opts.persist !== false) this.schedulePersist()
  }

  updateWindow(id: number, fn: (w: WindowState) => void, persistSession: boolean): void {
    const w = this.state.windows[id]
    if (!w) return
    fn(w)
    if (persistSession) this.rememberWindow(w)
    this.windowsChanged = true
    this.scheduleBroadcast()
  }

  rememberWindow(w: WindowState, bounds?: Rect): void {
    if (w.kind !== 'main') return
    const session = this.state.lastSession
    session.mru = regularRecentIds(this.state.tabs, w.mru)
    session.activeSpaceId = w.activeSpaceId
    session.activeTabBySpace = { ...w.activeTabBySpace }
    session.sidebarCollapsed = w.sidebarCollapsed
    if (bounds) session.bounds = bounds
    this.schedulePersist()
  }

  rememberPlacement(w: WindowState, bounds: Rect, focused = false): void {
    if (w.kind !== 'main') return
    const focus = focused ? ++this.focusSequence : this.placements.get(w)?.focus ?? 0
    this.placements.set(w, { bounds, focus })
    this.schedulePersist()
  }

  private windowSnapshots(): RecoveryWindow[] {
    const s = this.state
    if (!s.settings.restoreSession || !s.settings.onboarded) return []
    // The blank recovery surface must not overwrite the interrupted windows while the decision is pending.
    if (this.recoveryWindows) return this.recoveryWindows.flatMap(row => recoveryWindow(s, row, row.bounds) ?? [])
    const focus = (w: WindowState) => this.placements.get(w)?.focus ?? 0
    return Object.values(s.windows).filter(w => w.kind === 'main').sort((a, b) => focus(b) - focus(a))
      .flatMap(w => recoveryWindow(s, w, this.placements.get(w)?.bounds) ?? [])
  }

  dismissRecovery(selection: WindowState['activeTabBySpace']): void {
    // A second interruption or fallback to the backup must respect Keep Blank and any newer selection.
    this.replaceBackup = true
    this.update(s => {
      if (s.lastSession.activeTabBySpace === selection) s.lastSession.activeTabBySpace = {}
    })
    this.persistNow()
  }

  /** Changes fields of one tab. Pages report titles, loading and audio constantly; the next broadcast then compares this tab instead of all of them. */
  patchTab(tabId: string, fields: Partial<Tab>, opts: { persist?: boolean } = {}): void {
    const tab = this.state.tabs[tabId]
    if (!tab) return
    let changed = false
    for (const [k, v] of Object.entries(fields)) {
      if ((typeof v === 'object' && v !== null) || (tab as unknown as Record<string, unknown>)[k] !== v) {
        changed = true
        break
      }
    }
    if (!changed) return
    Object.assign(tab, fields)
    this.dirtyTabs?.add(tabId)
    this.scheduleBroadcast()
    // A page can count seconds in its title. Every save writes the whole session.
    const label = Object.keys(fields).every((key) => key === 'title' || key === 'favicon')
    if (tab.windowScope === null && opts.persist !== false) this.schedulePersist(label ? 30_000 : 600)
  }

  private sidebarRecovery: SidebarPoint[] = []

  private savePoint(profileId: string, spaces: Space[], folders: SidebarPoint['folders'], tabs: Tab[], splits: SidebarPoint['splits']): void {
    const point = cleanPoint({
      id: uid(), time: Date.now(), profileId, spaces, folders, splits,
      tabs: tabs.filter(t => t.windowScope === null && !t.sharedTabId).map(t =>
        t.location === 'today' || !t.savedUrl ? t : { ...t, url: t.savedUrl, title: t.savedTitle ?? '' })
    })
    if (!point) return
    this.sidebarRecovery = boundedPoints([point, ...this.sidebarRecovery])
  }

  captureSpace(spaceId: string): void {
    const s = this.state
    const space = s.spaces.find(sp => sp.id === spaceId && !sp.draft)
    if (!space) return
    this.savePoint(space.profileId, [space], Object.values(s.folders).filter(f => f.spaceId === spaceId),
      Object.values(s.tabs).filter(t => t.spaceId === spaceId && t.profileId === space.profileId && t.location !== 'favorite'), Object.values(s.splits))
  }

  private captureRemoval(before: ReturnType<typeof snapshot>, entry: UndoEntry): void {
    if (entry.promotion) return
    const removed = entry.changes.filter(c => c.before && !c.after)
    const tabs = removed.filter(c => c.map === 'tabs').map(c => before.tabs[c.id])
    const folders = removed.filter(c => c.map === 'folders').map(c => before.folders[c.id])
    // A single Today tab already has Reopen Last Closed Tab and the Archive.
    if (!folders.length && (tabs.length === 0 || (tabs.length === 1 && tabs[0].location === 'today'))) return
    const owners = new Map(this.state.spaces.filter(sp => !sp.draft).map(sp => [sp.id, sp.profileId]))
    const profiles = new Set([...tabs.map(t => t.profileId), ...folders.map(f => owners.get(f.spaceId))])
    for (const profile of profiles) {
      if (!profile || !this.state.profiles.some(p => p.id === profile)) continue
      this.savePoint(profile, [], folders.filter(f => owners.get(f.spaceId) === profile),
        tabs.filter(t => t.profileId === profile && (t.location === 'favorite' || owners.get(t.spaceId!) === profile)), Object.values(before.splits))
    }
  }

  sidebarPoints(): SidebarChoice[] {
    return this.sidebarRecovery.filter(recentPoint).flatMap(point => {
      const missing = missingSidebar(this.state, point)
      return missing ? [choice(missing)] : []
    })
  }

  forgetSidebar(profileId: string, urls?: Set<string>, since = 0, until = Infinity): void {
    if (urls) {
      if (!urls.size) return
      urls = new Set(Array.from(urls, url => URL.parse(url)?.href ?? url))
    }
    let changed = false
    this.sidebarRecovery = this.sidebarRecovery.flatMap(point => {
      if (point.profileId !== profileId || point.time < since || point.time > until) return [point]
      if (urls && !point.tabs.some(t => urls.has(t.url))) return [point]
      changed = true
      if (!urls) return []
      const keep = cleanPoint({ ...point, tabs: point.tabs.filter(t => !urls.has(t.url)) })
      return keep ? [keep] : []
    })
    if (changed) this.retireBackup()
  }

  /** The recovery copy must not outlive a clear, and a save already in progress still holds the old data. */
  retireBackup(): void {
    this.replaceBackup = true
    this.revision++
    this.schedulePersist()
  }

  restoreSidebar(selected: SidebarChoice): boolean {
    const s = this.state
    const point = this.sidebarRecovery.find(p => p.id === selected.id && p.profileId === selected.profileId && recentPoint(p))
    const missing = point && missingSidebar(s, point)
    if (!missing || choice(missing).signature !== selected.signature) return false
    // Leave existing pages, newer names and window selections intact. Restored
    // tabs are cold until selected, just as after a normal app restart.
    const restored = new Set(missing.tabs.map(t => t.id))
    const splitIds = new Set(missing.splits.map(group => group.id))
    this.update(state => {
      state.spaces.push(...missing.spaces)
      for (const f of missing.folders) state.folders[f.id] = f
      for (const group of missing.splits) state.splits[group.id] = group
      for (const t of missing.tabs) state.tabs[t.id] = newTab({
        ...t, splitId: t.splitId && splitIds.has(t.splitId) ? t.splitId : null,
        savedUrl: t.location === 'today' ? null : t.url, savedTitle: t.location === 'today' ? null : t.title
      })
      state.archive = state.archive.filter(a => a.profileId !== selected.profileId || !a.reopen || !restored.has(a.reopen.id))
      repairReferences(state)
    })
    this.sidebarRecovery = this.sidebarRecovery.filter(p => p !== point)
    const changed = new Set([...restored, ...splitIds, ...missing.folders.map(f => f.id)])
    this.undoStack = this.undoStack.filter(entry => !entry.changes.some(c => changed.has(c.id)))
    this.redoStack = []
    this.syncUndo()
    return true
  }

  /** Nested synchronous edits (multi-select, splits and bulk close) share one undo entry. */
  action<T>(fn: () => T): T {
    if (this.acting) return fn()
    const before = snapshot(this.state)
    this.acting = true
    try {
      return fn()
    } finally {
      this.acting = false
      const entry = changesSince(before, this.state)
      if (entry.changes.length || entry.archived.length) {
        this.captureRemoval(before, entry)
        this.checkpoints++
        this.undoStack.push(entry)
        if (this.undoStack.length > 50) this.undoStack.shift()
        this.redoStack = []
        this.syncUndo()
      }
    }
  }

  private syncUndo(): void {
    this.update((s) => {
      s.canUndo = this.undoStack.length > 0
      s.canRedo = this.redoStack.length > 0
    })
  }

  /** A consumed or forgotten archive record must no longer be replayable by Undo. */
  removeArchived(matches: (entry: AppState['archive'][number]) => boolean): void {
    const removed = new Set(this.state.archive.filter(matches).map((a) => a.id))
    if (!removed.size) return
    const keep = (entry: UndoEntry | ReopenRedo): boolean => {
      if ('close' in entry) return true
      if (entry.left?.some((a) => removed.has(a.id))) return false
      const forgotten = entry.archived.filter((a) => removed.has(a.id))
      if (!forgotten.length) return true
      if (forgotten.length === entry.archived.length || forgotten.some((a) => !a.reopen)) return false
      // Keep the remaining tabs of a bulk close undoable.
      const ids = new Set(forgotten.map((a) => a.reopen!.id))
      entry.archived = entry.archived.filter((a) => !removed.has(a.id))
      entry.changes = entry.changes.filter((change) => change.map !== 'tabs' || !ids.has(change.id))
      return true
    }
    this.undoStack = this.undoStack.filter(keep)
    this.redoStack = this.redoStack.filter(keep)
    this.state.archive = this.state.archive.filter((a) => !removed.has(a.id))
    this.syncUndo()
  }

  clearUndo(): void {
    this.undoStack = []
    this.redoStack = []
    this.syncUndo()
  }

  canUndoIn(profileId: string): boolean {
    return !!this.undoStack.at(-1)?.archived.every((a) => a.profileId === profileId)
  }

  /** The step Undo or Redo would take, the tabs it removes and the ones it returns to another profile. Both kinds lose their page. */
  nextStep(redo = false): { entry: object; removed: string[]; moved: string[] } | undefined {
    const entry = (redo ? this.redoStack : this.undoStack).at(-1)
    if (!entry) return
    if ('close' in entry) return { entry, removed: [entry.tabId], moved: [] }
    const rows = entry.changes.filter((c) => c.map === 'tabs' && this.state.tabs[c.id])
    const next = (c: (typeof rows)[number]): Partial<Tab> | undefined => redo ? c.after : c.before
    return {
      entry,
      removed: rows.filter((c) => !next(c)).map((c) => c.id),
      moved: rows.filter((c) => (next(c)?.profileId ?? this.state.tabs[c.id].profileId) !== this.state.tabs[c.id].profileId).map((c) => c.id)
    }
  }

  /** `left` holds the pages in use that this removes, for the Archive. */
  undo(left: AppState['archive'] = []): void {
    const entry = this.undoStack.pop()
    if (!entry) return
    // The action may have opened a blank tab. Redo must return the page the user left.
    for (const change of entry.changes) {
      if (change.before) continue
      const row = this.state[change.map][change.id]
      change.after = row && structuredClone(row)
    }
    entry.left = left
    this.redoStack.push(entry)
    applyEntry(this.state, entry, 'before', RUNTIME_TAB_FIELDS)
    this.state.archive.unshift(...left)
    this.syncUndo()
  }

  canRedoIn(profileId: string): boolean {
    const entry = this.redoStack.at(-1)
    return !!entry && ('close' in entry ? entry.profileId === profileId : entry.archived.every(a => a.profileId === profileId))
  }

  pushRedo(profileId: string, tabId: string, close: () => void): void {
    this.redoStack.push({ profileId, tabId, close })
    this.syncUndo()
  }

  redo(): void {
    const entry = this.redoStack.pop()
    if (!entry) return
    if ('close' in entry) {
      const rest = this.redoStack
      entry.close()
      this.redoStack = rest
    } else {
      const { left } = entry
      if (left?.length) this.state.archive = this.state.archive.filter((a) => !left.includes(a))
      entry.left = undefined
      // A page can move on between Undo and Redo. Archive and later restore the one that closes now.
      for (const change of entry.changes) {
        const tab = change.map === 'tabs' && !change.after && this.state.tabs[change.id]
        if (!tab) continue
        change.before = structuredClone(tab)
        entry.archived = entry.archived.map((a) => a.reopen?.id === tab.id ? { ...a, url: tab.url, title: tab.customTitle ?? tab.title, favicon: tab.favicon, archivedAt: Date.now() } : a)
      }
      this.undoStack.push(entry)
      applyEntry(this.state, entry, 'after', RUNTIME_TAB_FIELDS)
    }
    this.syncUndo()
  }

  addTarget(wc: WebContents, opts: RendererTarget = {}): void {
    if (!this.targets.has(wc)) {
      this.targets.set(wc, opts)
      wc.once('destroyed', () => this.targets.delete(wc))
    }
    if (!wc.isLoading() && isUiDocument(wc)) wc.send('state', this.stateFor(wc))
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private scheduleBroadcast(): void {
    if (this.broadcastQueued) return
    this.broadcastQueued = true
    setImmediate(() => this.flush())
  }

  private broadcast(): void {
    const patch = timed('diff', () => this.diff())
    if (patch) {
      const scoped = Object.values(this.state.windows).some((w) => w.kind === 'incognito')
      const set = rendererFields(patch.set)
      const entries = this.rendererEntries(patch.entries)
      const visiblePatch = set === patch.set && entries === patch.entries ? patch : { ...patch, set, entries }
      const patches = new Map<number | undefined, StatePatch | null>()
      for (const [wc, opts] of this.targets) {
        if (opts.hudWindow !== undefined) {
          const win = patch.entries.windows?.[opts.hudWindow]
          if ((!patch.set.spaces && win === undefined) || !isUiDocument(wc)) continue
          wc.send('statePatch', {
            set: patch.set.spaces ? { spaces: patch.set.spaces } : {},
            entries: win === undefined ? {} : { windows: { [opts.hudWindow]: win } }
          })
          continue
        }
        if (!isUiDocument(wc)) continue
        const owner = scoped ? this.privateWindowFor(wc) : undefined
        let change = patches.get(owner)
        if (change === undefined) {
          change = scoped ? this.patchFor(visiblePatch, owner) : visiblePatch
          patches.set(owner, change)
        }
        if (!change) continue
        const local = this.localEntries(change.entries, opts.pages)
        wc.send('statePatch', local === change.entries ? change : { ...change, entries: this.rendererEntries(local) })
      }
    }
    for (const fn of this.listeners) fn(patch)
  }

  /** Tells the windows and the listeners now, for a change that must not merge with the next one (two commits of a page in one tick are two events to an extension). */
  flush(): void {
    if (!this.broadcastQueued) return
    this.broadcastQueued = false
    this.broadcast()
  }

  /** Only the top-level keys and individual entries that changed since the last broadcast. */
  private diff(): StatePatch | null {
    const patch: StatePatch = { set: {}, entries: {} }
    let changed = false
    const dirtyTabs = this.dirtyTabs
    this.dirtyTabs = new Set()
    // Tab switches only touch the window, its session and the displayed tabs.
    const keys: (keyof AppState)[] = dirtyTabs === null ? (Object.keys(this.state) as (keyof AppState)[]) : ['tabs']
    if (dirtyTabs && this.windowsChanged) keys.push('windows', 'lastSession')
    this.windowsChanged = false
    for (const key of keys) {
      if (key === 'downloads') {
        if (this.lastDownloads !== this.state.downloads) {
          this.lastDownloads = this.state.downloads
          patch.set.downloads = this.state.downloads
          changed = true
        }
      } else if (isEntryKey(key)) {
        const map = this.state[key] as Record<string, unknown>
        let prev = this.sentEntries.get(key)
        if (!prev) this.sentEntries.set(key, (prev = new Map()))
        const changes: Record<string, unknown> = {}
        let any = false
        const partial = key === 'tabs' ? dirtyTabs : null
        for (const id of partial ?? Object.keys(map)) {
          const value = map[id]
          if (value === undefined) continue
          const json = JSON.stringify(value)
          if (prev.get(id) === json) continue
          prev.set(id, json)
          changes[id] = value
          any = true
        }
        if (!partial) {
          for (const id of prev.keys()) {
            if (id in map) continue
            prev.delete(id)
            changes[id] = null
            any = true
          }
        }
        if (any) {
          ;(patch.entries as Record<string, unknown>)[key] = changes
          changed = true
        }
      } else {
        const sig = signature(key, this.state[key])
        if (this.sentKeys.get(key) === sig) continue
        this.sentKeys.set(key, sig)
        ;(patch.set as Record<string, unknown>)[key] = this.state[key]
        changed = true
      }
    }
    return changed ? patch : null
  }

  private persistAt = 0
  private schedulePersist(delay = 600): void {
    this.dirty = true
    const at = performance.now() + delay
    if (this.persistTimer) {
      if (at >= this.persistAt) return
      clearTimeout(this.persistTimer)
    }
    this.persistAt = at
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistAsync()
    }, delay)
  }

  private async persistAsync(): Promise<void> {
    if (!this.file || !this.dirty) return
    if (this.writing) return void this.schedulePersist()
    this.writing = true
    this.dirty = false
    try {
      const tmp = `${this.file}.tmp`
      const revision = this.revision
      await writeFile(tmp, this.serialize(true), { flush: true })
      if (revision === this.revision) this.commit(tmp)
      else await unlink(tmp)
    } catch (err) {
      this.dirty = true
      console.error('Failed to save state', err)
    } finally {
      this.writing = false
      if (this.dirty) this.schedulePersist()
    }
  }

  private commit(tmp: string): void {
    if (this.replaceBackup || existsSync(this.file)) {
      const backup = this.file + '.bak.tmp'
      // An interrupted save can leave a link to the current file here. Never write into it.
      rmSync(backup, { force: true })
      if (this.replaceBackup || !linked(this.file, backup)) writeFileSync(backup, readFileSync(this.replaceBackup ? tmp : this.file), { flush: true })
      renameSync(backup, this.file + '.bak')
    }
    renameSync(tmp, this.file)
    this.replaceBackup = false
  }

  /** A reported success must survive an immediate restart, including an opt-out or full settings reset. */
  commitCookieRules(profile: Profile, rules: Profile['cookieRules']): void {
    if (!this.file || !this.state.profiles.includes(profile)) throw Error('This profile is no longer available')
    if (rules !== undefined && (!record(rules) ||
        (rules.doNotTrack !== undefined && typeof rules.doNotTrack !== 'boolean') ||
        (rules.exceptions !== undefined && (!Array.isArray(rules.exceptions) || ![...rules.exceptions].every(validCookieException))) ||
        (rules.onExit !== undefined && !validExitPolicy(rules.onExit)))) throw Error('Invalid cookie settings')
    const previous = profile.cookieRules
    this.update(() => {
      if (rules) profile.cookieRules = structuredClone(rules)
      else delete profile.cookieRules
      this.replaceBackup = true
      this.dirty = true
      try {
        this.persistNow(true)
      } catch (error) {
        if (previous) profile.cookieRules = previous
        else delete profile.cookieRules
        throw error
      }
    }, { persist: false })
  }

  /** The recovery copy must never resurrect a deleted profile. Keep the cleanup queue out of exports. */
  commitProfileDeletion(id: string): void {
    this.forgetSidebar(id)
    this.pendingProfileDeletions.add(id)
    this.replaceBackup = true
    this.dirty = true
    this.persistNow(true)
  }

  async finishProfileDeletions(remove: (id: string) => Promise<void>): Promise<void> {
    // Snapshot before awaiting. Sessions deleted later in this process can still have Chromium writers.
    for (const id of [...this.pendingProfileDeletions]) {
      try {
        if (!this.state.profiles.some(p => p.id === id)) await remove(id)
        this.pendingProfileDeletions.delete(id)
        this.schedulePersist()
      } catch {
        console.warn('Could not finish profile cleanup. Will retry at next launch.')
      }
    }
  }

  persistNow(throwOnFailure = false): void {
    if (!this.file) return
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    if (!this.dirty && !this.writing) return
    this.revision++
    this.dirty = false
    try {
      const tmp = `${this.file}.sync.tmp`
      writeFileSync(tmp, this.serialize(true), { flush: true })
      this.commit(tmp)
    } catch (err) {
      this.dirty = true
      if (throwOnFailure) {
        this.schedulePersist()
        throw err
      }
      console.error('Failed to save state', err)
    }
  }

  serialize(includePending = false): string {
    const s = this.state
    const tabs: Record<string, Tab> = {}
    for (const [id, t] of Object.entries(s.tabs)) {
      if (t.windowScope !== null) continue
      tabs[id] = { ...t, ...RUNTIME_TAB_FIELDS } as Tab
    }
    if (includePending) this.sidebarRecovery = this.sidebarRecovery.filter(recentPoint)
    const data = {
      pendingProfileDeletions: includePending && this.pendingProfileDeletions.size ? [...this.pendingProfileDeletions] : undefined,
      sidebarRecovery: includePending && this.sidebarRecovery.length ? this.sidebarRecovery : undefined,
      recoveryWindows: includePending ? this.windowSnapshots() : undefined,
      profiles: s.profiles,
      spaces: s.spaces,
      tabs,
      folders: s.folders,
      splits: Object.fromEntries(Object.entries(s.splits).filter(([, split]) => split.tabIds.every((id) => tabs[id]))),
      archive: s.archive.slice(0, 2000),
      downloads: s.downloads.slice(0, 300),
      settings: s.settings,
      appVersion: s.appVersion,
      updatedTo: s.updatedTo,
      updateCheckedAt: s.updateCheckedAt,
      lastSession: {
        ...s.lastSession,
        activeTabBySpace: Object.fromEntries(Object.entries(s.lastSession.activeTabBySpace).map(([key, id]) => [key, id && tabs[id] ? id : null])),
        mru: s.lastSession.mru.filter((id) => tabs[id])
      }
    }
    return JSON.stringify(data)
  }
}

export const store = new Store()

export function newTab(partial: Partial<Tab> & Pick<Tab, 'profileId' | 'url'>): Tab {
  const now = Date.now()
  return {
    id: uid(),
    spaceId: null,
    location: 'today',
    folderId: null,
    order: now,
    title: '',
    favicon: null,
    customTitle: null,
    savedUrl: null,
    savedTitle: null,
    createdAt: now,
    lastActiveAt: now,
    splitId: null,
    windowScope: null,
    live: false,
    loading: false,
    audible: false,
    muted: false,
    canGoBack: false,
    canGoForward: false,
    zoom: 1,
    crashed: false,
    webContentsId: null,
    media: null,
    ...partial
  }
}

/** A Favorite can be selected in several Spaces before it or its split belongs to one. */
export function restrictSplitSelections(s: AppState, tab: Tab): void {
  if (tab.windowScope !== null) return
  const owner = selectionSpaceId(s, tab)
  if (!owner) return
  for (const w of [s.lastSession, ...Object.values(s.windows)]) {
    if ('kind' in w && w.kind !== 'main') continue
    for (const [spaceId, id] of Object.entries(w.activeTabBySpace)) {
      if (spaceId === owner || !id) continue
      if (tab.splitId ? s.tabs[id]?.splitId !== tab.splitId : id !== tab.id) continue
      w.activeTabBySpace[spaceId] = null
      if ('kind' in w && w.activeSpaceId === spaceId) w.focusedTabId = null
    }
  }
}

/** A Favorite follows its split or, when unbound, the window's current or remembered Space. */
export function favoriteSpaceId(tab: Tab, win?: WindowState): string | undefined {
  const owner = selectionSpaceId(store.state, tab)
  if (owner) return store.state.spaces.find(sp => sp.id === owner && sp.profileId === tab.profileId && !sp.draft)?.id
  if (win?.profileId === tab.profileId) return win.activeSpaceId
  const spaces = store.state.spaces.filter(sp => !sp.draft && sp.profileId === tab.profileId)
  return (spaces.find(sp => win?.activeTabBySpace[sp.id] === tab.id) ?? spaces[0])?.id
}

/** Tabs of one sidebar list, sorted by order. */
export function tabsIn(spaceId: string | null, location: Tab['location'], folderId: string | null = null, profileId?: string): Tab[] {
  return Object.values(store.state.tabs)
    .filter(
      (t) =>
        t.windowScope === null &&
        t.location === location &&
        (location === 'favorite' ? t.profileId === profileId : t.spaceId === spaceId) &&
        (location === 'pinned' ? t.folderId === folderId : true)
    )
    .sort((a, b) => a.order - b.order)
}
