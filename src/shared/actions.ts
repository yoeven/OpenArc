import type {
  BrowserInfo,
  CookieSettingsChange,
  CookieSettingsInfo,
  ThreatListStatus,
  ThreatListAction,
  ClearRange,
  ContentSlot,
  HistoryEntry,
  OverlayState,
  Rect,
  SearchResult,
  Settings,
  SystemAccessIssue,
  SystemAccessTarget,
  SiteDataEntry,
  SitePermissionEntry,
  SpaceTheme,
  SplitDirection,
  TabLocation,
  TabMemoryEntry
} from './types'

export interface CommandBarContext {
  overlayId: number
  profileId: string
  spaceId: string
  spaceRevision: number
  peekId?: string
}

export type SearchProvider = Settings['searchEngine'] | import('./urls').SiteShortcut
export type CommandBarOpenMode = 'open' | 'new' | 'little' | 'peek' | 'split'

export type ImportSource = 'arc' | 'arcmod' | 'chrome' | 'safari' | 'brave' | 'edge'
export type ScreenAccessIssue = 'denied' | 'restricted' | 'unknown'
export interface ExtensionSiteAccess {
  mode: 'all' | 'click' | 'specific'
  sites: string[]
}
export const GLOBAL_SWITCHES = ['autoPip', 'showFullUrlInToolbar', 'dragFromTopOfWebpages', 'sharedQuotes'] as const

/** Every renderer-to-main call. Payload in, result out. */
export interface ActionMap {
  'state.get': [void, unknown]
  'session.recovery': [{ action: 'check' | 'restore' | 'dismiss' }, boolean]

  'tab.new': [{ url?: string; route?: boolean; spaceId?: string; location?: TabLocation; folderId?: string | null; background?: boolean; afterTabId?: string; notify?: boolean }, string]
  'tab.activate': [{ tabId: string; fromSidebar?: boolean }, void]
  'tab.close': [{ tabId: string }, void]
  'tab.archive': [{ tabId: string }, void]
  /** Removes a pinned tab or favorite from the saved section and archives it. */
  'tab.removeSaved': [{ tabId: string }, void]
  'tab.navigate': [{ tabId?: string; input: string }, void]
  'tab.back': [{ tabId?: string }, void]
  'tab.forward': [{ tabId?: string }, void]
  'tab.reload': [{ tabId?: string; hard?: boolean }, void]
  'tab.recover': [{ tabId: string; failureId: number; action: 'wait' | 'exit' | 'reload' }, void]
  'tab.stop': [{ tabId?: string }, void]
  'tab.mute': [{ tabId: string }, void]
  'tab.pin': [{ tabId: string; folderId?: string | null; spaceId?: string }, void]
  'tab.unpin': [{ tabId: string }, void]
  'tab.favorite': [{ tabId: string }, void]
  'tab.unfavorite': [{ tabId: string }, void]
  'tab.reset': [{ tabId: string }, void]
  'tab.replacePin': [{ tabId: string }, void]
  'tab.setIcon': [{ tabId: string; icon: string | null }, void]
  'tab.rename': [{ tabId: string; title: string | null }, void]
  'tab.duplicate': [{ tabId: string }, void]
  /** Places the tab at `index`, or next to `anchorId` (before, or after when `after` is set) when given. */
  'tabs.move': [Omit<ActionMap['tab.move'][0], 'tabId'> & { tabIds: string[] }, void]
  'tab.move': [{ tabId: string; location: TabLocation; spaceId?: string | null; folderId?: string | null; index: number; anchorId?: string; after?: boolean }, void]
  'tab.moveToSpace': [{ tabId: string; spaceId: string }, void]
  /** Check the destination and complete the drop in main, including any profile confirmation. */
  'tabs.drop': [ActionMap['tabs.move'][0] & { spaceId: string; profileId: string; splitWith?: string }, boolean]
  'tab.answerMove': [{ requestId: string; ok: boolean; dontAsk?: boolean }, void]
  'tab.menu': [{ tabId: string }, void]
  /** Arc's menu for several selected sidebar tabs. */
  'tabs.menu': [{ tabIds: string[] }, void]
  'tab.clearToday': [{ spaceId: string }, void]
  'tab.reopenClosed': [void, void]
  'tab.copyUrl': [{ tabId?: string }, void]
  /** Native share menu for the tab's URL, popped up below `anchor` (window coordinates). */
  'tab.share': [{ tabId: string; anchor?: Rect }, void]
  'toast.share': [{ shareId: string; anchor: Rect }, void]
  /** Copies a screenshot of the visible page, or the whole page, to the clipboard. */
  'tab.captureFrame': [{ tabId: string; overlayId?: number }, { rect: Rect; png: Uint8Array } | null]
  'tab.copyCapture': [{ tabId: string; overlayId?: number; png: Uint8Array }, void]
  'tab.capture': [{ tabId: string; fullPage?: boolean }, void]
  'tab.media': [{ tabId: string; command: 'play' | 'pause' | 'toggle' | 'next' | 'previous' | 'pip' | 'dismiss' | { artwork: string } }, void]
  'tab.focusPane': [{ tabId: string }, void]
  /** From the picture-in-picture pop-out's own controls. `value` is seconds for `seekBy` and `seekTo`. */
  'pip.command': [{ command: 'toggle' | 'seekBy' | 'seekTo' | 'backToTab' | 'close' | 'minimize' | 'chat' | 'wake'; value?: number }, void]
  /** Dragging the pop-out: the main process follows the pointer between `start` and `end`, then eases it back inside the screen. */
  'pip.drag': [{ phase: 'start' | 'end' }, void]
  /** Dragging the pop-out's rim: `edge` names the sides that follow the pointer (`n`, `se`, …); the opposite ones stay put and the shape is kept. */
  'pip.resize': [{ phase: 'start' | 'end'; edge?: string }, void]
  /** Pinch on the pop-out: multiplies its size. */
  'pip.scale': [{ factor: number }, void]
  'pip.state': [void, import('./types').PipState | null]
  'tab.undo': [void, void]
  'tab.redo': [void, void]

