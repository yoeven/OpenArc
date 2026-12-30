import type { AutofillSaveOffer } from './autofill'
import type { TabTranslate } from './translate'

export type ThemeMode = 'light' | 'dark' | 'system'

export interface SpaceTheme {
  /** 1-3 gradient stops in hex. */
  colors: string[]
  mode: ThemeMode
  /** 0..1 film grain overlay strength. */
  grain: number
  /** 0..1 how strongly the colors tint the window chrome. */
  intensity: number
  /** Painted as Arc paints it: `default` is Arc's own theme for a Space that never picked one, `custom` a theme picked in Arc. */
  arc?: 'default' | 'custom'
}

export interface SiteDataPolicy {
  mode: 'allow' | 'clear'
  domains: string[]
}

export type CookieSettingsChange =
  | { action: 'list' }
  | { action: 'add' | 'edit' | 'remove'; pattern: string; previous?: string; privateOnly: boolean; sessionId?: string }
  | { action: 'tracking'; enabled: boolean }
  | { action: 'exit'; mode: SiteDataPolicy['mode']; domains: string[]; previous: SiteDataPolicy }

export interface CookieSettingsInfo {
  incognitoOpen: boolean
  exceptions: { pattern: string; privateOnly: boolean }[]
  sessionId?: string
  private: boolean
  doNotTrack: boolean
  trackingControlled: boolean
  onExit: SiteDataPolicy
}

export interface Profile {
  cookieRules?: { exceptions?: string[]; doNotTrack?: boolean; onExit?: SiteDataPolicy }
  id: string
  name: string
  partition: string
  blockedPermissions?: string[]
  allowPopups?: boolean
  blockSound?: boolean
  blockJavaScript?: boolean
  blockImages?: boolean
  downloadPdfs?: boolean
  /** Unset profiles keep the pre-profile archive preference, including Never. */
  archiveAfter?: ArchiveAfter
  /** Zoom overrides for additional profiles. Default keeps its legacy settings.siteZoom entries. */
  siteZoom?: Record<string, number>
  /** Source identity for repeat imports. Names can change or belong to several profiles. */
  arcDirectory?: string
  arcModDirectory?: string
  /** Source profiles whose cookies or website data were imported here, as `chrome:Profile 1`. */
  importedSignIns?: string[]
}

export interface Space {
  id: string
  arcSpaceId?: string
  arcSpaceAliases?: string[]
  name: string
  icon: string
  profileId: string
  theme: SpaceTheme
  /** Being set up in the sidebar's "Create a Space" panel; removed again if cancelled. */
  draft?: boolean
  /** The Space to return to when a draft is cancelled. */
  returnTo?: string
  /** A draft opened from "New Profile…" starts with the profile name field showing. */
  askProfile?: boolean
  /**
   * When false, the Pinned (saved) section under the Space name is collapsed.
   * The active saved tab still peeks under the header, as in Arc. Defaults to true.
   */
  pinnedOpen?: boolean
}

export type TabLocation = 'favorite' | 'pinned' | 'today'

export interface PageFailure {
  id: number
  kind: 'unresponsive' | 'crashed' | 'killed' | 'oom' | 'abnormal-exit' | 'launch-failed' | 'integrity-failure'
  code?: number
  repeated?: boolean
}

export interface Tab {
  id: string
  arcItemId?: string
  arcItemAliases?: string[]
  profileId: string
  /** Favorites are profile-wide and have no space. */
  spaceId: string | null
  location: TabLocation
  folderId: string | null
  order: number
  url: string
  title: string
  favicon: string | null
  customTitle: string | null
  /** The URL a pinned tab or favorite resets to. */
  savedUrl: string | null
  savedTitle: string | null
  createdAt: number
  lastActiveAt: number
  splitId: string | null
  /** Transient tabs that belong to one window (Little OpenArc, incognito, peek). Never persisted. */
  windowScope: number | null
  /** Window-local document for a shared sidebar row. Never persisted. */
  sharedTabId?: string
  live: boolean
  loading: boolean
  audible: boolean
  muted: boolean
  siteMuted?: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoom: number
  crashed: boolean
  /** One browser-owned incident. A delayed recovery click must never affect a later document. */
  failure?: PageFailure
  /** Failed HTTPS load. The scheme alone does not indicate a trusted connection. */
  certError?: boolean
  devErrors?: number
  /** The page that opened this tab can write into it until a navigation commits. Shown as about:blank; `url` keeps the request. */
  uncommitted?: boolean
  /** Unloaded by Memory Saver; wakes with its back/forward history when opened. */
  asleep?: boolean
  /** From "Change Icon…": an emoji or `icon:<Name>` shown instead of the favicon. */
  customIcon?: string
  /** Arc's recording dot: on once the camera and the microphone are both on, then until the camera stops. Never for one of them alone or for screen sharing. */
  recording?: 'camera' | null
  /** Page translation: on offer, under way, done or failed. Unset for a page there is nothing to offer for. */
  translate?: TabTranslate
  webContentsId: number | null
  media: MediaInfo | null
}

interface MediaInfo {
  title: string
  artist: string
  artwork: string | null
  artworkRequest?: string
  playing: boolean
  hasVideo: boolean
  resume?: boolean
  next?: boolean
  previous?: boolean
}

export interface Folder {
  customIcon?: string
  id: string
  arcItemId?: string
  arcItemAliases?: string[]
  importSource?: string
  importRoot?: string
  spaceId: string
  parentId: string | null
  name: string
  open: boolean
  order: number
}

export type SplitDirection = 'row' | 'column'

export interface Split {
  id: string
  tabIds: string[]
  direction: SplitDirection
  /** Fractions that add up to 1, one per tab. */
  sizes: number[]
  /** Set from the split's Rename…; the sidebar row shows it instead of the tab titles. */
  title?: string
}

export type LibrarySection = 'media' | 'downloads' | 'spaces' | 'archive'

export type WindowKind = 'main' | 'little' | 'incognito'

export interface WindowState {
  id: number
  kind: WindowKind
  privateDevMode?: Record<string, boolean>
  blockedPermissions?: string[]
  allowPopups?: boolean
  blockSound?: boolean
  blockJavaScript?: boolean
  blockImages?: boolean
  downloadPdfs?: boolean
  profileId: string
  activeSpaceId: string
  /** Distinguishes separate visits even when renderer updates coalesce. */
  spaceRevision?: number
  activeTabBySpace: Record<string, string | null>
  /** Pins left visible under folded folders in this window only. */
  folderPreviews?: Record<string, string>
  /** Advances for tab choices outside the list, never for a Space change. */
  sidebarReveal?: number
  /** Focused pane when a split is shown. */
  focusedTabId: string | null
  sidebarCollapsed: boolean
  peekTabId: string | null
  /** Recently activated tab ids, most recent first (Ctrl+Tab switcher). */
  mru: string[]
}

export interface ArchiveEntry {
  id: string
  url: string
  title: string
  favicon: string | null
  spaceId: string | null
  /** The source sidebar may be imported separately, after the archive. */
  pendingArcSpaceId?: string
  profileId: string
  archivedAt: number
  reason: 'manual' | 'auto' | 'closed' | 'little'
  reopen?: Pick<Tab, 'id' | 'order' | 'createdAt' | 'customTitle' | 'customIcon' | 'muted' | 'arcItemId' | 'arcItemAliases'> & { index: number }
}

type DownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted' | 'paused'

export interface Download {
  id: string
  url: string
  filename: string
  savePath: string
  mimeType: string
  state: DownloadState
  secondsLeft?: number
  profileId?: string
  canResume?: boolean
  receivedBytes: number
  totalBytes: number
  startedAt: number
}

export type SearchEngineId = 'google' | 'duckduckgo' | 'bing' | 'kagi' | 'ecosia' | 'brave' | 'perplexity'
export type ArchiveAfter = '12h' | '24h' | '7d' | '30d' | 'never'