  /** Insert selected folders and tabs in sidebar order as one edit. */
  'sidebar.move': [{ ids: string[]; spaceId: string; parentId: string | null; anchorId?: string; after?: boolean }, boolean]
  'folder.new': [{ spaceId: string; parentId?: string | null; name?: string; tabIds?: string[] }, string]
  'sidebar.editing': [{ active: boolean; editId: number; tabId?: string; splitId?: string }, void]
  'folder.setIcon': [{ folderId: string; icon: string | null }, void]
  'folder.rename': [{ folderId: string; name: string }, void]
  'folder.toggle': [{ folderId: string; open?: boolean }, void]
  'folder.delete': [{ folderId: string }, void]
  /** `spaceId` moves a top-level folder (and everything in it) to another Space. */
  'folder.move': [{ folderId: string; parentId: string | null; spaceId?: string; index: number; anchorId?: string; after?: boolean }, void]
  'folder.menu': [{ folderId: string }, void]

  'space.new': [{ name: string; icon: string; theme?: SpaceTheme; profileId?: string }, string]
  'space.preview': [{ spaceId: string; theme: SpaceTheme | null }, void]
  'space.update': [{ spaceId: string; name?: string; icon?: string; theme?: SpaceTheme; profileId?: string; draft?: false; askProfile?: false; pinnedOpen?: boolean }, void]
  /** Collapses or expands the Space's saved (pinned) tabs. */
  'space.togglePinned': [{ spaceId: string; open?: boolean }, void]
  /** Removes a draft Space and returns to the Space it was started from. */
  'space.cancelDraft': [{ spaceId: string }, void]
  /** Native profile picker for a Space, with "New Profile…". */
  'space.profileMenu': [{ spaceId: string; anchor: Rect }, void]
  'space.delete': [{ spaceId: string }, void]
  'space.activate': [{ spaceId: string; source?: 'swipe' | 'sidebar'; slideRemaining?: number }, number | null]
  'space.next': [void, void]
  'space.previous': [void, void]
  'space.reorder': [{ spaceId: string; index: number }, void]
  'space.menu': [{ spaceId: string; anchor?: Rect }, void]