export interface Settings {
  searchEngine: SearchEngineId
  siteSearches?: import('./urls').SiteShortcut[]
  /** Legacy fallback for profiles without their own auto-archive time. */
  archiveAfter: ArchiveAfter
  sidebarPosition: 'left' | 'right'
  sidebarWidth: number
  appearance: ThemeMode
  linkRouting?: import('./linkRouting').LinkRouting
  openExternalLinksInLittleArc: boolean
  /** Register ⌥⌘N globally to open Little OpenArc from any app. */
  littleArcGlobalShortcut: boolean
  /** Open Little OpenArc when clicking links while holding ⌥⌘. */
  littleArcOptionCmdClick: boolean
  /** Close idle Little OpenArc windows after this period. */
  archiveLittleArcsAfter: '1h' | '12h' | '24h' | 'never'
  peekEnabled: boolean
  /** Open Peek when clicking links while holding Shift. */
  peekOnShiftClick: boolean
  autoPip: boolean
  /** Where the picture-in-picture pop-out last rested; unset uses Arc's default (top left, 398 pt). */
  pipPlacement?: PipPlacement
  /** The call pop-out's (document picture in picture) own remembered place and size. */
  callPipPlacement?: PipPlacement
  /** The last size a Little OpenArc window was given. */
  littleSize?: { width: number; height: number }
  developerModeOnLocalhost: boolean
  /** Local exceptions to the global Developer Mode default, shared across ports on a host. */
  localDevModeOverrides?: Record<string, boolean>
  devModeSites: string[]
  showUrlInSidebar: boolean
  hibernateAfterMinutes: number
  /** Default extensions already installed once per profile (profile id → extension ids), so removed ones stay removed. */
  defaultExtensionsInstalled: Record<string, string[]>
  /** Page card gap from the window edge and corner radius (pt); unset uses the Arc defaults. */
  frameGap?: number
  frameRadius?: number
  /** Trackpad travel (px) a history swipe needs before releasing navigates; unset uses the default. */
  swipeThreshold?: number
  /** Chrome's pop-up default: off means pop-ups need a recent click, unless the site is allowed. */
  allowPopups: boolean
  /** Chrome's per-site zoom: host → zoom factor, for sites zoomed away from the default. */
  siteZoom: Record<string, number>
  downloadPath: string | null
  askWhereToSave: boolean
  onboarded: boolean
  onboarding?: {
    step: 'welcome' | 'theme' | 'import' | 'default' | 'tips'
    imported: string[]
  }
  promptedDefaultBrowser: boolean
  /** Command id to Electron accelerator overrides. */
  shortcuts: Record<string, string>
  autoUpdate: boolean
  warnBeforeQuit: boolean
  searchSuggestions: boolean
  restoreSession: boolean
  /** Zoom factor for pages without their own zoom level. */
  defaultZoom: number
  spellcheck: boolean
  /** Empty uses the system language. */
  spellcheckLanguages: string[]
  /** Takes effect after a relaunch. */
  hardwareAcceleration: boolean
  proxy: ProxySettings
  /** Extension ids shown in the URL pill, in pin order. */
  pinnedExtensions: string[]
  /** Sites (and their subdomains) Memory Saver never unloads. */
  keepActiveSites: string[]
  thirdPartyCookies: 'allow' | 'incognito' | 'block' | 'filter'
  /** Upgrades http:// navigations to https://, falling back to http for sites without HTTPS. */
  threatListAutomatic?: boolean
  googleHashLookups?: boolean
  httpsFirst: boolean
  /** DNS-over-HTTPS; an empty server uses the system's provider when it supports DoH. */
  secureDns: { enabled: boolean; server: string }
  /** Permissions sites aren't allowed to ask for. */
  blockedPermissions: string[]
  /** Default page font size in px. */
  fontSize: number
  /** Accept-Language order; empty uses the system languages. */
  preferredLanguages: string[]
  /** Built-in macOS Touch ID passkey authenticator (WebAuthn). */
  passkeysEnabled: boolean
  /** Ask before moving tabs into a Space that uses another Profile ("Don't ask again" turns it off). */
  confirmProfileMove: boolean
  /** Allow dragging the browser window from the top edge of webpages. */
  dragFromTopOfWebpages: boolean
  /** Show full addresses in split pane headers. Developer Mode always shows the full address. */
  showFullUrlInToolbar: boolean
  /** Show a floating Shared Quote copy button when highlighting text on webpages. */
  sharedQuotes: boolean
  /** Expose the active Space theme palette as --arc-palette-* CSS variables to webpages. */
  shareThemeData: boolean
  /** Chrome's "Use Google Translate": offer to translate pages written in a language you don't read. */
  translateEnabled: boolean
  /** Google language code pages are translated to; null follows the first preferred language. */
  translateTarget: string | null
  /** Languages never offered for translation; unset means the languages you read (the preferred languages). */
  translateNeverLanguages?: string[]
  /** Languages translated without asking. */
  translateAlwaysLanguages: string[]
  /** Hosts never offered for translation ("Never Translate This Site"). */
  translateNeverSites: string[]
  /** Chrome's "Save and fill addresses". */
  autofillAddresses: boolean
  passwordOffers: boolean
  passwordSuggestions: boolean
  /** Chrome's "Save and fill payment methods". */
  autofillCards: boolean
  /** Chrome's "Always verify when using autofill": Touch ID before a saved card is filled in. */
  autofillCardAuth: boolean
}

export interface PasskeyInfo {
  id: string
  profileId: string
  rpId: string
  rpName: string
  userName: string
  userDisplayName: string
  userId: string
  createdAt: number
  lastUsedAt: number | null
}

export interface ProxySettings {
  mode: 'system' | 'direct' | 'manual'
  /** host:port, used in manual mode. */
  server: string
}

export type ThreatListAction = 'status' | 'refresh' | 'remove' | 'auto' | 'manual' | 'googleOn' | 'googleOff'
export interface ThreatListStatus {
  automatic?: boolean
  automaticAvailable?: boolean
  listFailed?: boolean
  googleAvailable?: boolean
  googleEnabled?: boolean
  googleFailed?: boolean
  domains: number
  published: number
  unreadable: boolean
  pending?: 'refresh' | 'remove'
}

export interface BrowserInfo {
  versions: { app: string; electron: string; chrome: string; node: string; v8: string }
  userData: string
  downloads: string
  profileName: string
  proxyControlled: boolean
  proxyFailed: boolean
  dnsFailed: boolean
  spellcheckLanguages: string[]
  activeSpellcheckLanguages: string[]
  /** The hardware acceleration setting the app launched with; differs from the setting until relaunch. */
  hardwareAcceleration: boolean
  nativeCookieBlocking: boolean
  cookieExtension?: boolean
  /** Widevine DRM module state, e.g. "Installed (4.10.3112.0)", or null when this build has no Widevine. */
  widevine: string | null
  /** Build capability is independent of whether this particular profile can use the service. */
  webPushBuiltIn: boolean
  webPushConfigured: boolean
  /** The calling page's profile, null in incognito. */
  profileId: string | null
  arch: string
  packaged: boolean
  systemLanguages: string[]
}

export type ClearRange = 'hour' | 'day' | 'week' | 'month' | 'all'

export interface SiteDataEntry {
  domain: string
  cookies: number
}

export interface SitePermissionEntry {
  origin: string
  permission: string
  setting: 'allow' | 'block'
}

export interface TabMemoryEntry {
  tabId: string
  title: string
  url: string
  favicon: string | null
  pid: number
  memoryMB: number
  cpu: number
  visible: boolean
  sleepBlocker: string | null
  audible: boolean
}

export interface ExtensionInfo {
  id: string
  name: string
  version: string
  updateVersion?: string
  description?: string
  unpacked?: boolean
  icon: string | null
  enabled: boolean
}

export interface AppState {
  profiles: Profile[]
  spaces: Space[]
  tabs: Record<string, Tab>
  folders: Record<string, Folder>
  splits: Record<string, Split>
  windows: Record<number, WindowState>
  archive: ArchiveEntry[]
  downloads: Download[]
  settings: Settings
  extensions: Record<string, ExtensionInfo[]>
  lastSession: LastSession
  canUndo: boolean
  canRedo: boolean
  isDefaultBrowser: boolean
  platform: string
  appVersion: string
  hasUpdateFeed: boolean
  /** Without a feed, OpenArc can download a signed release and replace itself. */
  selfUpdates: boolean
  /** A checked update that installs at the next restart. */
  updateReady: string | null
  /** The first run after an update, until its card is closed. */
  updatedTo: string | null
  /** When a background or manual update check last finished. */
  updateCheckedAt: number
}