  'profile.new': [{ name: string }, string]
  'profile.rename': [{ profileId: string; name: string; previousName?: string }, void | false]
  'profile.setArchiveAfter': [{ profileId: string; archiveAfter: Settings['archiveAfter'] }, void]
  'profile.delete': [{ profileId: string }, void | 'passkeys' | 'downloads' | 'incognito' | 'storage' | 'vault' | 'cleanup']

  'split.addMany': [{ tabId: string; tabIds: string[]; direction: SplitDirection; position: 'start' | 'end' }, void]
  'split.add': [{ tabId?: string; withTabId?: string; direction?: SplitDirection; position?: 'start' | 'end' }, void]
  'split.remove': [{ tabId: string }, void]
  'split.resize': [{ splitId: string; sizes: number[] }, void]
  'split.expand': [{ tabId: string }, void]
  'split.setDirection': [{ splitId: string; direction: SplitDirection }, void]
  /** Arc's split row menu: share, separate, add, convert, per-tab options, rename, duplicate, move, archive. */
  'split.toolbarMenu': [{ tabId: string }, void]
  'split.menu': [{ splitId: string }, void]
  'split.rename': [{ splitId: string; title: string }, void]

  'peek.open': [{ url: string }, void]
  'peek.expand': [void, void]
  'peek.close': [void, void]
  'peek.frame': [{ tabId: string; rect: Rect }, Uint8Array | null]
  'peek.dismiss': [{ tabId: string; reduced?: boolean }, void]
  'peek.control': [{ tabId: string; overlayId: number; action: 'close' | 'expand' | 'split' }, void]
  'peek.slot': [{ tabId: string; rect: Rect }, void]

  'layout.slots': [{ slots: ContentSlot[] }, void]
  /** `hold` keeps views hidden for a long interaction (drag) and captures at full resolution. */
  'layout.freeze': [{ hold?: boolean } | void, { tabId: string; dataUrl: string }[] | null]
  'layout.hideViews': [void, void]
  'layout.unfreeze': [{ slots: ContentSlot[] }, void]
  'screenShare.sources': [{ requestId: string; type: 'screen' | 'window'; request?: boolean }, {
    status: 'ready' | ScreenAccessIssue | 'unavailable' | 'timeout' | 'cancelled'
    sources: NonNullable<OverlayState['screenSources']>
  }]
  'screenShare.clearDesktop': [{ requestId: string }, void]
  'screenShare.preview': [{ requestId: string; sourceId: string }, string | null]
  'screenShare.settings': [{ requestId: string }, boolean]
  'screenShare.respond': [{ requestId: string; sourceId: string | null; shareAudio: boolean }, void | ScreenAccessIssue | 'unavailable']
  'layout.edgeHover': [void, void]

  'sidebar.toggle': [void, void]
  'sidebar.scrollPosition': [{ spaceId: string; top: number }, void]
  'sidebar.slidePosition': [{ revision: number; position: number }, void]
  'sidebar.pendingPaint': [{ revision: number; position: number | null }, void]
  'sidebar.setWidth': [{ width: number }, void]
  /** Docked width while the Library replaces the sidebar, null otherwise. */
  'sidebar.libraryWidth': [{ width: number | null }, void]
  /** The hover sidebar is being resized: its overlay spans the window and stays open until released. */
  'sidebar.resizing': [{ active: boolean }, void]

  'overlay.open': [OverlayState, void]
  'overlay.reloadAddress': [{ overlayId: number }, void]
  'overlay.commandDraft': [{ overlayId: number; pending: boolean }, void]
  'overlay.choose': [CommandBarContext & (
    | { kind: 'action'; actionId: string; target: string }
    | { kind: 'calculate'; expression: string }
    | { kind: 'select' | CommandBarOpenMode; tabId: string; url: string; destination: string | null; route?: never; provider?: never }
    | { kind: CommandBarOpenMode; url: string; route: boolean; provider?: SearchProvider }
  ), void]
  'overlay.scrollBehind': [{ overlayId: number; x: number; y: number; dx: number; dy: number; shift?: boolean }, void]
  'overlay.pickSidebar': [{ overlayId: number; x: number; y: number }, void]
  'overlay.close': [void, void]
  'overlay.sidebarPointerDown': [{ overlayId: number }, void]
  'overlay.dismissRequest': [{ requestId: string }, void]
  /** A HUD view mounted its listeners; queued messages can be delivered. */
  'hud.ready': [{ hud: string }, void]

  /** `limit` defaults to 5 rows (the compact bar); the centred Command Bar asks for 15. */
  'search.removeHistory': [{ id: number; url: string; context: CommandBarContext }, void]
  'search.query': [{ text: string; context: CommandBarContext; searchEngine: Settings['searchEngine']; limit?: number; tabsOnly?: boolean }, SearchResult[]]
  'search.suggest': [{ text: string; context: CommandBarContext; searchEngine: Settings['searchEngine']; searchSuggestions?: boolean }, string[]]
  /** Earlier searches made on a site, newest first, filtered by `text`. */
  'search.site': [{ site: import('./urls').SiteShortcut; text: string; context: CommandBarContext }, string[]]
  'command.run': [{ id: string; arg?: unknown }, void]

  'find.start': [{ text: string; forward?: boolean; findNext?: boolean }, void]
  'find.stop': [void, void]

  'history.list': [{ query?: string; limit?: number; before?: number; beforeId?: number }, HistoryEntry[]]
  'history.delete': [{ id?: number; all?: boolean }, void]
  'archive.restore': [{ id: string }, void]
  'archive.delete': [{ id?: string; all?: boolean }, void]

  'download.open': [{ id: string }, void]
  'download.thumbnail': [{ id: string }, string | null]
  'download.reveal': [{ id: string }, void]
  'download.retry': [{ id: string }, void]
  'download.drag': [{ id: string }, void]
  'download.cancel': [{ id: string }, void]
  'download.pause': [{ id: string }, void]
  'download.resume': [{ id: string }, void]
  'download.clear': [void, void]

  'settings.update': [Partial<Settings>, void]
  'settings.toggle': [{ key: typeof GLOBAL_SWITCHES[number] }, void]