interface LastSession {
  mru: string[]
  activeSpaceId: string | null
  activeTabBySpace: Record<string, string | null>
  sidebarCollapsed: boolean
  bounds: Rect | null
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface ContentSlot {
  tabId: string
  rect: Rect
  radius: number
}

export type DeviceKind = 'bluetooth' | 'hid' | 'serial' | 'usb'

type OverlayKind =
  | 'deviceChooser'
  | 'tabIcon'
  | 'commandBar'
  | 'littleSpaces'
  | 'sidebar'
  | 'siteControls'
  | 'toolbarExtensions'
  | 'captureArea'
  | 'spaceEditor'
  | 'newProfile'
  | 'downloads'
  | 'tabSwitcher'
  | 'peek'
  | 'rename'
  | 'permission'
  | 'screenShare'
  | 'passkey'
  | 'moveTab'
  | 'translate'
  | 'autofillSave'

export interface PasskeyPrompt {
  requestId: string
  mode: 'create' | 'get'
  incognito?: boolean
  rpId: string
  rpName: string
  origin: string
  userName?: string
  userDisplayName?: string
  candidates?: { id: string; userName: string; userDisplayName: string }[]
  touchIdAvailable: boolean
  verifying?: boolean
  error?: string
}

export type SystemAccessTarget = 'camera' | 'microphone' | 'location' | 'notifications'
export interface SystemAccessIssue {
  target: SystemAccessTarget
  status: 'denied' | 'disabled' | 'restricted' | 'unavailable'
}

export interface OverlayState {
  kind: OverlayKind
  peekClosing?: boolean
  /** Preview kept live underneath a centered Command Bar. */
  peekBehind?: string
  hoverDownloads?: boolean
  downloadId?: string
  anchor?: Rect
  /** Changes on a new opening, stays stable for backdrop and hover updates. */
  overlayId?: number
  moveRequestId?: string
  developerAddress?: 'click' | 'shortcut'
  /** Command Bar: prefill text and whether Enter replaces the current tab. */
  query?: string
  mode?: 'new' | 'current' | 'icon'
  spaceId?: string
  tabId?: string
  folderId?: string
  /** Move confirmation: how many tabs are moving. */
  count?: number
  /** Keep the hover sidebar visible underneath (popover opened from the floating sidebar). */
  withSidebar?: boolean
  /** Continue a visible blank-window sidebar without replaying the edge reveal. */
  sidebarHandoff?: boolean
  permission?: {
    requestId: string
    origin: string
    permission: string
    fromDocumentPip?: boolean
    storageParent?: string
    system?: SystemAccessIssue
    file?: { name: string; directory: boolean; readOnly: boolean; restricted?: false } | { directory: boolean; restricted: true }
    external?: { application: string; canRemember: boolean; typed?: boolean }
    webProtocol?: { scheme: string; previousOrigin?: string }
  }
  canShareSystemAudio?: boolean
  canShareTabAudio?: boolean
  screenTypes?: ('tab' | 'screen' | 'window')[]
  screenSources?: { id: string; name: string; thumbnail: string; isScreen: boolean; isTab?: boolean; icon?: string }[]
  /** Chrome's device chooser (Bluetooth, HID, serial, USB); the list updates while it's open. */
  chooser?: { requestId: string; origin: string; kind: DeviceKind; devices: { id: string; name: string }[] }
  /** Built-in Touch ID passkey creation / sign-in sheet. */
  passkey?: PasskeyPrompt
  /** The offer to save an address or a card a form held. */
  autofillSave?: AutofillSaveOffer
  /** Downscaled snapshots of visible page views behind Command Bar for real frosted-glass blur. */
  backdrop?: { rect: Rect; dataUrl: string }[]
}

export interface SearchResult {
  kind: 'tab' | 'history' | 'suggestion' | 'url' | 'search' | 'action' | 'archive'
  id: string
  title: string
  subtitle?: string
  url?: string
  /** Search-only Unicode spelling of an international address. */
  searchAlias?: string
  favicon?: string | null
  tabId?: string
  actionId?: string
}

export interface HistoryEntry {
  id: number
  url: string
  title: string
  favicon: string | null
  visitedAt: number
  visitCount: number
}

/** Incremental state update: replaced top-level keys plus changed entries (null = removed). */
export interface StatePatch {
  download?: Download
  set: Partial<AppState>
  entries: {
    tabs?: Record<string, Tab | null>
    folders?: Record<string, Folder | null>
    splits?: Record<string, Split | null>
    windows?: Record<string, WindowState | null>
  }
}

/**
 * Where a pop-out was last left. Arc keeps it wherever it is dropped (no corner snapping), and remembers the size as a
 * box the next picture is fitted inside. No position means the default: the top left of the work area.
 */
export interface PipPlacement {
  x?: number
  y?: number
  width: number
  height: number
  displayId?: number
}

/** What the picture-in-picture pop-out's controls show. */
export interface PipState {
  tabId: string
  kind: 'video' | 'document'
  /** Site name: the pop-out's title. */
  host: string
  /** Call pop-out only: the site has an in-call chat the bar's chat button can toggle (Google Meet). */
  chat?: boolean
  playing: boolean
  time: number
  /** 0 for live streams and unknown lengths. */
  duration: number
  /** When `time` was read (ms), so the scrubber can run between updates. */
  at: number
}

export type ScreenCaptureStart = 'started' | 'audio-unavailable' | 'failed'

/** What keeps a tab from being put to sleep, as reported by the page (Chrome's Memory Saver rules). */
export interface PageLiveState {
  capturing: boolean
  /** A live camera track; `capturing` is also true for the microphone alone. */
  camera: boolean
  /** A live microphone track. */
  microphone: boolean
  sharing: boolean
  /** Receiving remote WebRTC media does not imply access to a local camera or microphone. */
  rtcMedia?: boolean
  device: boolean
  pip: boolean
  formEdited: boolean
}