  /** Page translation (Google Translate). `target` is a Google language code; left out, the offered or default one. */
  'translate.run': [{ overlayId?: number; tabId?: string; target?: string }, void]
  /** "Show Original". */
  'translate.revert': [{ overlayId?: number; tabId?: string }, void]
  /** The bubble's options menu: Choose Another Language, Never Translate This Site, Language Settings. */
  'translate.menu': [{ overlayId?: number; tabId?: string }, void]
  'settings.open': [{ section?: string }, void]
  'settings.context': [void, { profileId: string | null; request?: { section: string; profileId?: string } }]
  'settings.shortcutRecording': [{ active: boolean }, void]
  'settings.shortcut': [{ id: string; accelerator: string | null; menu?: boolean }, string | null]
  'settings.saveLinkRouting': [{ config: import('./linkRouting').LinkSettings; expected: import('./linkRouting').LinkSettings; profiles: Record<string, string> }, boolean]
  'settings.chooseLinkSource': [void, string | null]
  'settings.chooseDownloadPath': [void, string | null]
  'app.setDefaultBrowser': [void, boolean]
  'app.openLittleArc': [{ url?: string }, void]
  'app.newWindow': [{ incognito?: boolean }, void]
  'app.importSources': [void, ImportSource[]]
  'app.importAccess': [{ source: 'chrome' | 'brave' | 'edge' }, { granted: boolean; error?: string }]
  'app.importProfiles': [{ source: 'chrome' | 'brave' | 'edge' }, { id: string; name: string }[]]
  'app.importPreview': [
    { source: ImportSource; sourceProfile?: string },
    {
      found: boolean
      spaces?: number
      bookmarks?: number
      tabs?: number
      /** Open tabs exist, but reading them needs the source browser's Keychain key. */
      tabsLocked?: boolean
      profiles?: number
      profileMatches?: { sourceName: string; targetName: string; isNew: boolean }[]
      archivedTabs?: number
      extensions?: number
      hasHistory?: boolean
      hasSettings?: boolean
      cookies?: number
      passwords?: number
      hasSiteData?: boolean
      /** This source's cookies or website data are already in the destination profile. */
      signInsImported?: boolean
      sourceRunning?: boolean
      keychainLabel?: string
      error?: string
    }
  ]
  'app.importQuitSource': [{ source: ImportSource }, { closed: boolean; wasRunning: boolean }]
  'app.retryStorageImport': [{ token: string }, { staged: boolean; error?: string }]
  'app.importRelaunch': [void, void]
  'app.importBackup': [void, { path: string | null }]
  'app.importShowBackup': [void, boolean]
  /** Arc and ArcMod can merge Spaces, pins, folders, Today tabs and Favorites, plus history, settings, logins, site data and passwords. `tabs` is for Chrome, Brave and Edge. */
  'app.import': [
    { source: ImportSource; sourceProfile?: string; what: ('bookmarks' | 'tabs' | 'history' | 'settings' | 'cookies' | 'siteData' | 'passwords' | 'archive' | 'extensions')[] },
    {
      bookmarks: number
      history: number
      spaces?: number
      mergedSpaces?: number
      archivedTabs?: number
      archiveSkipped?: number
      extensions?: number
      extensionsSkipped?: number
      extensionsFailed?: number
      tabs?: number
      settings?: number
      shortcuts?: number
      cookies?: number
      passwords?: number
      passwordsSkipped?: number
      siteDataProfiles?: number
      storageFailures?: { token?: string; label: string; profile: string; reason: string }[]
      restartRequired?: boolean
      keychainDenied?: boolean
      error?: string
    }
  ]
  'app.importAppearance': [{ profileId: string }, { added?: number; tabOnly?: number; exported?: boolean; error?: string }]
  'passwords.list': [{ profileId: string }, { items: { id: string; origin: string; username: string }[]; canceled?: boolean; error?: string }]
  'passwords.edit': [{ profileId: string } & ({ origin: string } | { id: string }), { item?: { id: string; origin: string; username: string }; error?: string }]
  'passwords.remove': [{ profileId: string; id: string }, boolean]
  'app.checkForUpdates': [void, void]
  'app.dismissUpdated': [void, void]
  'app.exportData': [void, boolean]
  'profile.clearData': [{ profileId: string; what: ('history' | 'archive' | 'cache' | 'cookies' | 'siteData')[] }, void]

  'little.moveToSpace': [{ spaceId?: string }, void]

  /** openarc://browser-settings. Data actions act on the calling page's session. */
  'browser.info': [void, BrowserInfo]
  'browser.cookieSettings': [CookieSettingsChange, CookieSettingsInfo]
  'browser.threatList': [ThreatListAction, ThreatListStatus]
  'browser.clearData': [
    { range: ClearRange; history: boolean; cookies: boolean; cache: boolean; downloads?: boolean; archive?: boolean; siteSettings?: boolean },
    void
  ]
  /** Bytes in the calling page's HTTP cache. */
  'browser.cacheSize': [void, number]
  'browser.storageUsage': [void, { cache: number | null; code: number | null; sites: number | null; extensions: number | null } | null]
  /** Opens a macOS settings pane or app. */
  'browser.openSystem': [{ target: 'proxy' | 'accessibility' | 'passwords' | 'certificates' | 'localNetwork' | 'bluetooth' | 'clipboard' | 'files' | 'screen' | SystemAccessTarget }, void]
  'browser.sites': [void, SiteDataEntry[]]
  'browser.webProtocols': [
    { action: 'list' } | { action: 'toggle'; enabled: boolean } | { action: 'remove'; scheme: string; origin: string; blocked: boolean },
    { enabled: boolean; entries: { scheme: string; origin: string; blocked: boolean }[] } | null
  ]
  /** Deletes one site's cookies and storage, or all site data when `domain` is omitted. */
  'browser.deleteSite': [{ domain?: string; resetPermissions?: boolean }, void]
  'browser.setSoundDefault': [{ blocked: boolean }, void]
  'browser.setContentDefault': [{ key: 'javascript' | 'images'; blocked: boolean }, void]
  'browser.setPdfDownloads': [{ download: boolean }, void]
  'browser.permissions': [void, SitePermissionEntry[]]
  'browser.setPermission': [{ origin: string; permission: string; setting: 'allow' | 'block' | 'ask' }, void]
  'browser.resetPermissions': [{ origin?: string }, void]
  'browser.zoomLevels': [void, { host: string; zoom: number }[]]
  'browser.resetZoom': [{ host: string }, void]
  'browser.tabMemory': [void, { tabs: TabMemoryEntry[]; appMB: number }]
  /** Unloads one tab, or all background tabs when `tabId` is omitted; returns the count. */
  'browser.unloadTab': [{ tabId?: string }, number]
  'browser.resetSettings': [void, void]
  'browser.relaunch': [void, void]

  'site.permissions': [{ tabId: string }, { permission: string; setting: 'allow' | 'block' | 'ask'; inherited?: boolean; inheritedAllow?: boolean; controlled?: boolean; systemStatus?: SystemAccessIssue['status'] | 'not-determined' }[]]
  'site.setPermission': [{ overlayId?: number; tabId: string; permission: string; setting: 'allow' | 'block' | 'ask' }, void]
  /** Toggles DevTools, or opens it on `panel`. */
  'site.devtools': [{ tabId?: string; panel?: 'console' | 'network' | 'elements' }, void]
  'site.toggleDevMode': [{ overlayId?: number; tabId: string }, void]
  /** Developer Mode reload button menu: reload, hard reload, empty cache and hard reload. */
  'site.reloadMenu': [{ tabId: string; anchor: Rect }, void]
  /** Per-tab state of pinned extension actions, including icons changed by chrome.action. */
  'extension.badges': [{ tabId: string }, Record<string, { title: string; enabled: boolean; icon?: string; text: string; background: number[] | null; color: number[] | null }>]
  'extension.toolbarMenu': [{ tabId: string; extensionId: string }, void]
  'extension.menu': [{ tabId: string; anchor: Rect }, void]
  'site.action': [{ tabId: string; overlayId?: number; action: 'share' | 'copy' | 'region' | 'fullPage' | 'menu' | 'reload' | 'settings' | 'fileSystem' | 'extensions' | 'addExtension'; anchor?: Rect }, void]

  'extension.list': [void, string | null]
  'extension.commands': [{ profileId: string }, Record<string, { name: string; description: string; shortcut: string }[]>]
  'extension.recordShortcut': [{ profileId: string; id: string; name: string; clear?: boolean }, void]
  'extension.cancelShortcut': [void, void]
  'extension.details': [
    { profileId: string; id: string },
    { permissions: string[]; origins: string[]; optionalPermissions: string[]; optionalOrigins: string[]; grantedPermissions: string[]; grantedOrigins: string[]; siteAccess?: ExtensionSiteAccess }
  ]
  'extension.setSiteAccess': [{ profileId: string; id: string; version: string; access: ExtensionSiteAccess; previous: ExtensionSiteAccess }, void]
  'extension.removeSiteGrant': [{ profileId: string; id: string; origin: string }, void]
  'extension.reload': [{ profileId: string; id: string }, void]
  'extension.reviewUpdate': [{ profileId: string; id: string }, void]
  'extension.remove': [{ profileId: string; id: string }, void]
  'extension.toggle': [{ profileId: string; id: string; enabled: boolean }, void]
  'extension.openStore': [void, void]
  'extension.loadUnpacked': [{ profileId: string }, void]
  /** Clicks the extension's toolbar action for the tab; its popup anchors to `anchor` (window coordinates). */
  'extension.activate': [{ tabId: string; extensionId: string; anchor: Rect }, void]

  'permission.respond': [{ requestId: string; allow: boolean; remember: boolean }, void]
  'device.choose': [{ requestId: string; deviceId: string | null }, void]
  'passkey.respond': [{ requestId: string; action: 'approve' | 'saveInIncognito' | 'cancel'; credentialId?: string }, void]
  'passkey.list': [{ profileId?: string }, import('./types').PasskeyInfo[]]
  'passkey.delete': [{ id: string }, void]

  /** The autofill list under a field: a line pressed, hovered (-1 for none), or its "Manage…" footer. */
  'autofill.pick': [{ index: number }, void]
  'autofill.hover': [{ index: number }, void]
  'autofill.manage': [void, void]
  /** The answer to the offer to save an address or a card. */
  'autofill.respondSave': [{ requestId: string; save: boolean }, void]
  'autofill.addresses': [{ profileId?: string }, import('./autofill').AutofillAddress[]]
  'autofill.saveAddress': [Partial<import('./autofill').AutofillAddress> & { profileId?: string }, void]
  'autofill.deleteAddress': [{ id: string }, void]
  'autofill.cards': [{ profileId?: string }, import('./autofill').AutofillCard[]]
  /** Rejects with why, in Chrome's words, when the number or the date can't be right. */
  'autofill.saveCard': [{ id?: string; profileId?: string; name?: string; number?: string; expMonth?: number; expYear?: number; nickname?: string }, void]
  'autofill.deleteCard': [{ id: string }, void]
  /** Shows the page's TLS certificate (macOS certificate sheet). */
  'site.certificate': [{ overlayId?: number; tabId: string }, void]
}

export type ActionName = keyof ActionMap
export type ActionPayload<K extends ActionName> = ActionMap[K][0]
export type ActionResult<K extends ActionName> = ActionMap[K][1]

/** Main-to-renderer push events. */
export interface EventMap {
  settingsSection: void
  state: import('./types').AppState
  startupRecoveryEnded: void
  themePreview: { spaceId: string; theme: SpaceTheme | null }
  statePatch: import('./types').StatePatch
  overlay: OverlayState | null
  layoutRequested: void
  extensionActionChanged: string
  zoomLevelsChanged: void
  widevineChanged: void
  cookieSettingsChanged: void
  threatListChanged: void
  historyInvalidated: void
  siteHistoryChanged: string
  systemAccessChanged: void
  linkHover: { url: string; right: boolean }
  toast: { message: string; shareId?: string; screenSettings?: boolean }
  /** History swipe arrow: which edge, and pull progress (1 = far enough to navigate). */
  swipe: { side: 'left' | 'right'; progress: number } | null
  findResult: { activeMatchOrdinal: number; matches: number }
  findOpen: { text?: string; reset?: boolean }
  permissionRequest: { requestId: string; tabId: string; origin: string; permission: string } | null
  sidebarPeek: boolean
  windowFocus: boolean
  sidebarPick: { x: number; y: number }
  sidebarScroll: ActionPayload<'sidebar.scrollPosition'>
  sidebarMeasure: { revision: number; read: boolean; fallback?: number }
  sidebarSlide: ActionPayload<'sidebar.slidePosition'>
  newTabOpen: boolean
  sharedPreview: { tabId: string; dataUrl: string | null }
  fullscreen: boolean
  /** Native gesture boundaries and the remaining track percentage on a sidebar handoff. */
  sidebarPhase: 'commit' | 'begin' | 'end' | 'cancel' | 'momentum-begin' | 'momentum-end' | { spaceId: string; remaining: number; source: 'swipe' | 'sidebar' }
  pipState: import('./types').PipState | null
  /** The pointer is over the pop-out. Tracked by the main process: a web view gets no hover while another app is in front. */
  pipHover: boolean
  /** Commands the shell handles itself (they need UI animation). */
  command: { id: string }
  /** The autofill suggestion list under a form field. */
  autofill: import('./autofill').AutofillPopup
}

export type EventName = keyof EventMap
