import { linkDestination, savedLinkSpace } from '@shared/linkRouting'
import { respondToScreenShare } from './displayCapture'
import { floatingSidebarWidth, foldedParent, folderPreviews, previewTabs, selectionSpaceId, SIDEBAR_FLOAT, SIDEBAR_HIDE_MARGIN, sidebarHidden, sidebarInset } from '@shared/sidebar'
import { isUiRequest, lockUiView, retireUiView } from './uiSecurity'
import { onPageIpc } from './pageIpc'
import { commandBarMenu } from './contextMenu'
import { BaseWindow, dialog, screen, systemPreferences, WebContentsView, type Menu, type PopupOptions, type Session, type WebContents } from 'electron'
import type { ActionPayload, CommandBarContext, EventMap, EventName } from '@shared/actions'
import { allowsBackdropScroll, anchorsToSiteControls, hasPointer, overlayRequestId } from '@shared/overlays'
import type { ArchiveEntry, ContentSlot, LibrarySection, OverlayState, Rect, Space, SplitDirection, Tab, WindowKind, WindowState } from '@shared/types'
import { addressText, hostOf, internalUrlFor, isDevModeSite, shownUrl, siteName } from '@shared/urls'
import { preloadPath, uiUrl } from './paths'
import { concealProgress, PEEK_EXIT_MS, PEEK_RADIUS, POPOVER_EXIT_MS, revealProgress, SIDEBAR_DOCK_MS, SIDEBAR_REVEAL_IN_MS, SIDEBAR_REVEAL_OUT_MS, sidebarProgress } from '@shared/motion'
import { mark } from './perf'
import { canSaveDocument, syncExtensionTab, listenForBrowserHints, privateDownloadsOnClose, privatePeers, privateUiSession, privateVisibilityChanged, releasePrivateUi, respondToPermission, retirePrivateUiAfterUse } from './profiles'
import { favoriteSpaceId, newTab, restrictSplitSelections, store, tabsIn, uid } from './store'
import { MAX_RECENT_TABS, regularRecentIds, setWindowSpace } from './tabHistory'
import { watchShortcuts } from './shortcuts'
import { pip } from './pip'
import { setViewBackground, setViewRadius } from './viewLayers'
import { tabs } from './tabs'
import { respondToDeviceChooser } from './devices'
import { passkeyDismissed } from './passkeys'
import { autofillSaveDismissed, dismissFieldSuggestions } from './autofill'
import type { AutofillPopup } from '@shared/autofill'
import { cancelProfileMove, withProfileMove } from './moveConfirm'
import { nativeWindowId, nativeWindows, type ScrollPhase } from './nativeWindows'

const LITTLE_LIGHTS = { x: 10, y: 16 }
// A timed-out capture is still pending in Chromium. Drop redundant animation
// frames until it settles. Each new selection must use a fresh snapshot.
const capturing = new WeakSet<WebContents>()
async function animationSnapshot(wc: WebContents): Promise<Electron.NativeImage | null> {
  if (wc.isDestroyed() || capturing.has(wc)) return null
  capturing.add(wc)
  try {
    return await wc.capturePage()
  } catch {
    return null
  } finally {
    capturing.delete(wc)
  }
}

const TRAFFIC_LIGHTS = { x: 16, y: 16 }
const FLOATING_LIGHTS = { x: SIDEBAR_FLOAT + 13, y: SIDEBAR_FLOAT + 17 }
/** Until a dismissed card has shrunk away. The transparent view above the page takes clicks for as long as it stays. */
const popoverExitMs = (): number => systemPreferences.getAnimationSettings().prefersReducedMotion ? COMMAND_BAR_DETACH_MS : POPOVER_EXIT_MS + 16
/** Two frames, so the view never comes back showing the last bar it painted. */
const COMMAND_BAR_DETACH_MS = 32
/** Test hook: `desktop` (or `desktop-idle` for the inactive look) opens windows behind every app and never focuses them, so visual checks don't take over the screen. */
const TEST_WINDOW = process.env.OA_TEST_WINDOW
const HUD_NAMES = ['status', 'toast', 'find', 'swipe', 'autofill'] as const
type HudName = (typeof HUD_NAMES)[number]

const uiPreferences = (): Electron.WebPreferences => ({ preload: preloadPath('shell'), sandbox: true, contextIsolation: true, backgroundThrottling: false })

function uiView(view: string, extra: Record<string, string>, session?: Session, load = true, child?: WebContents): WebContentsView {
  // Electron supplies the WebContents of a window.open child, which already has its preferences but drops the throttling one.
  const v = new WebContentsView({ ...(child ? { webContents: child } : {}), webPreferences: { session, ...uiPreferences() } })
  if (child) child.setBackgroundThrottling(false)
  lockUiView(v.webContents)
  if (session) v.webContents.once('devtools-opened', () => retirePrivateUiAfterUse(session))
  setViewBackground(v, '#00000000')
  watchShortcuts(v.webContents)
  if (view === 'shell' || view === 'little') listenForBrowserHints(v.webContents)
  if (load) v.webContents.loadURL(uiUrl(view, extra))
  return v
}

function closeUi(wc: WebContents): void {
  retireUiView(wc)
  if (!wc.isDestroyed()) wc.close()
}

interface Hud {
  view: WebContentsView
  attached: boolean
  pending?: boolean
  ready: boolean
  queue: [EventName, unknown][]
  timer?: NodeJS.Timeout
  toastWidth?: number
  share?: { id: string; url: string; profileId: string }
}

interface SharedPreview {
  pendingPage?: number
  width: number
  jpeg?: Buffer
  sent?: boolean
}

const sharedCaptures = new WeakSet<WebContents>()

const round = (r: Rect): Electron.Rectangle => ({
  x: Math.round(r.x),
  y: Math.round(r.y),
  width: Math.max(1, Math.round(r.width)),
  height: Math.max(1, Math.round(r.height))
})

const sameRect = (a: Rect | null, b: Rect): boolean =>
  !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/** Overlays that keep the hover sidebar visible underneath when opened from it. */
const SIDEBAR_POPOVERS = new Set<OverlayState['kind']>(['commandBar', 'siteControls', 'downloads', 'rename', 'spaceEditor', 'newProfile', 'tabIcon', 'translate'])

export class BrowserWindowController {
  readonly id: number
  readonly kind: WindowKind
  /** Made by an extension, with a size of its own. */
  readonly popup: boolean
  readonly win: BaseWindow
  private placed: Rect
  // A background window that has never had focus has not lost it.
  lostFocus = false
  readonly shell: WebContentsView
  private overlay: WebContentsView
  private overlayState: OverlayState | null = null
  private overlayAttached = false
  private overlayUnavailable = false
  private overlayGeneration = 0
  private backdropTimer?: NodeJS.Timeout
  private backdropRevision = 0
  private commandDraftId?: number
  /** HUD views are created on first use; most windows never show a toast or the find bar. */
  private huds = new Map<HudName, Hud>()
  /** The next HUD's view, already in the overlay's process. */
  private spareHud?: WebContentsView
  private openingHud = false
  private prewarmTimer: NodeJS.Timeout | null = null
  private statusTimer: NodeJS.Timeout | null = null
  private statusOwner: { tabId: string; url: string; right?: boolean } | null = null
  private slots: ContentSlot[] = []
  private sharedPreviews = new Map<string, SharedPreview>()
  private localPages = new Map<string, string>()
  private attached = new Map<string, WebContentsView>()
  private viewRadius = new WeakMap<WebContentsView, number>()
  private frozen = false
  private selectionRevision = 0
  private freezeTimer: NodeJS.Timeout | null = null
  private peekRect: Rect | null = null
  private htmlFullscreenTab: string | null = null
  private fullscreenNotice?: NodeJS.Timeout
  private browserFullscreenPages?: WeakSet<WebContentsView>
  private htmlNativeTransition: 'entering' | 'active' | 'leaving' | null = null
  private cancelHtmlEscapeWait: (() => void) | null = null
  private pendingFocus: string | null = null
  private readonly privateUi?: Session
  private confirmingDownloads = false
  private approvedDownloads = 0
  private documentClose?: 'pending' | 'approved'
  private documentsClosing?: Promise<void>
  private littleArchiveTimer: ReturnType<typeof setTimeout> | null = null
  private littleIdleSince: number | null = null

  constructor(kind: WindowKind, opts: { library?: LibrarySection; url?: string; spaceId?: string; profileId?: string; bounds?: Rect | null; blank?: boolean; sidebarCollapsed?: boolean; inactive?: boolean; popup?: boolean }) {
    this.kind = kind
    this.popup = !!opts.popup
    const little = kind === 'little'
    const display = screen.getPrimaryDisplay().workArea
    let saved = opts.bounds
    if (saved && !little) {
      const { x, y, width, height } = saved
      // Keep placements spanning displays. Recenter only if the previous desktop is unreachable.
      const reachable = screen.getAllDisplays().some(({ workArea: area }) =>
        x < area.x + area.width && x + width > area.x && y < area.y + area.height && y + height > area.y
      )
      if (!reachable) {
        const w = Math.min(width, display.width)
        const h = Math.min(height, display.height)
        saved = { x: display.x + Math.round((display.width - w) / 2), y: display.y + Math.round((display.height - h) / 2), width: w, height: h }
      }
    }
    const width = Math.min(1440, display.width - 80)
    const height = Math.min(920, display.height - 60)
    const space = store.state.spaces.find((s) => s.id === opts.spaceId) ?? store.state.spaces[0]

    this.win = new BaseWindow({
      ...(saved ?? { width, height }),
      minWidth: opts.popup ? 300 : little ? 420 : 640,
      minHeight: opts.popup ? 160 : little ? 320 : 420,
      titleBarStyle: 'hidden',
      trafficLightPosition: little ? LITTLE_LIGHTS : TRAFFIC_LIGHTS,
      // As in Arc, the window is glass that blurs the desktop while it's active; the shell tints it with the Space's theme (shared/theme.ts is calibrated for `hud`).
      vibrancy: 'hud',
      visualEffectState: TEST_WINDOW ? (TEST_WINDOW === 'desktop-idle' ? 'inactive' : 'active') : 'followWindow',
      backgroundColor: '#00000000',
      ...(TEST_WINDOW ? { type: 'desktop' } : {}),
      show: false,
      title: 'OpenArc'
    })
    this.id = this.win.id
    this.placed = this.win.getBounds()

    const profileId = opts.profileId ?? space.profileId
    const activeSpaceId = kind === 'main' ? space.id : `${kind}-${this.id}`
    const state: WindowState = {
      id: this.id,
      kind,
      profileId,
      activeSpaceId,
      activeTabBySpace: kind === 'main' && !opts.blank ? { ...store.state.lastSession.activeTabBySpace } : {},
      focusedTabId: kind === 'main' && !opts.blank ? store.state.lastSession.activeTabBySpace[activeSpaceId] ?? null : null,
      sidebarCollapsed: kind === 'main' ? opts.sidebarCollapsed ?? store.state.lastSession.sidebarCollapsed : kind === 'little',
      peekTabId: null,
      mru: kind === 'main' ? [...store.state.lastSession.mru] : []
    }
    if (kind === 'incognito') {
      const peer = Object.values(store.state.windows).find(w => w.kind === 'incognito' && w.profileId === profileId)
      const defaults = peer ?? store.state.profiles.find(p => p.id === profileId)
      state.blockedPermissions = [...(defaults?.blockedPermissions ?? store.state.settings.blockedPermissions)]
      state.allowPopups = defaults?.allowPopups ?? store.state.settings.allowPopups
      for (const key of ['blockJavaScript', 'blockImages', 'blockSound', 'downloadPdfs'] as const) if (peer?.[key]) state[key] = true
    }
    store.update((s) => (s.windows[this.id] = state), { persist: false })

    if (kind === 'incognito') this.privateUi = privateUiSession(this.id, profileId)
    this.shell = uiView(little ? 'little' : 'shell', { windowId: String(this.id), ...(opts.library && { library: opts.library }) }, this.privateUi)
    this.overlay = uiView('overlay', { windowId: String(this.id) }, this.privateUi, false)
    this.win.contentView.addChildView(this.shell)
    store.addTarget(this.shell.webContents, { pages: this.localPages })
    store.addTarget(this.overlay.webContents, { pages: this.localPages })
    this.watchControls(this.shell, little ? 'little' : 'shell')
    this.watchControls(this.overlay, 'overlay')

    this.layoutShell()
    if (kind === 'incognito') {
      const refresh = () => privateVisibilityChanged(this.id)
      this.win.on('minimize', refresh)
      this.win.on('restore', refresh)
      this.win.on('hide', refresh)
      this.win.on('show', refresh)
    }
    this.win.on('resize', () => this.layoutShell())
    if (kind === 'main') {
      const rememberBounds = () => {
        if (this.state && !this.win.isDestroyed()) store.rememberPlacement(this.state, this.placement())
      }
      this.win.on('moved', rememberBounds)
      this.win.on('resized', rememberBounds)
      this.win.on('leave-full-screen', rememberBounds)
    }
    if (little && !opts.popup) {
      // Only a change counts. A window clamped to a smaller display, or an older one closing, must not replace the saved size.
      let last = this.win.getBounds()
      const rememberSize = () => {
        // A zoomed or fullscreen window reports the frame it was created with.
        if (this.win.isDestroyed() || !this.win.isNormal()) return
        const { width, height } = this.win.getBounds()
        if (width === last.width && height === last.height) return
        last = { ...last, width, height }
        store.update(s => (s.settings.littleSize = { width, height }))
      }
      this.win.on('resized', rememberSize)
      this.win.on('blur', rememberSize)
      this.win.on('close', rememberSize)
    }
    this.win.on('focus', () => {
      this.lostFocus = false
      windows.setFocused(this)
      this.resumeSharedPages()
      this.littleIdleSince = null
      this.clearLittleArchiveTimer()
      this.send('windowFocus', true)
      this.focusIdleShell()
    })
    this.win.on('blur', () => {
      this.lostFocus = true
      this.send('windowFocus', false)
      if (this.kind === 'little') {
        this.littleIdleSince = Date.now()
        this.scheduleLittleArchive()
      }
    })
    this.win.on('enter-full-screen', () => {
      this.send('fullscreen', true)
      this.updateTrafficLights()
      if (this.htmlNativeTransition === 'entering') {
        this.htmlNativeTransition = 'active'
        this.syncHtmlWindow()
      }
    })
    this.win.on('leave-full-screen', () => {
      this.cancelHtmlEscapeWait?.()
      this.send('fullscreen', false)
      this.updateTrafficLights()
      const requested = this.htmlNativeTransition === 'leaving'
      this.htmlNativeTransition = null
      if (requested) this.syncHtmlWindow()
      else this.exitHtmlFullscreen()
      if (this.browserFullscreenPages) setImmediate(() => {
        if (this.win.isDestroyed() || this.win.isFullScreen()) return
        this.browserFullscreenPages = undefined
        if (!this.frozen) this.layoutFullscreenPages()
      })
    })
    // Three-finger swipes, when macOS is set to "Swipe between pages" with three fingers.
    this.win.on('swipe', (_e, direction) => {
      const tabId = this.focusedTabId()
      if (tabId && (direction === 'left' || direction === 'right')) this.swipeNavigate(tabId, direction === 'right' ? 1 : -1, true)
    })
    this.win.on('close', event => {
      if (event.defaultPrevented) return
      const pending = this.kind === 'incognito' ? privateDownloadsOnClose(this.id) : 0
      if (pending > this.approvedDownloads && !windows.downloadQuitApproved) {
        event.preventDefault()
        if (!this.confirmingDownloads) void this.confirmDownloadClose(pending)
        return
      }
      if (!windows.quitting && this.documentClose !== 'approved' && this.ownPages().size) {
        event.preventDefault()
        if (!this.documentClose) this.documentsClosing = this.confirmDocumentClose()
        return
      }
      this.onClose()
    })
    this.win.on('closed', () => {
      windows.remove(this)
      // BaseWindow.destroy() skips close and leaves child WebContents alive.
      if (this.state) this.onClose(true)
    })
    this.overlay.webContents.on('did-finish-load', () => {
      void this.openSpareHud()
      if (!this.overlayState || this.overlayUnavailable) return
      this.overlay.webContents.send('overlay', this.overlayState)
      if (this.overlayState.kind !== 'sidebar') this.overlay.webContents.focus()
    })
    this.overlay.webContents.on('context-menu', (_event, params) => {
      const bar = this.overlayState
      if (bar?.kind !== 'commandBar' || !params.isEditable || !this.overlayAttached) return
      commandBarMenu(this, this.overlay.webContents, params, () => this.overlayAttached && this.overlayState?.overlayId === bar.overlayId)
    })
    this.shell.webContents.once('did-finish-load', () => {
      if (!this.state || this.win.isDestroyed()) return
      mark('shell-loaded')
      if (TEST_WINDOW || opts.inactive) this.win.showInactive()
      else {
        this.win.show()
        this.focusIdleShell()
      }
      // Background routes can stay open without ever receiving a blur event.
      if (little && opts.inactive && !this.win.isFocused()) {
        this.littleIdleSince = Date.now()
        this.scheduleLittleArchive()
      }
      mark('window-shown')
      this.send('windowFocus', TEST_WINDOW ? TEST_WINDOW !== 'desktop-idle' : this.win.isFocused())
      this.syncNewTabRow()
      this.updateTrafficLights()
      this.overlay.webContents.loadURL(uiUrl('overlay', { windowId: String(this.id) }))
      if (this.kind !== 'incognito') this.prewarmTimer = setTimeout(() => this.prewarmHud('toast'), 1500)
    })

    if (opts.url) this.newTab({ url: opts.url })
    else if (kind === 'little' || kind === 'incognito') this.openOverlay({ kind: 'commandBar', mode: 'new' })
  }

  get state(): WindowState {
    return store.state.windows[this.id]
  }

  reveal(reason: 'tab' | 'window'): void {
    if (!this.state || this.win.isDestroyed()) return
    if (reason === 'tab' && this.overlayState?.kind === 'commandBar') this.closeOverlay(true)
    if (this.shell.webContents.isLoadingMainFrame()) return
    if (this.win.isMinimized()) this.win.restore()
    if (!this.win.isVisible()) this.win.show()
    this.win.focus()
  }

  private clearLittleArchiveTimer(): void {
    if (!this.littleArchiveTimer) return
    clearTimeout(this.littleArchiveTimer)
    this.littleArchiveTimer = null
  }

  /** Arc closes idle Little windows after the configured archive delay. */
  scheduleLittleArchive(): void {
    this.clearLittleArchiveTimer()
    if (this.kind !== 'little' || this.littleIdleSince === null || !this.state || this.win.isDestroyed()) return
    const after = store.state.settings.archiveLittleArcsAfter
    const ms = after === '1h' ? 3_600_000 : after === '12h' ? 43_200_000 : after === '24h' ? 86_400_000 : 0
    if (!ms) return
    this.littleArchiveTimer = setTimeout(() => {
      this.littleArchiveTimer = null
      if (this.win.isDestroyed() || this.win.isFocused() || !this.state) return
      const busy = this.hasPendingInput || Object.values(store.state.tabs).some((tab) => {
        if (tab.windowScope !== this.id) return false
        return tabs.activityBlocker(tab.id) !== null
      })
      if (!busy) return this.closeNow()
      this.littleIdleSince = Date.now()
      this.scheduleLittleArchive()
    }, Math.max(0, this.littleIdleSince + ms - Date.now()))
  }

  private setState(fn: (w: WindowState) => void, persistSession = false): void {
    const space = this.state?.activeSpaceId
    const active = this.activeTabId()
    store.updateWindow(this.id, fn, persistSession)
    if (space !== this.state?.activeSpaceId || active !== this.activeTabId()) {
      this.selectionRevision++
      if (this.frozen) {
        this.finishFreeze()
        if (this.matchesLayout(this.slots)) this.placePages(this.slots)
      }
    }
    if (this.findTab && this.findTab !== this.focusedTabId()) this.dismissFind()
    if (this.htmlFullscreenTab && this.htmlFullscreenTab !== this.focusedTabId()) this.exitHtmlFullscreen()
  }

  private markShownActive(): void {
    const lastActiveAt = Date.now()
    for (const id of this.shownTabIds()) {
      tabs.patch(id, { lastActiveAt }, true)
      const row = tabs.rowId(id)
      if (row !== id) tabs.patch(row, { lastActiveAt }, true)
    }
  }

  send<K extends EventName>(event: K, payload?: EventMap[K]): void {
    for (const wc of this.uiContents()) if (!wc.isDestroyed()) wc.send(event, payload)
  }

  /** Only the overlay view reads the overlay state, which can carry Command Bar backdrop images. */
  private sendOverlayState(): void {
    const wc = this.overlay.webContents as WebContents | undefined
    if (wc && !wc.isDestroyed()) wc.send('overlay', this.overlayState)
    this.syncNewTabRow()
  }

  private syncNewTabRow(): void {
    const bar = this.overlayState
    if (!this.shell.webContents.isDestroyed()) this.shell.webContents.send('newTabOpen', bar?.kind === 'commandBar' && bar.mode === 'new')
  }

  uiContents(): WebContents[] {
    const all = [this.shell.webContents, this.overlay.webContents, ...[...this.huds.values()].map((h) => h.view.webContents)] as (WebContents | undefined)[]
    return all.filter((wc): wc is WebContents => !!wc && !wc.isDestroyed())
  }

  ownsUi(wc: WebContents): boolean {
    return this.uiContents().some((c) => c.id === wc.id)
  }

  // -------------------------------------------------------------------------
  // Layout
  // -------------------------------------------------------------------------

  /** A stalled browser control must not leave a full-window input shield or a page still. */
  private watchControls(view: WebContentsView, name: 'little' | 'shell' | 'overlay'): void {
    const wc = view.webContents
    const live = (): boolean => !wc.isDestroyed() && !this.win.isDestroyed() && !!this.state
    let timer: NodeJS.Timeout | undefined
    let lastAttempt = -Infinity
    let attempts = 0
    let restarting = false
    let generation = 0
    const release = (): void => {
      if (!live()) return
      if (view === this.overlay) this.suspendOverlay()
      else {
        this.selectionRevision++
        if (this.frozen) this.unfreeze(this.slots)
      }
    }
    const sync = (): void => {
      if (!live() || restarting || wc.isCrashed()) return
      clearTimeout(timer)
      wc.send('windowFocus', TEST_WINDOW ? TEST_WINDOW !== 'desktop-idle' : this.win.isFocused())
      wc.send('fullscreen', this.win.isFullScreen())
      if (view === this.shell) {
        this.syncNewTabRow()
        wc.send('layoutRequested')
      } else if (this.overlayUnavailable) {
        this.overlayUnavailable = false
        if (this.overlayState) this.openOverlay(this.overlayState)
        else this.sendOverlayState()
      }
    }
    // Retry a second loss or failed navigation without spinning on a broken UI bundle.
    const retryOnFocus = (): void => {
      attempts = 0
      restart()
    }
    const restart = (): void => {
      if (!live()) return
      release()
      clearTimeout(timer)
      this.win.off('focus', retryOnFocus)
      const attempt = ++generation
      restarting = true
      if (performance.now() - lastAttempt > 10_000) attempts = 0
      if (attempts >= 3) {
        this.win.once('focus', retryOnFocus)
        return
      }
      const load = (): void => {
        if (attempt !== generation || !live()) return
        attempts++
        lastAttempt = performance.now()
        // A stalled renderer can leave the replacement navigation pending indefinitely.
        timer = setTimeout(restart, 5000)
        void wc.loadURL(uiUrl(name, { windowId: String(this.id) })).then(() => {
          if (attempt !== generation) return
          restarting = false
          sync()
        }, () => {
          if (attempt === generation) restart()
        })
      }
      if (attempts) timer = setTimeout(load, 500 * attempts)
      else load()
    }
    wc.once('destroyed', () => {
      clearTimeout(timer)
      this.win.off('focus', retryOnFocus)
    })
    wc.on('unresponsive', () => {
      if (restarting || !live()) return
      release()
      clearTimeout(timer)
      timer = setTimeout(restart, 5000)
    })
    wc.on('responsive', sync)
    wc.on('render-process-gone', (_event, details) => {
      this.sidebarEdits.delete(wc)
      if (details.reason !== 'clean-exit') restart()
    })
    onPageIpc(wc, 'control-render-failed', event => {
      if (isUiRequest(event)) restart()
    })
    if (view === this.shell) wc.on('did-start-loading', () => {
      this.sidebarEdits.delete(wc)
      for (const preview of this.sharedPreviews.values()) preview.sent = false
    })
  }

  private layoutShell(): void {
    const { width, height } = this.win.getContentBounds()
    this.shell.setBounds({ x: 0, y: 0, width, height })
    if (this.overlayAttached) this.applyOverlayBounds()
    if (this.htmlFullscreenTab) this.layoutFullscreenPages()
    else if (!this.slots.length) this.positionToast()
    if (store.state.settings.sidebarPosition === 'right' && !this.trafficLightTimer && !this.trafficLightDelay) this.updateTrafficLights()
  }

  private trafficLightTimer: NodeJS.Timeout | null = null
  private trafficLightDelay: NodeJS.Timeout | null = null
  private trafficLightPos = { ...TRAFFIC_LIGHTS }
  private trafficLightsVisible = true

  private stopTrafficLightAnim(): void {
    if (this.trafficLightDelay) clearTimeout(this.trafficLightDelay)
    if (this.trafficLightTimer) clearInterval(this.trafficLightTimer)
    this.trafficLightDelay = null
    this.trafficLightTimer = null
  }

  /** Resting position of the macOS traffic lights: always anchored at the top-left of the sidebar. */
  private visibleTrafficLightPos(float = sidebarInset(this.state) || sidebarHidden(this.state)): { x: number; y: number } {
    if (this.kind === 'little') return LITTLE_LIGHTS
    const { x, y } = float ? FLOATING_LIGHTS : TRAFFIC_LIGHTS
    if (store.state.settings.sidebarPosition === 'right') {
      const { width } = this.win.getContentBounds()
      const library = sidebarHidden(this.state) ? null : this.libraryWidth
      return { x: Math.max(x, width - (library ?? (float ? this.floatingWidth() + 2 * SIDEBAR_FLOAT : store.state.settings.sidebarWidth)) + x), y }
    }
    return { x, y }
  }

  private libraryWidth: number | null = null

  setLibraryWidth(width: number | null): void {
    this.libraryWidth = width
    if (store.state.settings.sidebarPosition === 'right') this.updateTrafficLights()
  }

  private floatingWidth(): number {
    return floatingSidebarWidth(store.state.settings.sidebarWidth, this.kind)
  }

  private hiddenTrafficLightPos(travel?: number, float?: boolean): { x: number; y: number } {
    const right = store.state.settings.sidebarPosition === 'right'
    const dist = travel ?? store.state.settings.sidebarWidth
    const base = this.visibleTrafficLightPos(float)
    return { x: right ? base.x + dist : base.x - dist, y: base.y }
  }

  /** Slides macOS traffic lights smoothly with the sidebar instead of popping them in/out. */
  animateTrafficLights(show: boolean, durationMs: number, curve: 'in' | 'out' | 'dock' = 'in', travel?: number, delayMs = 0): void {
    if (process.platform !== 'darwin' || this.win.isDestroyed()) return
    if (this.kind === 'little' || this.win.isFullScreen() || systemPreferences.getAnimationSettings().prefersReducedMotion) return this.updateTrafficLights()
    this.stopTrafficLightAnim()
    const run = (): void => {
      if (this.win.isDestroyed() || this.win.isFullScreen()) return
      const hiddenPos = this.hiddenTrafficLightPos(travel, curve === 'dock' ? false : undefined)
      const target = show ? this.visibleTrafficLightPos() : hiddenPos
      const from = this.trafficLightsVisible ? { ...this.trafficLightPos } : hiddenPos
      if (show && !this.trafficLightsVisible) {
        this.trafficLightsVisible = true
        this.trafficLightPos = { ...from }
        this.win.setWindowButtonPosition({ x: Math.round(from.x), y: Math.round(from.y) })
        this.win.setWindowButtonVisibility(true)
      }
      if (Math.abs(from.x - target.x) < 1 && Math.abs(from.y - target.y) < 1) {
        this.trafficLightPos = { ...target }
        this.win.setWindowButtonPosition({ x: Math.round(target.x), y: Math.round(target.y) })
        this.trafficLightsVisible = show
        if (!show) this.win.setWindowButtonVisibility(false)
        return
      }
      const ease = curve === 'dock' ? sidebarProgress : curve === 'out' ? concealProgress : revealProgress
      // CSS shortens a transition that reverses partway by the distance already covered.
      const duration = curve === 'dock' || !travel ? durationMs : durationMs * Math.min(1, Math.abs(target.x - from.x) / travel)
      const started = performance.now()
      this.trafficLightTimer = setInterval(() => {
        if (this.win.isDestroyed() || this.win.isFullScreen()) return this.stopTrafficLightAnim()
        const t = Math.min(1, (performance.now() - started) / duration)
        const p = ease(t)
        const x = from.x + (target.x - from.x) * p
        const y = from.y + (target.y - from.y) * p
        if (Math.round(x) !== Math.round(this.trafficLightPos.x) || Math.round(y) !== Math.round(this.trafficLightPos.y)) {
          this.win.setWindowButtonPosition({ x: Math.round(x), y: Math.round(y) })
        }
        this.trafficLightPos = { x, y }
        if (t >= 1) {
          this.stopTrafficLightAnim()
          this.trafficLightsVisible = show
          if (!show) this.win.setWindowButtonVisibility(false)
        }
      }, 8)
    }
    if (delayMs > 0) this.trafficLightDelay = setTimeout(() => { this.trafficLightDelay = null; run() }, delayMs)
    else run()
  }

  /** In step with the hover sidebar's CSS transition. */
  private slideTrafficLights(show: boolean): void {
    this.animateTrafficLights(show, show ? SIDEBAR_REVEAL_IN_MS : SIDEBAR_REVEAL_OUT_MS, show ? 'in' : 'out', this.floatingWidth() + SIDEBAR_HIDE_MARGIN, show ? 10 : 6)
  }

  updateSidebarGeometry(): void {
    if (this.win.isDestroyed()) return
    if (this.overlayState?.kind === 'sidebar') this.applyOverlayBounds()
    this.updateTrafficLights()
  }

  updateTrafficLights(): void {
    if (process.platform !== 'darwin' || this.win.isDestroyed()) return
    this.stopTrafficLightAnim()
    const sidebarShown = this.overlayState?.kind === 'sidebar' || !!this.overlayState?.withSidebar
    const hidden = sidebarHidden(this.state) && !sidebarShown && !this.win.isFullScreen()
    const show = !hidden || this.kind === 'little'
    this.trafficLightsVisible = show
    const pos = show ? this.visibleTrafficLightPos() : this.hiddenTrafficLightPos()
    this.trafficLightPos = pos
    this.win.setWindowButtonPosition({ x: Math.round(pos.x), y: Math.round(pos.y) })
    this.win.setWindowButtonVisibility(show)
  }

  restorePageView(tabId: string): void {
    if (this.win.isDestroyed() || !this.state) return
    if (this.state.peekTabId === tabId) {
      if (this.peekRect) this.restack()
      if (this.overlayState?.kind === 'peek') this.focusActiveTab()
      return
    }
    if (!this.shownTabIds().includes(tabId)) return
    if (this.focusedTabId() === tabId) this.pendingFocus = tabId
    if (this.slots.some(s => s.tabId === tabId)) this.applySlots(this.slots)
    else if (!this.shell.webContents.isDestroyed()) this.shell.webContents.send('layoutRequested')
  }

  canRecoverPage(tabId: string, sender: WebContents): boolean {
    if (this.win.isDestroyed() || !this.state || !this.canTargetTab(tabId) || this.isSharedPreview(tabId)) return false
    if (this.state.peekTabId) return this.state.peekTabId === tabId && this.overlayAttached && this.overlayState?.kind === 'peek' &&
      !this.overlayState.peekClosing && sender === this.overlay.webContents
    if (this.overlayState && this.overlayState.kind !== 'sidebar') return false
    if (this.htmlFullscreenTab && this.htmlFullscreenTab !== tabId) return false
    return sender === this.shell.webContents && this.shownTabIds().includes(tabId)
  }

  /** A native page must leave the view stack before its recovery controls can receive input. */
  pageUnavailable(tabId: string): void {
    if (this.win.isDestroyed() || !this.state) return
    const peek = this.state.peekTabId === tabId
    const page = this.attached.get(tabId)
    if (!page && !peek && !this.shownTabIds().includes(tabId)) return
    this.selectionRevision++
    this.dismissPageTool(tabId)
    if (page) this.removePage(tabId, page)
    this.slots = this.slots.filter(slot => slot.tabId !== tabId)
    this.refreshCommandBarBackdrop()
    if (this.frozen) this.unfreeze(this.slots)
    this.dismissOrphanedOverlay()
    if (this.focusedTabId() !== tabId || !this.win.isFocused()) return
    const controls = peek ? this.overlay : this.shell
    if ((peek ? this.overlayState?.kind === 'peek' : !this.overlayState) && !controls.webContents.isDestroyed()) controls.webContents.focus()
  }

  private layoutTabs(): string[] {
    if (this.kind === 'main' && !store.state.settings.onboarded) return []
    return this.shownTabIds().filter(id => {
      const tab = tabs.get(id)
      return tab && !tab.crashed && !tab.failure && (this.kind === 'main' ? tab.windowScope === null || !!tab.sharedTabId && this.pageId(tab.sharedTabId) === id : tab.windowScope === this.id)
    })
  }

  private matchesLayout(slots: ContentSlot[], shown = this.layoutTabs()): boolean {
    return slots.length === shown.length && shown.every(id => slots.some(slot => slot.tabId === id))
  }

  private pageSlots(slots: ContentSlot[]): ContentSlot[] {
    if (!this.localPages.size) return slots
    return slots.map(slot => ({ ...slot, tabId: this.pageId(slot.tabId) }))
  }

  applySlots(slots: ContentSlot[]): void {
    slots = this.pageSlots(slots)
    // A delayed measurement (including a blank one) must never undo a newer selection.
    if (!this.matchesLayout(slots)) return
    this.placePages(slots)
  }

  private placePages(slots: ContentSlot[]): void {
    if (slots.length) mark('slots-received')
    const previous = this.slots
    this.slots = slots
    if (this.frozen) return
    const wanted = new Set(slots.map((s) => s.tabId))
    for (const id of this.sharedPreviews.keys()) {
      if (!wanted.has(id) && !(tabs.get(id)?.failure && this.shownTabIds().includes(id))) this.clearPreview(id)
    }
    if (this.state?.peekTabId && !tabs.get(this.state.peekTabId)?.failure) wanted.add(this.state.peekTabId)
    for (const [tabId, view] of this.attached) {
      if (!wanted.has(tabId) || tabs.view(tabId) !== view) {
        this.removePage(tabId, view)
      }
    }
    let addedPage = false
    for (const slot of slots) {
      if (this.sharedPreviews.has(slot.tabId)) {
        this.sendSharedPreview(slot.tabId)
        continue
      }
      const tab = tabs.get(slot.tabId)
      if (!tab || pip.inCallPanel(slot.tabId)) continue
      if (tab.crashed || tab.failure) {
        const view = this.attached.get(slot.tabId)
        if (view) this.removePage(slot.tabId, view)
        continue
      }
      const view = tabs.ensureView(slot.tabId)
      windows.claimView(this, slot.tabId, view)
      if (!this.attached.has(slot.tabId)) {
        if (this.kind === 'main') tabs.refreshThemeSpace(slot.tabId, this.state.activeSpaceId)
        this.attachPage(view)
        this.attached.set(slot.tabId, view)
        addedPage = true
      }
      this.layoutPage(slot.tabId, view, slot.rect, slot.radius)
      mark('first-slots')
    }
    if (this.findTab) this.positionFind()
    this.positionToast()
    if (addedPage) this.restack()
    if (this.overlayState?.kind === 'commandBar' && !this.overlayState.peekBehind &&
        (addedPage || previous.length !== slots.length || slots.some((s, i) => s.tabId !== previous[i].tabId || !sameRect(previous[i].rect, s.rect)))) {
      this.refreshCommandBarBackdrop(addedPage)
    }
    this.applyPendingFocus()
    if (this.privateUi) privateVisibilityChanged(this.id)
    if (!slots.length) this.focusIdleShell()
  }

  private setViewRadius(view: WebContentsView, radius: number): void {
    if (this.viewRadius.get(view) === radius) return
    this.viewRadius.set(view, radius)
    setViewRadius(view, radius)
  }

  private attachPage(view: WebContentsView): void {
    if (!this.win.contentView.children.includes(view)) this.viewRadius.delete(view)
    this.win.contentView.addChildView(view)
  }

  private layoutPage(tabId: string, view: WebContentsView, rect: Rect, radius: number): void {
    if (this.htmlFullscreenTab && this.htmlFullscreenTab !== tabId) {
      dismissFieldSuggestions(this, tabId)
      this.clearStatus(tabId)
      view.setVisible(false)
      return
    }
    if (this.htmlFullscreenTab) {
      const { width, height } = this.win.getContentBounds()
      view.setBounds({ x: 0, y: 0, width, height })
      this.setViewRadius(view, 0)
    } else {
      // In Electron 44 a resize during native exit can still report the old
      // HTML fullscreen flag. Blink then stalls on the next requestFullscreen.
      if (this.browserFullscreenPages?.has(view) && !this.win.isFullScreen()) return
      view.setBounds(round(rect))
      this.setViewRadius(view, radius)
    }
    view.setVisible(true)
    if (this.statusOwner?.tabId === tabId) this.positionStatus(view)
  }

  private layoutFullscreenPages(): void {
    for (const { tabId, rect, radius } of this.slots) {
      const view = this.attached.get(tabId)
      if (view) this.layoutPage(tabId, view, rect, radius)
    }
    const peek = this.state?.peekTabId
    const view = peek && this.attached.get(peek)
    if (peek && view && this.peekRect) this.layoutPage(peek, view, this.peekRect, PEEK_RADIUS)
    if (this.privateUi) privateVisibilityChanged(this.id)
    if (this.findTab) this.positionFind()
    this.positionToast()
    this.applyPendingFocus()
  }

  /** Keeps overlay, peek and HUD views above the page views. */
  private restack(): void {
    const barAbovePeek = !!this.overlayState?.peekBehind
    if (this.overlayAttached && !barAbovePeek) this.win.contentView.addChildView(this.overlay)
    const peekId = this.state?.peekTabId
    if (peekId && this.peekRect && !tabs.get(peekId)?.failure && !tabs.get(peekId)?.crashed) {
      const view = tabs.ensureView(peekId)
      this.attachPage(view)
      this.layoutPage(peekId, view, this.peekRect, PEEK_RADIUS)
      if (this.findTab === peekId) this.positionFind()
      this.attached.set(peekId, view)
    }
    if (this.overlayAttached && barAbovePeek) this.win.contentView.addChildView(this.overlay)
    for (const hud of this.huds.values()) if (hud.attached) this.win.contentView.addChildView(hud.view)
  }

  private removePage(tabId: string, view: WebContentsView): void {
    dismissFieldSuggestions(this, tabId)
    if (this.htmlFullscreenTab === tabId) this.exitHtmlFullscreen(tabId)
    if (this.findTab === tabId) this.dismissFind()
    this.clearStatus(tabId)
    if (this.swipeOwner === tabId) this.swipeNavigate(tabId, 0, true)
    tabs.finishFirstPaint(view.webContents)
    this.win.contentView.removeChildView(view)
    this.attached.delete(tabId)
    if (this.privateUi) privateVisibilityChanged(this.id)
  }

  /** A shared tab has one live WebContentsView. Keep a still in the inactive window. */
  yieldPage(tabId: string, view: WebContentsView): void {
    if (this.attached.get(tabId) !== view) return
    this.dismissPageTool(tabId)
    if (this.kind === 'main' && this.shownTabIds().includes(tabId) && !view.webContents.isDestroyed()) {
      this.sharedPreviews.set(tabId, { pendingPage: view.webContents.id, width: view.getBounds().width })
      void BrowserWindowController.captureSharedPage(tabId, view.webContents).catch(() => undefined)
    }
    this.removePage(tabId, view)
    this.dismissOrphanedOverlay()
  }

  // Only one capture per live page. Focus changes replace the request in each inactive window.
  // Hold only the preview objects while awaiting a frame so closed windows can be collected.
  private static async captureSharedPage(tabId: string, wc: WebContents): Promise<void> {
    if (sharedCaptures.has(wc)) return
    sharedCaptures.add(wc)
    try {
      while (!wc.isDestroyed()) {
        const batch = new Set<SharedPreview>()
        for (const win of windows.all()) {
          const preview = win.sharedPreviews.get(tabId)
          if (!preview || preview.pendingPage !== wc.id) continue
          delete preview.pendingPage
          batch.add(preview)
        }
        if (!batch.size) return
        const raw = await wc.capturePage().catch(() => null)
        if (!raw || wc.isDestroyed() || raw.isEmpty()) continue
        for (const win of windows.all()) {
          const preview = win.sharedPreviews.get(tabId)
          if (!preview || !batch.has(preview) || win.shell.webContents.isDestroyed()) continue
          const width = preview.width
          const image = width && raw.getSize().width > width ? raw.resize({ width }) : raw
          preview.jpeg = image.toJPEG(82)
          win.sendSharedPreview(tabId)
        }
      }
    } finally {
      sharedCaptures.delete(wc)
    }
  }

  private sendSharedPreview(tabId: string): void {
    const preview = this.sharedPreviews.get(tabId)
    const wc = this.shell.webContents
    if (!preview?.jpeg || preview.sent || wc.isDestroyed() || wc.isCrashed() || wc.isLoadingMainFrame()) return
    wc.send('sharedPreview', { tabId, dataUrl: 'data:image/jpeg;base64,' + preview.jpeg.toString('base64') })
    preview.sent = true
  }

  private clearPreview(tabId: string): void {
    this.sharedPreviews.delete(tabId)
    if (!this.shell.webContents.isDestroyed()) this.shell.webContents.send('sharedPreview', { tabId, dataUrl: null })
  }

  resumeSharedPages(): void {
    if (!this.sharedPreviews.size || this.win.isDestroyed() || !this.state) return
    for (const id of this.sharedPreviews.keys()) this.clearPreview(id)
    this.pendingFocus = this.focusedTabId()
    this.applySlots(this.slots)
  }

  detachView(view: WebContentsView): void {
    for (const [tabId, v] of this.attached) {
      if (v === view) {
        this.removePage(tabId, v)
      }
    }
  }

  isShowing(tabId: string): boolean {
    return this.attached.has(tabId)
  }

  isSharedPreview(tabId: string): boolean {
    return this.sharedPreviews.has(tabId)
  }

  async freeze(hold = false): Promise<{ tabId: string; dataUrl: string }[] | null> {
    if (this.htmlFullscreenTab) return null
    const revision = this.selectionRevision
    const pages = [...this.attached.entries()].filter(([tabId]) => tabId !== this.state.peekTabId)
    const capture = (view: WebContentsView): Promise<Electron.NativeImage | null> => {
      if (view.webContents.isDestroyed()) return Promise.resolve(null)
      return Promise.race([
        animationSnapshot(view.webContents),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), hold ? 400 : SIDEBAR_DOCK_MS))
      ])
    }
    const shots = await Promise.all(
      pages.map(async ([tabId, view]) => {
        // A loading page's renderer can stall capturePage(); skip the snapshot for quick animations like ⌘S.
        if (!hold && tabs.get(tabId)?.loading) return { tabId, dataUrl: '' }
        try {
          const raw = await capture(view)
          if (!raw || raw.isEmpty()) return { tabId, dataUrl: '' }
          const { width } = view.getBounds()
          const img = !hold && raw.getSize().width > width * 1.5 ? raw.resize({ width, quality: 'good' }) : raw
          return { tabId, dataUrl: `data:image/jpeg;base64,${img.toJPEG(hold ? 85 : 78).toString('base64')}` }
        } catch {
          return { tabId, dataUrl: '' }
        }
      })
    )
    if (this.win.isDestroyed() || !this.state || this.htmlFullscreenTab || revision !== this.selectionRevision) return null
    const count = this.attached.size - (this.state.peekTabId && this.attached.has(this.state.peekTabId) ? 1 : 0)
    if (count !== pages.length || pages.some(([id, view]) => this.attached.get(id) !== view) || !this.matchesLayout(this.slots)) return null
    if (!hold && shots.some((s) => !s.dataUrl)) return null
    this.frozen = true
    if (this.freezeTimer) clearTimeout(this.freezeTimer)
    this.freezeTimer = setTimeout(() => this.unfreeze(this.slots), hold ? 120_000 : 1500)
    return shots.map(shot => ({ ...shot, tabId: tabs.rowId(shot.tabId) }))
  }

  hideViews(): void {
    if (!this.frozen) return
    for (const [tabId, view] of this.attached) {
      if (tabId === this.state.peekTabId) continue
      dismissFieldSuggestions(this, tabId)
      view.setVisible(false)
    }
  }

  private finishFreeze(): void {
    if (this.freezeTimer) clearTimeout(this.freezeTimer)
    this.freezeTimer = null
    this.frozen = false
  }

  unfreeze(slots: ContentSlot[]): void {
    slots = this.pageSlots(slots)
    this.finishFreeze()
    // If the outgoing renderer sent the last restore, reveal the current layout instead.
    const shown = this.layoutTabs()
    this.placePages(this.matchesLayout(slots, shown) ? slots : this.slots.filter(slot => shown.includes(slot.tabId)))
  }

  // macOS finishes transitions asynchronously. Only undo a transition requested by HTML.
  private syncHtmlWindow(): void {
    if (this.win.isDestroyed() || this.cancelHtmlEscapeWait) return
    if (this.htmlFullscreenTab && !this.htmlNativeTransition && !this.win.isFullScreen()) {
      this.htmlNativeTransition = 'entering'
      this.win.setFullScreen(true)
    } else if (!this.htmlFullscreenTab && this.htmlNativeTransition === 'active') {
      this.htmlNativeTransition = 'leaving'
      this.win.setFullScreen(false)
    }
  }

  // Starting a macOS Space transition on Escape-down swallows the keyup. Chromium then treats
  // the tap as a 1.5 s hold and can eject a newly fullscreen page. Only defer the native resize.
  private waitForHtmlEscapeRelease(tabId: string): void {
    if (this.htmlNativeTransition !== 'active' && this.htmlNativeTransition !== 'entering') return
    const wc = this.attached.get(tabId)?.webContents
    if (!wc || wc.isDestroyed() || !wc.isFocused() || !nativeWindows()?.handlingEscape?.(nativeWindowId(this.win))) return
    const cancel = (): void => {
      clearTimeout(timer)
      wc.off('before-input-event', released)
      wc.off('blur', finish)
      wc.off('destroyed', finish)
      this.cancelHtmlEscapeWait = null
    }
    const finish = (): void => {
      if (this.cancelHtmlEscapeWait !== cancel) return
      cancel()
      this.syncHtmlWindow()
    }
    const released = (_event: Electron.Event, input: Electron.Input): void => {
      if (input.type === 'keyUp' && input.key === 'Escape') finish()
    }
    const timer = setTimeout(finish, 1500)
    this.cancelHtmlEscapeWait = cancel
    wc.on('before-input-event', released)
    wc.once('blur', finish)
    wc.once('destroyed', finish)
  }

  private exitFullscreenDocument(tabId: string): void {
    const wc = (this.attached.get(tabId) ?? tabs.view(tabId))?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) return
    wc.send('openarc-exit-fullscreen')
  }

  exitHtmlFullscreen(tabId = this.htmlFullscreenTab): boolean {
    if (!tabId || tabId !== this.htmlFullscreenTab) return false
    this.exitFullscreenDocument(tabId)
    this.setHtmlFullscreen(tabId, false)
    return true
  }

  setHtmlFullscreen(tabId: string, on: boolean): void {
    if (on) {
      if (tabId === this.htmlFullscreenTab) return
      const overlay = this.overlayState
      const page = this.attached.get(tabId)
      const blocked = overlay && overlay.kind !== 'sidebar' && (overlay.kind !== 'peek' || !this.peekRect || overlay.peekClosing)
      if (blocked || this.frozen || this.win.isDestroyed() || !this.win.isFocused() || this.focusedTabId() !== tabId || !page?.getVisible()) {
        return this.exitFullscreenDocument(tabId)
      }
      if (!this.htmlNativeTransition && this.win.isFullScreen()) {
        this.browserFullscreenPages ??= new WeakSet()
        this.browserFullscreenPages.add(page)
      }
    } else if (this.htmlFullscreenTab !== tabId) return
    this.cancelHtmlEscapeWait?.()
    this.htmlFullscreenTab = on ? tabId : null
    if (this.win.isDestroyed()) return
    this.layoutFullscreenPages()
    if (!on) this.waitForHtmlEscapeRelease(tabId)
    this.syncHtmlWindow()
    this.noteFullscreen(on ? tabs.view(tabId)?.webContents.getURL() ?? '' : null)
  }

  /** Chrome's notice: a page that covers the address must not pass for another site or for the Mac itself. */
  private noteFullscreen(url: string | null): void {
    const hud = this.huds.get('toast')
    if (url === null) {
      if (hud?.timer && hud.timer === this.fullscreenNotice) this.endToast(hud)
    } else if (!/^(?:openarc|chrome|chrome-extension|devtools):/.test(url)) {
      this.toast(`${/^(?:https?|blob):/.test(url) && siteName(url, 40) || 'This page'} is now full screen. Press Esc to exit.`)
      this.fullscreenNotice = this.huds.get('toast')?.timer
    }
  }

  // -------------------------------------------------------------------------
  // Overlay and HUD views
  // -------------------------------------------------------------------------

  private requests: OverlayState[] = []
  private resumeHoverAfterPrompt = false

  /** Detach first. A failed prompt must neither grant permission nor open the next queued prompt. */
  private suspendOverlay(): void {
    if (this.overlayUnavailable) return
    this.overlayUnavailable = true
    this.sidebarEdits.delete(this.overlay.webContents)
    this.sidebarResizing = false
    this.sidebarHeldUntil = 0
    this.stopHoverWatch()
    if (this.overlayAttached) {
      this.overlayAttached = false
      this.win.contentView.removeChildView(this.overlay)
    }
    const previous = this.overlayState
    this.overlayGeneration++
    this.overlayState = null
    for (const queued of this.requests.splice(0)) this.cancelOverlayPending(queued)
    this.cancelOverlayPending(previous)
    // Peek has its own live document. Restore its controls without discarding that document.
    if (previous?.peekClosing) this.closePeek()
    else if (this.state.peekTabId) this.overlayState = { kind: 'peek', tabId: this.state.peekTabId }
    this.syncNewTabRow()
    this.updateTrafficLights()
    if (previous) this.focusActiveTab()
  }

  private requestId(state: OverlayState | null): string | undefined {
    return state?.permission?.requestId ?? state?.chooser?.requestId
  }

  showingRequest(kind: 'permission' | 'screenShare' | 'deviceChooser' | 'moveTab' | 'passkey' | 'autofillSave', id: string, sender?: WebContents): boolean {
    if (!id || this.win.isDestroyed() || !this.overlayAttached || (sender && this.overlay.webContents !== sender)) return false
    return this.overlayState?.kind === kind && overlayRequestId(this.overlayState) === id && this.hasOverlayTarget(this.overlayState)
  }

  showingPageTool(kind: 'siteControls' | 'translate' | 'captureArea', tabId: string, overlayId: number | undefined, sender: WebContents): boolean {
    const state = this.overlayState
    return overlayId !== undefined && !this.win.isDestroyed() && this.overlayAttached && sender === this.overlay.webContents && state?.kind === kind &&
      state.tabId === tabId && state.overlayId === overlayId && this.focusedTabId() === tabId && this.isShowing(tabId)
  }

  dismissRequest(id: string, sender?: WebContents): void {
    if (!id || this.win.isDestroyed() || (sender && sender !== this.overlay.webContents)) return
    if (overlayRequestId(this.overlayState) === id) return this.closeOverlay()
    // A delayed Escape from the renderer must never cancel a request still waiting to be shown.
    if (sender) return
    const index = this.requests.findIndex((s) => this.requestId(s) === id)
    if (index >= 0) this.cancelOverlayPending(this.requests.splice(index, 1)[0])
  }

  private cancelOverlayPending(prev: OverlayState | null, next?: OverlayState): void {
    if (!prev || (prev.kind === next?.kind && overlayRequestId(prev) === overlayRequestId(next))) return
    if (prev.kind === 'deviceChooser' && prev.chooser) respondToDeviceChooser(prev.chooser.requestId, null)
    else if (prev.kind === 'passkey' && prev.passkey) passkeyDismissed(this, prev.passkey.requestId)
    else if (prev.kind === 'autofillSave' && prev.autofillSave) autofillSaveDismissed(this, prev.autofillSave.requestId)
    else if (prev.kind === 'moveTab' && prev.moveRequestId) cancelProfileMove(this, prev.moveRequestId)
    else if (prev.kind === 'permission' && prev.permission?.requestId) respondToPermission(prev.permission.requestId, false, false)
    else if (prev.kind === 'screenShare' && prev.permission?.requestId) respondToScreenShare(prev.permission.requestId, null)
  }

  canPromptFor(tabId: string): boolean {
    const tab = tabs.get(tabId)
    if (this.win.isDestroyed() || !this.state || !tab || tab.crashed || tab.failure) return false
    if (this.state.peekTabId) return this.state.peekTabId === tabId && !this.overlayState?.peekClosing
    if (this.htmlFullscreenTab && this.htmlFullscreenTab !== tabId && this.isShowing(tabId)) return false
    return (this.isShowing(tabId) && this.shownTabIds().includes(tabId)) || pip.inCallPanel(tabId)
  }

  private hasOverlayTarget(state: OverlayState): boolean {
    switch (state.kind) {
      case 'permission':
      case 'deviceChooser':
      case 'passkey':
      case 'autofillSave':
      case 'screenShare':
        // Typed links and extension pickers have no originating browser tab.
        if (!state.tabId) return true
        if (!state.permission?.fromDocumentPip) return this.canPromptFor(state.tabId)
        // A manual PiP can outlive a Favorite moving to another window. Only its current owner can answer.
        return pip.isActive(state.tabId) && (windows.pageOwner(state.tabId) ?? windows.forTab(state.tabId)) === this
      case 'commandBar': {
        if (state.mode === 'current' && state.tabId && this.focusedTabId() !== state.tabId) return false
        if (!state.developerAddress) return true
        const tab = state.tabId && tabs.get(state.tabId)
        return !!tab && this.focusedTabId() === tab.id && isDevModeSite(tab.url, store.state.settings, this.state.privateDevMode)
      }
      case 'littleSpaces':
        return this.kind === 'little' && !!state.tabId && state.tabId === this.activeTabId()
      case 'toolbarExtensions':
        return this.kind !== 'incognito' && !!state.tabId && !!tabs.get(state.tabId) && state.tabId === this.focusedTabId()
      case 'captureArea':
        return !!state.tabId && state.tabId === this.focusedTabId() && !!tabs.view(state.tabId)
      case 'siteControls':
      case 'translate':
        return !!state.tabId && state.tabId === this.focusedTabId() && !!tabs.get(state.tabId)
      case 'peek':
        return !!state.tabId && !!store.state.tabs[state.tabId]
      case 'tabIcon':
      case 'rename':
        if (state.kind === 'rename' && state.spaceId) return store.state.spaces.some(space => space.id === state.spaceId)
        return state.tabId ? !!store.state.tabs[state.tabId] : !!state.folderId && !!store.state.folders[state.folderId]
      case 'spaceEditor':
        return store.state.spaces.some((space) => space.id === state.spaceId)
      default:
        return true
    }
  }

  // A popover returning null doesn't detach the native view that intercepts page input.
  dismissOrphanedOverlay(): void {
    for (let i = this.requests.length - 1; i >= 0; i--) {
      if (!this.hasOverlayTarget(this.requests[i])) this.cancelOverlayPending(this.requests.splice(i, 1)[0])
    }
    const bar = this.overlayState
    if (bar?.kind === 'commandBar' && bar.mode === 'new' && bar.peekBehind && bar.peekBehind !== this.state?.peekTabId && !this.win.isDestroyed()) {
      // A profile switch or closing the preview can leave the same New Tab input open.
      this.overlayGeneration++
      this.overlayState = { ...bar, peekBehind: undefined, backdrop: undefined }
      this.sendOverlayState()
    }
    if (this.overlayState && !this.win.isDestroyed() && !this.hasOverlayTarget(this.overlayState)) this.closeOverlay()
  }

  windowAnchor(anchor: Rect, sender?: WebContents): Rect {
    if (this.overlayState?.kind !== 'sidebar' || sender !== this.overlay.webContents) return anchor
    const { x, y } = this.overlay.getBounds()
    return { ...anchor, x: anchor.x + x, y: anchor.y + y }
  }

  openOverlay(state: OverlayState, sender?: WebContents): void {
    if (this.overlayUnavailable && overlayRequestId(state)) return this.cancelOverlayPending(state)
    if (!this.hasOverlayTarget(state)) return this.cancelOverlayPending(state)
    // Closing the Command Bar can restore the same fullscreen Peek.
    if ((state.kind === 'peek' && state.tabId !== this.htmlFullscreenTab) || overlayRequestId(state)) this.exitHtmlFullscreen()
    const prev = this.overlayState
    if (state.anchor) state = { ...state, anchor: this.windowAnchor(state.anchor, sender) }
    const id = this.requestId(state)
    if (id && this.requestId(prev) && id !== this.requestId(prev)) {
      const index = this.requests.findIndex((s) => this.requestId(s) === id)
      if (index >= 0) this.requests[index] = state
      else this.requests.push(state)
      return
    }
    if (!id) for (const queued of this.requests.splice(0)) this.cancelOverlayPending(queued)
    const peek = this.state?.peekTabId
    const peekBehind = peek && state.kind === 'commandBar' && !state.anchor && !prev?.peekClosing &&
      (prev?.kind === 'peek' || prev?.peekBehind === peek) && (state.mode === 'new' || state.tabId === peek) ? peek : undefined
    if (peek && state.kind !== 'peek' && !peekBehind) {
      // A page requesting permission must stay alive while the prompt owns the overlay.
      if (state.tabId === peek && (id || state.passkey || state.autofillSave) && !prev?.peekClosing) {
        const view = this.attached.get(peek)
        if (view) this.removePage(peek, view)
        this.peekRect = null
      } else this.closePeek()
    }
    this.cancelOverlayPending(prev, state)
    if (prev || !id) this.resumeHoverAfterPrompt = !!id && (this.hoverSidebarShown() || (!!this.requestId(prev) && this.resumeHoverAfterPrompt))
    if (this.kind !== 'little' && sidebarHidden(this.state) && store.state.settings.showUrlInSidebar && anchorsToSiteControls(state)) {
      state = { ...state, withSidebar: true }
    }
    if (!state.developerAddress && state.kind !== 'sidebar' && SIDEBAR_POPOVERS.has(state.kind) && (prev?.kind === 'sidebar' || prev?.withSidebar)) state = { ...state, withSidebar: true }
    this.overlayGeneration++
    this.overlayState = { ...state, peekBehind, overlayId: this.overlayGeneration }
    if (this.findTab && (!this.allowsFind() || this.findTab !== this.focusedTabId())) this.dismissFind()
    if (this.overlayUnavailable) return
    dismissFieldSuggestions(this)
    if (this.statusOwner && (state.kind === 'sidebar' || state.withSidebar || state.kind === 'peek' || peekBehind)) this.clearStatus(this.statusOwner.tabId)
    if (!this.overlayAttached) {
      this.overlayAttached = true
      this.win.contentView.addChildView(this.overlay)
    }
    // A card shrinking away over the hover sidebar still reaches past the sidebar's narrow view.
    if (state.kind === 'sidebar' && prev?.withSidebar && hasPointer(prev)) {
      const gen = this.overlayGeneration
      setTimeout(() => {
        if (gen === this.overlayGeneration && !this.win.isDestroyed()) this.applyOverlayBounds()
      }, popoverExitMs())
    } else this.applyOverlayBounds()
    this.restack()
    this.sendOverlayState()
    if (state.kind === 'commandBar') this.refreshCommandBarBackdrop(true)
    if (state.kind === 'peek' && this.peekRect) this.focusActiveTab()
    else if (state.kind !== 'sidebar') this.overlay.webContents.focus()
    if (this.hoverSidebarShown()) this.startHoverWatch()
    else this.stopHoverWatch()
    const wasSidebar = prev?.kind === 'sidebar' || !!prev?.withSidebar
    const nowSidebar = state.kind === 'sidebar' || !!state.withSidebar
    if (nowSidebar && !wasSidebar && !state.sidebarHandoff && sidebarHidden(this.state)) {
      this.slideTrafficLights(true)
    } else if (!nowSidebar && wasSidebar && sidebarHidden(this.state)) {
      this.slideTrafficLights(false)
    }
  }

  /** Capture once after a wheel or resize burst. Keep the existing field and overlay identity. */
  private refreshCommandBarBackdrop(immediate = false): void {
    if (this.overlayState?.kind !== 'commandBar' || this.overlayState.developerAddress) return
    clearTimeout(this.backdropTimer)
    const gen = this.overlayGeneration
    if (immediate) return this.captureCommandBarBackdrop(gen)
    this.backdropTimer = setTimeout(() => {
      if (gen === this.overlayGeneration && !this.win.isDestroyed()) this.captureCommandBarBackdrop(gen)
    }, 110)
  }

  /** Captures downscaled snapshots of visible page views so the Command Bar can render real frosted-glass blur. */
  private captureCommandBarBackdrop(gen: number): void {
    const revision = ++this.backdropRevision
    const preview = this.overlayState?.peekBehind
    const slots = preview
      ? this.peekRect && this.attached.has(preview) ? [{ tabId: preview, rect: this.peekRect }] : []
      : this.slots.filter((s) => this.attached.get(s.tabId)?.getVisible())
    void Promise.all(
      slots.map(async (slot) => {
        const view = this.attached.get(slot.tabId)
        if (!view || view.webContents.isDestroyed()) return null
        try {
          const raw = await animationSnapshot(view.webContents)
          if (!raw || this.attached.get(slot.tabId) !== view || gen !== this.overlayGeneration || revision !== this.backdropRevision || this.win.isDestroyed() || raw.isEmpty()) return null
          const rect = this.htmlFullscreenTab === slot.tabId ? view.getBounds() : slot.rect
          const w = Math.max(64, Math.min(360, Math.round(rect.width / 3)))
          const img = raw.resize({ width: w, quality: 'good' })
          return { rect, dataUrl: `data:image/jpeg;base64,${img.toJPEG(72).toString('base64')}` }
        } catch {
          return null
        }
      })
    ).then((captured) => {
      if (this.win.isDestroyed() || gen !== this.overlayGeneration || revision !== this.backdropRevision || this.overlayState?.kind !== 'commandBar') return
      const backdrop = captured.filter((x): x is { rect: Rect; dataUrl: string } => !!x)
      const old = this.overlayState.backdrop ?? []
      if (old.length === backdrop.length && backdrop.every((b, i) => sameRect(old[i].rect, b.rect) && old[i].dataUrl === b.dataUrl)) return
      this.overlayState = { ...this.overlayState, backdrop }
      this.sendOverlayState()
    })
  }

  /** The hover sidebar on its own, or beside the centred Command Bar. Under a popover anchored to it, it stays until the popover closes. */
  private hoverSidebarShown(): boolean {
    const o = this.overlayState
    return o?.kind === 'sidebar' || (o?.kind === 'commandBar' && !!o.withSidebar && !o.anchor)
  }

  /** Slides the hover sidebar in or out beside the centred Command Bar, which stays open. */
  private setCommandBarSidebar(on: boolean, handoff = false): void {
    const o = this.overlayState
    if (o?.kind !== 'commandBar' || o.anchor || !!o.withSidebar === on) return
    if (on && this.statusOwner) this.clearStatus(this.statusOwner.tabId)
    this.overlayState = { ...o, withSidebar: on, sidebarHandoff: handoff }
    this.sendOverlayState()
    if (on) this.startHoverWatch()
    else this.stopHoverWatch()
    if (handoff || !sidebarHidden(this.state)) return
    if (on) this.slideTrafficLights(true)
    else this.slideTrafficLights(false)
  }

  private hoverTimer: NodeJS.Timeout | null = null
  private sidebarHeldUntil = 0
  private sidebarEdits = new Map<WebContents, ActionPayload<'sidebar.editing'>>()

  setSidebarEditing(sender: WebContents, edit: ActionPayload<'sidebar.editing'>): void {
    const floating = sender === this.overlay.webContents
    if ((!floating && sender !== this.shell.webContents) || !Number.isSafeInteger(edit.editId)) return
    if (!edit.active) {
      if (this.sidebarEdits.get(sender)?.editId === edit.editId) this.sidebarEdits.delete(sender)
      return
    }
    if (floating && this.overlayState?.kind !== 'sidebar' && !this.overlayState?.withSidebar) return
    this.sidebarEdits.set(sender, edit)
    if (floating && this.overlayState?.kind === 'sidebar') sender.focus()
  }

  isRenamingTab(tabId: string): boolean {
    if (this.overlayState?.kind === 'rename' && this.overlayState.tabId === tabId) return true
    for (const edit of this.sidebarEdits.values()) {
      if (edit.tabId === tabId || (edit.splitId && tabs.get(tabId)?.splitId === edit.splitId)) return true
    }
    return false
  }

  private sidebarResizing = false
  private menusOpen = 0

  /** Native menus over this window; the hover sidebar stays open while one is showing. */
  popupMenu(menu: Menu, opts: Omit<PopupOptions, 'window' | 'callback'> = {}): void {
    this.menusOpen++
    menu.popup({ ...opts, window: this.win as never, callback: () => void (this.menusOpen = Math.max(0, this.menusOpen - 1)) })
  }

  setSidebarResizing(active: boolean): void {
    this.sidebarResizing = active && this.overlayState?.kind === 'sidebar'
    this.applyOverlayBounds()
  }

  private cursorInSidebar(inset: number, innerEdge: number): boolean {
    const p = screen.getCursorScreenPoint()
    const b = this.win.getContentBounds()
    const x = store.state.settings.sidebarPosition === 'right' ? b.x + b.width - p.x : p.x - b.x
    const y = p.y - b.y
    return y >= inset && y <= b.height - inset && x >= inset && x <= innerEdge
  }

  /**
   * Closes the hover sidebar once the real cursor has left its strip for a moment. DOM mouseleave is
   * unreliable here: native traffic lights and drag regions steal pointer events.
   */
  private startHoverWatch(): void {
    this.stopHoverWatch()
    let outsideSince = 0
    this.hoverTimer = setInterval(() => {
      if (!this.hoverSidebarShown() || this.win.isDestroyed()) return this.stopHoverWatch()
      if (this.sidebarEdits.has(this.overlay.webContents) || this.sidebarResizing || this.menusOpen || Date.now() < this.sidebarHeldUntil) return void (outsideSince = 0)
      if (this.cursorInSidebar(-2, SIDEBAR_FLOAT + this.floatingWidth() + 24)) outsideSince = 0
      else if (!outsideSince) outsideSince = Date.now()
      else if (Date.now() - outsideSince > 90) {
        if (this.overlayState?.kind === 'sidebar') this.closeOverlay()
        else this.setCommandBarSidebar(false)
      }
    }, 30)
  }

  private stopHoverWatch(): void {
    if (this.hoverTimer) clearInterval(this.hoverTimer)
    this.hoverTimer = null
  }

  sidebarPointerDown(sender: WebContents, overlayId: number): void {
    const shown = this.overlayState
    // A Space dot acts on pointerdown. Entering an empty Space can already have moved the sidebar into the shell.
    if (sender !== this.overlay.webContents || !shown || shown.overlayId !== overlayId) return
    this.closeOverlay(false, 'sidebar')
  }

  /** Popovers opened over the hover sidebar return to it. `force` closes everything. */
  closeOverlay(force = false, source?: 'sidebar' | 'reducedPeek'): void {
    const prev = this.overlayState
    if (!prev) return
    if (!force && prev.kind === 'peek' && prev.tabId && this.peekRect) {
      if (prev.peekClosing) return
      const exiting = { ...prev, peekClosing: true }
      this.overlayState = exiting
      this.sendOverlayState()
      setTimeout(() => {
        if (this.overlayState === exiting && !this.win.isDestroyed()) this.closeOverlay(true)
      }, 100)
      return
    }
    this.sidebarEdits.delete(this.overlay.webContents)
    this.sidebarResizing = false
    // Hovering the sidebar must not retire a live Peek when Escape dismisses the picker.
    if (!force && prev.withSidebar && (!prev.peekBehind || source === 'sidebar') && prev.kind !== 'sidebar' &&
        (prev.kind !== 'permission' || ((source === 'sidebar' || this.resumeHoverAfterPrompt) && !this.requests.length)) && sidebarHidden(this.state)) {
      this.openOverlay({ kind: 'sidebar' })
      this.focusActiveTab()
      return
    }
    this.stopHoverWatch()
    if (!force && prev.peekBehind && prev.peekBehind === this.state.peekTabId && tabs.get(prev.peekBehind) && !this.requests.length) {
      return this.openOverlay({ kind: 'peek', tabId: prev.peekBehind })
    }
    this.overlayState = null
    this.sendOverlayState()
    this.cancelOverlayPending(prev)
    while (this.requests.length) {
      const next = this.requests.shift()!
      if (this.hasOverlayTarget(next)) {
        this.openOverlay(next)
        if (prev.withSidebar && sidebarHidden(this.state) && !anchorsToSiteControls(next)) this.updateTrafficLights()
        return
      }
      this.cancelOverlayPending(next)
    }
    this.resumeHoverAfterPrompt = false
    const peek = this.state?.peekTabId
    if (peek && prev.kind !== 'peek') {
      if (!force && tabs.get(peek)) return this.openOverlay({ kind: 'peek', tabId: peek })
      this.closePeek()
    }
    const gen = ++this.overlayGeneration
    const closingPeek = prev.kind === 'peek'
    if (closingPeek) this.closePeek(false)
    const closingSidebar = prev.kind === 'sidebar' || !!prev.withSidebar
    if (closingSidebar && sidebarHidden(this.state)) {
      this.slideTrafficLights(false)
    }
    const detach = (): void => {
      if (this.win.isDestroyed() || gen !== this.overlayGeneration || this.overlayState) return
      this.overlayAttached = false
      this.win.contentView.removeChildView(this.overlay)
      this.focusIdleShell()
      if (!closingSidebar) this.updateTrafficLights()
    }
    // A transparent native overlay still intercepts clicks. Skip the delay
    // when the sidebar moves into the shell or Peek has no exit animation.
    // With Reduce Motion the sidebar vanishes on the second frame. Let it paint, or the next overlay starts on the old one.
    const sidebarExit = systemPreferences.getAnimationSettings().prefersReducedMotion ? 50 : SIDEBAR_REVEAL_OUT_MS + 35
    if ((prev.kind === 'sidebar' && !this.activeTabId()) || (closingPeek && source === 'reducedPeek')) detach()
    else setTimeout(detach, hasPointer(prev) ? popoverExitMs() : closingSidebar ? sidebarExit : closingPeek ? PEEK_EXIT_MS + 16 : prev.kind === 'commandBar' ? COMMAND_BAR_DETACH_MS : 160)
    if (prev.kind !== 'sidebar' || !this.findTab) this.focusActiveTab()
  }

  overlayKind(): OverlayState['kind'] | null {
    return this.overlayState?.kind ?? null
  }

  dismissIdleCommandBar(pageId?: string): void {
    const bar = this.overlayState
    if (bar?.kind !== 'commandBar' || this.hasPendingInput || this.state.peekTabId) return
    // Navigation only supersedes the address of this window's copy of the page.
    if (pageId !== undefined && (bar.mode !== 'current' || bar.tabId !== pageId)) return
    this.closeOverlay(true)
  }

  // The two sidebar views belong to this window alone, even when tabs are shared.
  syncSidebarScroll(sender: WebContents, position: ActionPayload<'sidebar.scrollPosition'>): void {
    const shell = this.shell.webContents
    const overlay = this.overlay.webContents
    const peer = sender === shell ? overlay : sender === overlay ? shell : undefined
    if (!peer || peer.isDestroyed() || typeof position?.spaceId !== 'string' || !Number.isFinite(position.top) || position.top < 0) return
    peer.send('sidebarScroll', { spaceId: position.spaceId, top: position.top })
  }

  private pendingSidebarPaint?: { revision: number; position: number }

  setPendingSidebarPaint(sender: WebContents, sample: ActionPayload<'sidebar.pendingPaint'>): void {
    if (sender !== this.overlay.webContents || !this.state || !sample || sample.revision !== this.state.spaceRevision) return
    const { revision, position } = sample
    if (position === null) this.pendingSidebarPaint = undefined
    else if (sidebarHidden(this.state) && Number.isFinite(position) && position >= 0 && position < store.state.spaces.length) {
      this.pendingSidebarPaint = { revision, position }
    }
  }

  syncSidebarSlide(sender: WebContents, sample: ActionPayload<'sidebar.slidePosition'>): void {
    if (!this.state?.sidebarCollapsed || !sample || sample.revision !== this.state.spaceRevision ||
        !Number.isFinite(sample.position) || sample.position < 0 || sample.position >= store.state.spaces.length) return
    const [outgoing, incoming] = sidebarHidden(this.state) ? [this.shell, this.overlay] : [this.overlay, this.shell]
    if (sender === outgoing.webContents && !incoming.webContents.isDestroyed()) incoming.webContents.send('sidebarSlide', sample)
  }

  showingCommandBar(sender: WebContents, overlayId: number): boolean {
    const bar = this.overlayState
    return !this.win.isDestroyed() && this.overlayAttached && sender === this.overlay.webContents && bar?.kind === 'commandBar' && bar.overlayId === overlayId
  }

  setCommandDraft(sender: WebContents, { overlayId, pending }: ActionPayload<'overlay.commandDraft'>): void {
    if (typeof pending === 'boolean' && this.showingCommandBar(sender, overlayId)) this.commandDraftId = pending ? overlayId : undefined
  }

  get hasPendingInput(): boolean {
    if (this.sidebarEdits.size) return true
    // Space creation keeps its unsaved name in the sidebar, outside the overlay.
    if (this.kind === 'main' && store.state.spaces.some(sp => sp.id === this.state.activeSpaceId && sp.draft)) return true
    const overlay = this.overlayState
    if (!overlay) return false
    if (overlay.kind === 'commandBar') return this.commandDraftId !== undefined && this.commandDraftId === overlay.overlayId
    return !!overlayRequestId(overlay) || ['rename', 'newProfile', 'spaceEditor', 'littleSpaces', 'captureArea'].includes(overlay.kind)
  }

  canReceiveLink(background: boolean): boolean {
    if (!store.state.spaces.some(sp => sp.id === this.state.activeSpaceId && !sp.draft)) return false
    return background || (!this.state.peekTabId && !this.hasPendingInput)
  }

  currentCommandBar(sender: WebContents, { overlayId, profileId, spaceId, spaceRevision, peekId }: CommandBarContext): OverlayState | undefined {
    const bar = this.overlayState
    if (!this.showingCommandBar(sender, overlayId) || bar?.kind !== 'commandBar' || !this.state ||
        this.state.activeSpaceId !== spaceId || this.state.profileId !== profileId || (this.state.spaceRevision ?? 0) !== spaceRevision || bar.peekBehind !== peekId) return
    // New Tab follows the live selection even before its state patch arrives. Address edits belong to one document.
    const focused = this.focusedTabId()
    if (bar.mode === 'current' && (!bar.tabId || bar.tabId !== focused)) return
    if (peekId && (this.state.peekTabId !== peekId || focused !== peekId)) return
    return bar
  }

  reloadAddress(sender: WebContents, overlayId: number): void {
    const bar = this.overlayState
    if (!this.showingCommandBar(sender, overlayId) || bar?.mode !== 'current' || !bar.tabId || bar.tabId !== this.focusedTabId()) return
    const tab = tabs.get(bar.tabId)
    if (!tab || !bar.query || bar.query !== addressText(tab.url, bar.developerAddress === 'click' ? 'dev' : 'full')) return
    // Dismissing only the picker keeps a live Peek and its parent in place.
    this.closeOverlay()
    tabs.reload(tab.id)
  }

  pickSidebar(sender: WebContents, point: ActionPayload<'overlay.pickSidebar'>): void {
    if (!this.showingCommandBar(sender, point.overlayId)) return
    this.closeOverlay()
    if (!this.overlayState && !sidebarHidden(this.state) && !this.frozen) this.shell.webContents.send('sidebarPick', point)
  }

  /** The transparent backdrop and the page underneath are separate native views. */
  scrollBehindOverlay(sender: WebContents, wheel: ActionPayload<'overlay.scrollBehind'>): void {
    const overlay = this.overlayState
    if (sender !== this.overlay.webContents || !overlay || overlay.overlayId !== wheel?.overlayId || this.frozen || this.menusOpen || !allowsBackdropScroll(overlay)) return
    const { x, y, dx, dy } = wheel
    if (![x, y, dx, dy].every(Number.isFinite)) return
    const send = (view: WebContentsView): boolean => {
      if (!view.getVisible() || view.webContents.isDestroyed()) return false
      const bounds = view.getBounds()
      const left = Math.floor(x - bounds.x)
      const top = Math.floor(y - bounds.y)
      if (left < 0 || left >= bounds.width || top < 0 || top >= bounds.height) return false
      view.webContents.sendInputEvent({ type: 'mouseWheel', x: left, y: top, deltaX: -dx, deltaY: -dy, modifiers: wheel.shift ? ['shift'] : [], canScroll: true, hasPreciseScrollingDeltas: true })
      if (view !== this.shell) this.refreshCommandBarBackdrop()
      return true
    }
    const preview = this.state.peekTabId
    if (preview) {
      const view = this.attached.get(preview)
      if (view) send(view)
      return
    }
    for (const view of this.attached.values()) if (send(view)) return
    if (!sidebarHidden(this.state)) send(this.shell)
  }

  private applyOverlayBounds(): void {
    const { width, height } = this.win.getContentBounds()
    const kind = this.overlayState?.kind
    if (kind === 'sidebar') {
      const w = this.sidebarResizing ? width : store.state.settings.sidebarWidth + 28
      const right = store.state.settings.sidebarPosition === 'right'
      this.overlay.setBounds({ x: right ? width - w : 0, y: 0, width: w, height })
    } else {
      this.overlay.setBounds({ x: 0, y: 0, width, height })
    }
  }

  private hud(name: HudName): Hud {
    const existing = this.huds.get(name)
    if (existing) return existing
    const extra = { hud: name, windowId: String(this.id) }
    const spare = this.spareHud
    this.spareHud = undefined
    const hud: Hud = { view: spare ?? uiView('hud', extra, this.privateUi), attached: false, ready: false, queue: [] }
    hud.view.webContents.once('render-process-gone', () => this.loseHud(name, hud))
    if (spare) {
      void spare.webContents.loadURL(uiUrl('hud', extra)).catch(() => undefined)
      void this.openSpareHud()
    }
    // HUDs follow the window and Space theme without copying the tab list or archive.
    store.addTarget(hud.view.webContents, { hudWindow: this.id })
    this.huds.set(name, hud)
    return hud
  }

  /**
   * A child of the overlay shares its process. On its own each HUD takes about 20 MB, and most windows end up with two or three.
   * HUDs are needed at once and a child opens asynchronously, so one is kept ready. Private windows keep separate processes.
   */
  private async openSpareHud(): Promise<void> {
    const opener = this.overlay.webContents
    if (this.privateUi || this.spareHud || this.openingHud || !this.state || opener.isDestroyed()) return
    this.openingHud = true
    opener.setWindowOpenHandler(({ url }) => url !== 'about:blank' ? { action: 'deny' } : {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: { webPreferences: uiPreferences() },
      createWindow: options => {
        const { webContents: child } = options as Electron.BrowserWindowConstructorOptions & { webContents: WebContents }
        const view = uiView('hud', {}, undefined, false, child)
        this.spareHud = view
        child.once('render-process-gone', () => {
          if (this.spareHud !== view) return
          this.spareHud = undefined
          closeUi(child)
        })
        return child
      }
    })
    try {
      await opener.executeJavaScript(`void window.open('about:blank')`)
    } catch {
      // A HUD made without a spare gets its own process.
    } finally {
      this.openingHud = false
      if (!opener.isDestroyed()) opener.setWindowOpenHandler(() => ({ action: 'deny' }))
      if (!this.state) this.closeSpareHud()
    }
  }

  private closeSpareHud(): void {
    const wc = this.spareHud?.webContents
    this.spareHud = undefined
    if (wc) closeUi(wc)
  }

  /** The next use makes a new one. */
  private loseHud(name: HudName, hud: Hud): void {
    if (this.huds.get(name) !== hud || !this.state || this.win.isDestroyed()) return
    clearTimeout(hud.timer)
    if (name === 'find') this.dismissFind()
    else if (name === 'swipe') {
      this.swipeOwner = null
      this.swipeBounds = ''
    }
    this.hideHud(hud, true)
    this.huds.delete(name)
    closeUi(hud.view.webContents)
  }

  hudReady(name: string, sender: WebContents): void {
    const key = name as HudName
    const hud = this.huds.get(key)
    if (!hud || hud.ready || this.win.isDestroyed() || sender.isDestroyed() || hud.view.webContents !== sender) return
    hud.ready = true
    if (hud.pending) this.presentHud(key, hud)
    for (const [event, payload] of hud.queue) hud.view.webContents.send(event, payload)
    hud.queue = []
  }

  private hudSend<K extends EventName>(name: HudName, event: K, payload: EventMap[K]): void {
    const hud = this.hud(name)
    if (hud.ready) hud.view.webContents.send(event, payload)
    else {
      // Passive views only display the latest state, even during a long first load.
      if (name !== 'find') hud.queue.length = 0
      hud.queue.push([event, payload])
    }
  }

  private presentHud(name: HudName, hud: Hud): void {
    // On macOS, attaching a view during its first navigation can take keyboard
    // focus from the page, even when the view is invisible. Only Find needs it.
    if (!hud.ready && name !== 'find') {
      hud.pending = true
      return
    }
    hud.pending = false
    if (!hud.attached || (name !== 'status' && name !== 'find' && this.win.contentView.children.at(-1) !== hud.view)) {
      this.win.contentView.addChildView(hud.view)
      hud.attached = true
    }
    if (!hud.view.getVisible()) hud.view.setVisible(true)
  }

  private hideHud(hud: Hud, detach = false): void {
    hud.pending = false
    hud.queue.length = 0
    if (!hud.attached) return
    if (detach) {
      this.win.contentView.removeChildView(hud.view)
      hud.attached = false
    } else hud.view.setVisible(false)
  }

  private showHud(name: 'find' | 'autofill', rect: Rect | null): void {
    if (this.win.isDestroyed()) return
    const hud = rect ? this.hud(name) : this.huds.get(name)
    if (!hud) return
    if (!rect) return this.hideHud(hud, true)
    hud.view.setBounds(round(rect))
    this.presentHud(name, hud)
  }

  /**
   * The autofill list under a form field: a view above the page that never takes the keyboard from it.
   * `null` takes it away; without a rect only what it lists changes.
   */
  showAutofill(rect: Rect | null | undefined, popup?: AutofillPopup): void {
    if (this.win.isDestroyed()) return
    if (rect === null) return this.showHud('autofill', null)
    if (rect) this.showHud('autofill', rect)
    if (popup) this.hudSend('autofill', 'autofill', popup)
  }

  hudView(name: HudName): WebContentsView | undefined {
    return this.huds.get(name)?.view
  }

  /** Content rect of the focused pane, used to position HUDs. */
  focusedPaneRect(tabId = this.state.focusedTabId): Rect {
    if (this.htmlFullscreenTab) {
      const { width, height } = this.win.getContentBounds()
      return { x: 0, y: 0, width, height }
    }
    const slot = this.slots.find((s) => s.tabId === tabId) ?? this.slots[0]
    if (slot) return slot.rect
    const b = this.win.getContentBounds()
    return { x: 0, y: 0, width: b.width, height: b.height }
  }

  private setHudBounds(hud: Hud, target: Rect): void {
    const rect = round(target)
    const bounds = hud.view.getBounds()
    if (bounds.x !== rect.x || bounds.y !== rect.y || bounds.width !== rect.width || bounds.height !== rect.height) hud.view.setBounds(rect)
  }

  /** Reflow the same card without replaying the animation or extending its lifetime. */
  private positionToast(): void {
    const hud = this.huds.get('toast')
    if (!hud?.toastWidth) return
    const row = this.state.focusedTabId
    const pane = this.focusedPaneRect(row && this.pageId(row))
    const width = Math.min(hud.toastWidth, pane.width)
    this.setHudBounds(hud, { x: pane.x + pane.width - width, y: pane.y, width, height: 76 })
  }

  /**
   * Arc's toast: a rounded card in the Space's colours, 8 px inside the top right of the focused pane, up for 5 s.
   * Private windows create the view on first use. Other windows prewarm it for the first animation.
   * The view is wider than the card, which overshoots its size as it pops in.
   * Only the copied URL toast has a Share button. The source can be a background tab and can navigate.
   */
  toast(message: string, copiedUrl?: string, options?: { onlyIfIdle?: boolean; screenSettings?: boolean }): void {
    if (this.win.isDestroyed()) return
    if (options?.onlyIfIdle && this.huds.get('toast')?.timer) return
    const hud = this.hud('toast')
    if (hud.timer) clearTimeout(hud.timer)
    hud.toastWidth = Math.ceil(message.length * 8.2) + 60 + (copiedUrl ? 40 : options?.screenSettings ? 130 : 0)
    this.positionToast()
    this.presentHud('toast', hud)
    hud.share = copiedUrl ? { id: uid(), url: copiedUrl, profileId: this.state.profileId } : undefined
    this.hudSend('toast', 'toast', { message, shareId: hud.share?.id, screenSettings: options?.screenSettings })
    hud.timer = setTimeout(() => this.endToast(hud), 5400)
  }

  private endToast(hud: Hud): void {
    clearTimeout(hud.timer)
    hud.timer = undefined
    hud.toastWidth = undefined
    hud.share = undefined
    if (!this.win.isDestroyed()) this.hideHud(hud)
  }

  copiedLink(shareId: string, sender: WebContents): string | undefined {
    const hud = this.huds.get('toast')
    if (!hud?.timer || hud.view.webContents !== sender || !hud.view.getVisible()) return
    const share = hud.share
    if (share && share.id === shareId && share.profileId === this.state.profileId) return share.url
  }

  /** Arc only announces what the sidebar would have shown ("New Tab Created", pinning) while the sidebar is hidden. */
  toastIfSidebarHidden(message: string): void {
    if (sidebarHidden(this.state)) this.toast(message)
  }

  private prewarmHud(name: 'toast' | 'swipe'): void {
    if (this.win.isDestroyed() || this.huds.has(name)) return
    const hud = this.hud(name)
    hud.view.setVisible(false)
    hud.view.setBounds({ x: 0, y: 0, width: 1, height: 1 })
  }

  /**
   * Chrome/Arc's history swipe: an arrow at the pane's edge follows the two-finger pull (progress > 0 is back,
   * < 0 forward); releasing at |progress| >= 1 navigates. Nothing shows without history in that direction.
   */
  swipeNavigate(tabId: string, progress: number, done: boolean): void {
    const wc = tabs.view(tabId)?.webContents
    const hide = (): void => {
      const hud = this.huds.get('swipe')
      if (this.swipeOwner !== tabId || !hud) return
      this.swipeOwner = null
      this.swipeBounds = ''
      this.hudSend('swipe', 'swipe', null)
      this.hideHud(hud)
    }
    const attached = this.attached.get(tabId)
    const overlay = this.overlayState
    if (this.menusOpen || (overlay && overlay.kind !== 'peek' && overlay.kind !== 'sidebar' && !allowsBackdropScroll(overlay))) return hide()
    const visible = this.state.peekTabId
      ? !overlay?.peekClosing && this.state.peekTabId === tabId
      : this.shownTabIds().includes(tabId)
    if (!visible || !wc || wc.isDestroyed() || !attached?.getVisible() || attached.webContents !== wc) return hide()
    if (!Number.isFinite(progress) || progress === 0) return hide()
    const back = progress > 0
    if (!(back ? tabs.canGoBack(tabId) : wc.navigationHistory.canGoForward())) return hide()
    if (done) {
      hide()
      if (Math.abs(progress) >= 1) back ? tabs.back(tabId) : tabs.forward(tabId)
      return
    }
    const view = this.hud('swipe')
    const pane = attached.getBounds()
    const width = 110
    const height = 190
    const bounds = round({ x: back ? pane.x : pane.x + pane.width - width, y: pane.y + pane.height / 2 - height / 2, width, height })
    const key = JSON.stringify(bounds)
    // Moving or re-showing the view on every wheel tick makes it flicker; only touch it when something changes.
    if (key !== this.swipeBounds) {
      this.swipeBounds = key
      view.view.setBounds(bounds)
    }
    this.hudSend('swipe', 'swipe', { side: back ? 'left' : 'right', progress: Math.abs(progress) })
    if (this.swipeOwner !== tabId) {
      this.swipeOwner = tabId
      this.presentHud('swipe', view)
    }
  }

  notifySwipePhase(phase: ScrollPhase): void {
    // A wheel relayed through the Command Bar loses its original NSEvent phases.
    for (const view of [this.shell, this.overlay]) {
      if (!view.webContents.isDestroyed()) view.webContents.send('sidebarPhase', phase)
    }
    for (const view of this.attached.values()) {
      if (!view.webContents.isDestroyed()) view.webContents.send('swipe-phase', phase)
    }
  }

  private swipeOwner: string | null = null
  private swipeBounds = ''

  private clearStatus(tabId: string): void {
    if (this.statusOwner?.tabId !== tabId) return
    this.statusOwner = null
    if (this.statusTimer) clearTimeout(this.statusTimer)
    this.statusTimer = null
    const hud = this.huds.get('status')
    if (hud && !this.win.isDestroyed()) this.hideHud(hud)
  }

  /**
   * Link-hover bubble in the bottom-left of the hovered pane. It stays attached once created and is only
   * shown/hidden, so sweeping over links while scrolling never reorders native views.
   */
  showStatus(url: string, tabId: string): void {
    if (this.win.isDestroyed() || this.overlayState?.kind === 'sidebar' || this.overlayState?.withSidebar) return
    if (this.state?.peekTabId && (this.state.peekTabId !== tabId || this.overlayState?.kind !== 'peek' || this.overlayState.peekClosing)) return
    if (!url) {
      if (this.statusOwner?.tabId !== tabId || this.statusTimer) return
      if (this.huds.get('status')?.pending) return this.clearStatus(tabId)
      this.statusTimer = setTimeout(() => this.clearStatus(tabId), 80)
      return
    }
    const page = this.attached.get(tabId)
    if (!page?.getVisible()) return
    if (this.statusTimer) {
      clearTimeout(this.statusTimer)
      this.statusTimer = null
    }
    this.statusOwner = { tabId, url }
    this.positionStatus(page)
  }

  private positionStatus(page: WebContentsView): void {
    const owner = this.statusOwner
    if (!owner) return
    const { url } = owner
    const pane = page.getBounds()
    const little = this.kind === 'little'
    const width = Math.min(520, pane.width * 0.6, url.length * (little ? 9 : 6.6) + 26)
    const cursor = screen.getCursorScreenPoint()
    const content = this.win.getContentBounds()
    const cx = cursor.x - content.x
    const cy = cursor.y - content.y
    const underCursor = cx >= pane.x && cx < pane.x + Math.min(pane.width, width + 20) && cy >= pane.y && cy > pane.y + pane.height - 60 && cy < pane.y + pane.height
    const hud = this.hud('status')
    const inset = little ? 10 : 0
    const height = little ? 24 : 26
    this.setHudBounds(hud, { x: underCursor ? pane.x + pane.width - width - inset : pane.x + inset, y: pane.y + pane.height - height - inset, width, height })
    if (owner.right === underCursor) return
    if (owner.right === undefined) this.presentHud('status', hud)
    owner.right = underCursor
    this.hudSend('status', 'linkHover', { url: little ? url.replace(/^https?:\/\/(www\.)?/i, '') : url, right: underCursor })
  }

  private findTab: string | null = null
  private findRequest: number | null = null
  private findMatch: Rect | null = null

  private allowsFind(): boolean {
    const overlay = this.overlayState
    return !overlay || overlay.kind === 'sidebar' || (overlay.kind === 'peek' && !overlay.peekClosing)
  }

  handlePageEscape(tabId: string, repeat: boolean): boolean {
    if (this.findTab === tabId) {
      if (!repeat) this.dismissFind(true)
    } else if (this.htmlFullscreenTab === tabId) {
      if (!repeat) this.exitHtmlFullscreen(tabId)
    } else if (this.overlayState?.kind === 'peek' && this.state?.peekTabId === tabId) {
      if (!repeat) this.closeOverlay()
    } else return false
    return true
  }

  private dismissFind(keepMatch = false): void {
    if (!this.findTab) return
    const wc = this.attached.get(this.findTab)?.webContents
    const preserve = keepMatch && this.findRequest !== null
    this.findTab = null
    this.findRequest = null
    this.findMatch = null
    this.showHud('find', null)
    if (wc && !wc.isDestroyed()) wc.stopFindInPage(preserve ? 'keepSelection' : 'clearSelection')
  }

  private positionFind(): void {
    const view = this.findTab && this.attached.get(this.findTab)
    if (!view || !view.getVisible() || this.findTab !== this.focusedTabId()) return this.dismissFind()
    const pane = view.getBounds()
    // A narrow split can be smaller than the controls. Use the adjacent pane before clipping the field.
    const panes = this.findTab === this.state.peekTabId ? [pane] : this.slots.map(s => s.rect)
    const left = Math.min(pane.x, ...panes.map(p => p.x)) + 12
    const right = Math.max(pane.x + pane.width, ...panes.map(p => p.x + p.width)) - 12
    const width = Math.min(360, Math.max(1, right - left))
    const height = 52
    let x = Math.max(left, pane.x + pane.width - width - 12)
    let y = pane.y + 10
    const match = this.findMatch
    if (match && pane.y + match.y < y + height && pane.y + match.y + match.height > y && pane.x + match.x < x + width && pane.x + match.x + match.width > x) {
      const beside = pane.x + match.x - width - 12
      if (beside >= left) x = beside
      else y = Math.max(y, Math.min(pane.y + pane.height - height, pane.y + match.y + match.height + 10))
    }
    this.showHud('find', { x, y, width, height })
  }

  setFindOpen(open: boolean): void {
    if (!open) {
      if (!this.findTab) return
      this.dismissFind(true)
      this.focusActiveTab()
      return
    }
    const tabId = this.focusedTabId()
    if (!this.allowsFind() || !tabId || !this.attached.get(tabId)?.getVisible()) return
    if (this.findTab && this.findTab !== tabId) this.dismissFind()
    const firstOpen = !this.huds.has('find')
    const reset = !this.findTab
    this.pendingFocus = null
    this.findTab = tabId
    this.positionFind()
    // The new input mounts empty and autofocuses. A queued reset would erase early typing.
    if (!firstOpen) this.hudSend('find', 'findOpen', { reset })
    this.hud('find').view.webContents.focus()
  }

  find(text: string, forward = true, repeat = false): void {
    if (!this.findTab || this.findTab !== this.focusedTabId()) return
    const wc = this.attached.get(this.findTab)?.webContents
    if (!wc || wc.isDestroyed()) return
    if (!text) {
      this.findRequest = null
      this.findMatch = null
      this.positionFind()
      wc.stopFindInPage('clearSelection')
      return
    }
    // Electron calls its new-session flag findNext.
    this.findRequest = wc.findInPage(text, { forward, findNext: !repeat || this.findRequest === null })
  }

  findResult(tabId: string, result: Electron.Result): void {
    if (this.findTab !== tabId || result.requestId !== this.findRequest) return
    this.findMatch = result.matches && result.selectionArea.width ? result.selectionArea : null
    if (!this.frozen) this.positionFind()
    this.hudSend('find', 'findResult', { activeMatchOrdinal: result.activeMatchOrdinal, matches: result.matches })
  }

  // -------------------------------------------------------------------------
  // Tabs and spaces
  // -------------------------------------------------------------------------

  /** The sidebar, saved session and MRU use row IDs. Only page operations use document IDs. */
  pageId(rowId: string): string {
    const id = this.localPages.get(rowId)
    if (!id) return rowId
    const page = tabs.get(id)
    return page && page.profileId === tabs.get(rowId)?.profileId ? id : rowId
  }

  private selectDocument(row: Tab): string {
    if (this.kind !== 'main' || row.windowScope !== null || this.localPages.has(row.id)) return this.pageId(row.id)
    // A new window stays blank until an explicit selection. Only replay a known GET,
    // never a form submission, an opener's pending navigation or a live call.
    if (row.location !== 'today' || row.splitId || !/^https?:/i.test(row.url) || windows.all().length < 2) return row.id
    const wc = tabs.view(row.id)?.webContents
    if (!wc || wc.isDestroyed() || !windows.ownedElsewhere(this, wc, row.id) || !canSaveDocument(wc, row.url)) return row.id
    const url = URL.parse(row.url)
    if (!url || url.username || url.password || wc.isLoadingMainFrame() || row.audible || row.media?.playing) return row.id
    const busy = tabs.activityBlocker(row.id)
    if (busy && busy !== 'unsaved form') return row.id
    const page = newTab({
      sharedTabId: row.id, windowScope: this.id, profileId: row.profileId,
      url: row.url, title: row.title, favicon: row.favicon, muted: row.muted, zoom: row.zoom
    })
    this.localPages.set(row.id, page.id)
    store.update(s => { s.tabs[page.id] = page }, { persist: false })
    return page.id
  }

  releaseDocument(rowId: string): void {
    const id = this.localPages.get(rowId)
    if (!id) return
    this.localPages.delete(rowId)
    tabs.resetSession(id)
    store.update(s => { delete s.tabs[id] }, { persist: false })
  }

  refreshDocument(id: string): void {
    if (this.shownTabIds().includes(id) && !this.win.isDestroyed()) this.applySlots(this.slots)
  }

  pruneDocuments(): void {
    for (const [id, pageId] of this.localPages) {
      const row = tabs.get(id)
      if (!row || row.profileId !== tabs.get(pageId)?.profileId) this.releaseDocument(id)
    }
  }

  activeTabId(): string | null {
    return this.state?.activeTabBySpace[this.state.activeSpaceId] ?? null
  }

  focusedTabId(): string | null {
    const s = this.state
    if (!s) return null
    if (s.peekTabId && (this.overlayState?.kind === 'peek' || this.overlayState?.peekBehind === s.peekTabId)) return s.peekTabId
    const active = this.activeTabId()
    if (!active) return null
    const tab = tabs.get(active)
    if (tab?.splitId && s.focusedTabId && store.state.splits[tab.splitId]?.tabIds.includes(s.focusedTabId)) return this.pageId(s.focusedTabId)
    return this.pageId(active)
  }

  /** As in Arc, macOS (Mission Control, the Dock and Window menus) names the window after the page it shows. */
  syncTitle(): void {
    if (this.win.isDestroyed() || !this.state) return
    const tab = tabs.get(this.focusedTabId() ?? '')
    const title = tab ? tabs.get(tab.sharedTabId ?? tab.id)?.customTitle || tab.title || hostOf(shownUrl(tab)) || 'New Tab' : (this.kind === 'main' && store.state.spaces.find((s) => s.id === this.state.activeSpaceId)?.name) || 'OpenArc'
    if (title !== this.win.getTitle()) this.win.setTitle(title)
    if (!this.trafficLightTimer && !this.trafficLightDelay && this.kind !== 'little') {
      if (!this.activeTabId()) {
        this.setCommandBarSidebar(false)
        if (this.overlayState?.kind === 'sidebar') this.closeOverlay(true)
      }
      const visible = !sidebarHidden(this.state) || this.overlayState?.kind === 'sidebar' || !!this.overlayState?.withSidebar || this.win.isFullScreen()
      if (visible !== this.trafficLightsVisible || (visible && this.trafficLightPos.y !== this.visibleTrafficLightPos().y)) this.updateTrafficLights()
    }
  }

  private focusIdleShell(): void {
    // A focused BaseWindow can still route Tab to a hidden HUD instead of the setup dialog or blank sidebar.
    if (!this.state || this.overlayState || this.overlayAttached || this.findTab) return
    const setup = this.kind === 'main' && !store.state.settings.onboarded
    if (!setup && this.focusedTabId()) return
    const wc = this.shell.webContents
    if (!wc.isDestroyed() && this.win.isFocused() && !wc.isFocused()) wc.focus()
  }

  private applyPendingFocus(): void {
    if (!this.pendingFocus) return
    if (this.findTab || this.pendingFocus !== this.focusedTabId()) this.pendingFocus = null
    else if (!this.overlayState && !this.frozen) this.focusActiveTab()
  }

  focusActiveTab(): void {
    const id = this.focusedTabId()
    this.pendingFocus = null
    if (!id) return
    const view = tabs.view(id)
    if (view && this.attached.get(id) === view && view.getVisible()) view.webContents.focus()
    else this.pendingFocus = id
  }

  /** A route transfers only the URL. The destination owns the view, cookies and back stack. */
  routeLink(url: string, options: { background?: boolean; fromPeek?: boolean; archive?: Pick<ArchiveEntry, 'profileId' | 'spaceId'> } = {}): { tabId: string; deferred?: BrowserWindowController } | undefined {
    const { background = false, fromPeek, archive } = options
    const profileId = archive?.profileId ?? this.state.profileId
    const sourceSpace = archive ? archive.spaceId : this.state.activeSpaceId
    const { settings, spaces } = store.state
    if (this.kind === 'incognito' || !settings.linkRouting?.routes.length) return
    const destination = linkDestination(url, settings, spaces)
    if (!destination) return
    if (destination === 'little') {
      const tabId = windows.createLittle({ url, profileId, inactive: background }).activeTabId()
      return tabId ? { tabId } : undefined
    }
    const main = this.kind === 'main' ? this : windows.anyMain()
    const spaceId = destination === 'recent' ? savedLinkSpace(spaces, main?.state.activeSpaceId ?? store.state.lastSession.activeSpaceId)?.id : destination.slice(6)
    if (!spaceId) return
    // A Space can change accounts after a tab was archived. Only restore
    // the old tab in place if the rule still points at the same profile.
    if (this.kind === 'main' && sourceSpace === spaceId && (!archive || spaces.some(s => s.id === spaceId && s.profileId === profileId))) return
    const target = this.kind === 'main' ? this : windows.linkWindow(spaceId, background)
    if (!target) {
      const tabId = windows.createMain({ blank: true, url, spaceId, inactive: background }).activeTabId()
      return tabId ? { tabId } : undefined
    }
    const tabId = target.newTab({ url, spaceId, background: background || fromPeek, notify: background })
    if (!tabId) return
    if (fromPeek && !background) return { tabId, deferred: target }
    if (!background && target !== this) target.reveal('tab')
    return { tabId }
  }

  newTab(opts: { url?: string; linkSource?: string; child?: WebContents; background?: boolean; afterTabId?: string; spaceId?: string; location?: Tab['location']; folderId?: string | null; notify?: boolean }): string {
    const s = this.state
    const transient = this.kind !== 'main'
    // A draft can be cancelled or discarded at startup. Never store a new tab in it.
    const spaces = store.state.spaces
    const space = transient ? undefined : opts.spaceId === undefined
      ? savedLinkSpace(spaces, s.activeSpaceId)
      : spaces.find(sp => sp.id === opts.spaceId && !sp.draft)
    if (!transient && !space) return ''
    const spaceId = space?.id ?? null
    const location = transient ? 'today' : opts.location ?? 'today'
    if (location === 'pinned' && opts.folderId && store.state.folders[opts.folderId]?.spaceId !== spaceId) return ''
    const after = opts.afterTabId ? tabs.get(tabs.rowId(opts.afterTabId)) : undefined
    const order = location === 'today'
      ? after?.location === 'today' && after.spaceId === spaceId ? after.order : this.minTodayOrder(spaceId) - 1
      : Math.max(0, ...tabsIn(spaceId, location, opts.folderId ?? null, s.profileId).map((t) => t.order)) + 1

    const url = internalUrlFor(opts.url ?? 'about:blank')
    const tab = newTab({
      profileId: space ? space.profileId : s.profileId,
      spaceId: location === 'favorite' ? null : spaceId,
      location,
      folderId: location === 'pinned' ? opts.folderId ?? null : null,
      order,
      url,
      title: url === 'about:blank' ? 'New Tab' : '',
      savedUrl: location === 'today' ? null : url,
      windowScope: transient ? this.id : null
    })
    tabs.insert(tab, after)
    if (opts.linkSource && opts.linkSource !== s.peekTabId) tabs.linkFrom(tab.id, tabs.rowId(opts.linkSource))
    if (opts.child) tabs.ensureView(tab.id, opts.child, this.win)
    if (!opts.background) {
      this.activateTab(tab.id)
      // Browser commands can also open a foreground tab from a Peek context menu.
      const source = opts.linkSource ?? opts.afterTabId
      if (!opts.child && source && source === s.peekTabId) setImmediate(() => {
        if (!this.win.isDestroyed() && this.state?.peekTabId === source && this.overlayState?.kind === 'peek' && this.activeTabId() === tab.id) this.closeOverlay(true)
      })
    } else {
      tabs.ensureView(tab.id, undefined, this.win)
      if (opts.notify) this.toastIfSidebarHidden('New Tab Created')
    }
    return tab.id
  }

  private todayTabs(spaceId: string | null): Tab[] {
    if (this.kind !== 'main') return Object.values(store.state.tabs).filter((t) => t.windowScope === this.id && t.id !== this.state.peekTabId).sort((a, b) => a.order - b.order)
    return tabsIn(spaceId, 'today')
  }

  private minTodayOrder(spaceId: string | null): number {
    const list = this.todayTabs(spaceId)
    return list.length ? list[0].order : Date.now()
  }

  private rememberTab(w: WindowState, id: string): void {
    if (w.mru[0] === id) return
    w.mru = w.kind === 'main' ? regularRecentIds(store.state.tabs, [id, ...w.mru]) : [id, ...w.mru.filter((other) => other !== id)].slice(0, MAX_RECENT_TABS)
  }

  canTargetTab(tabId: string): boolean {
    const tab = tabs.get(tabId)
    return !!tab && (tab.windowScope === null ? this.kind !== 'incognito' : tab.windowScope === this.id)
  }

  activateTab(tabId: string, replacingClosedTab = false, fromSidebar = false): void {
    if (!this.canTargetTab(tabId)) return
    tabId = tabs.rowId(tabId)
    const tab = tabs.get(tabId)
    if (!tab) return
    const s = this.state
    // Little OpenArc can find normal tabs, but only a main window can own their page views.
    if (this.kind === 'little' && tab.windowScope === null) {
      if (tab.profileId !== s.profileId) return
      const main = windows.forTab(tabId) ?? windows.createMain({ blank: true, spaceId: tab.spaceId ?? undefined })
      if (main.kind !== 'main') return
      main.activateTab(tabId)
      main.reveal('tab')
      return
    }
    if (this.kind === 'main' && tab.windowScope === null) {
      const destination = tab.location === 'favorite' ? favoriteSpaceId(tab, s) : tab.spaceId
      if (!destination) return
      if (destination && destination !== s.activeSpaceId) this.activateSpace(destination)
      if (this.state.activeSpaceId !== destination || this.state.profileId !== tab.profileId) return
    }
    const prev = this.focusedTabId()
    const spaceId = this.state.activeSpaceId
    const prior = this.activeTabId()
    const priorParent = prior && foldedParent(store.state, tabs.get(prior))
    if (!fromSidebar && tab.location === 'pinned' && tab.folderId) {
      const parent = store.state.folders[tab.folderId]?.parentId
      const folded = foldedParent(store.state, tab)
      if (parent && folded && folded !== tab.folderId && !folderPreviews(store.state, this.state, spaceId)[tabId] && store.state.spaces.find(sp => sp.id === spaceId)?.pinnedOpen !== false) {
        store.update(st => {
          for (let id: string | null = parent; id; id = st.folders[id].parentId) st.folders[id].open = true
        })
      }
    }
    const pageId = this.selectDocument(tab)
    if (prev !== pageId) this.markShownActive()
    this.setState((w) => {
      if (prior && prior !== tabId && priorParent) (w.folderPreviews ??= {})[prior] = priorParent
      w.activeTabBySpace[spaceId] = tabId
      w.focusedTabId = tabId
      this.rememberTab(w, tabId)
      if (w.folderPreviews) {
        for (const id of Object.keys(w.folderPreviews)) {
          const t = store.state.tabs[id]
          if (id === tabId || !t?.live || !w.mru.includes(id) || foldedParent(store.state, t) !== w.folderPreviews[id]) delete w.folderPreviews[id]
        }
      }
      if (!fromSidebar) w.sidebarReveal = (w.sidebarReveal ?? 0) + 1
    }, true)
    this.markShownActive()
    const page = tabs.get(pageId)
    if (page && !page.crashed && !page.failure) {
      const view = tabs.ensureView(pageId, undefined, this.win)
      syncExtensionTab(view.webContents, this.win, true)
    }
    if (prev && prev !== pageId && !this.isSharedPreview(prev)) {
      const split = tab.splitId ? store.state.splits[tab.splitId] : null
      if (!split?.tabIds.includes(prev)) pip.left(prev)
    }
    pip.returned(pageId)
    // Reselecting an attached tab may start an inline rename without changing
    // the layout. Don't save a focus request for the next unrelated resize.
    this.pendingFocus = !replacingClosedTab && prev === pageId && this.attached.has(pageId) ? null : pageId
    const kind = this.overlayState?.kind
    if (kind && kind !== 'peek' && kind !== 'commandBar' && kind !== 'sidebar') this.closeOverlay()
    // Selecting another pane can leave every slot unchanged, so the shell sends no layout update.
    this.showSelection(pageId)
  }

  /** Drop the previous page immediately, reusing its bounds only for a single-pane switch. */
  private showSelection(tabId: string | null): void {
    const shown = this.layoutTabs()
    if (this.matchesLayout(this.slots, shown)) {
      if (this.kind === 'main') for (const id of shown) tabs.refreshThemeSpace(id, this.state.activeSpaceId)
      this.applyPendingFocus()
      return
    }
    const prev = this.slots[0]
    if (tabId && shown.length === 1 && shown[0] === tabId && !tabs.get(tabId)?.splitId &&
        this.slots.length === 1 && !tabs.get(prev.tabId)?.splitId) {
      this.placePages([{ ...prev, tabId }])
      return
    }
    this.placePages(this.slots.filter(slot => shown.includes(slot.tabId)))
    if (shown.length && !this.shell.webContents.isDestroyed()) this.shell.webContents.send('layoutRequested')
  }

  /** Picks the next tab to show before a tab disappears. Prefer MRU so closing a tab returns to the one you came from (as in Arc). */
  beforeTabRemoved(tabId: string, removing = new Set([tabId]), returnTo?: string, clearSelection = false): void {
    const s = this.state
    if (!s) return
    if (s.peekTabId === tabId) {
      this.setState((w) => (w.peekTabId = null))
      return
    }
    const spaceId = s.activeSpaceId
    const forget = (w: WindowState) => {
      if (w.folderPreviews) delete w.folderPreviews[tabId]
      for (const key of Object.keys(w.activeTabBySpace)) if (w.activeTabBySpace[key] === tabId) w.activeTabBySpace[key] = null
      w.mru = w.mru.filter((id) => id !== tabId)
    }
    if (s.activeTabBySpace[spaceId] !== tabId) {
      if (s.mru.includes(tabId) || Object.values(s.activeTabBySpace).includes(tabId)) this.setState(forget)
      return
    }
    if (clearSelection) {
      this.setState(w => {
        forget(w)
        w.focusedTabId = null
      })
      this.showSelection(null)
      return
    }
    const tab = tabs.get(tabId)
    const split = tab?.splitId ? store.state.splits[tab.splitId] : null
    const elsewhere = windows.shownElsewhere(this, 'document')
    const inSpace = (id: string): boolean => {
      const t = tabs.get(id)
      if (!t || elsewhere.has(this.pageId(id))) return false
      if (this.kind !== 'main') return t.windowScope === this.id
      return t.windowScope === null && t.profileId === s.profileId && (selectionSpaceId(store.state, t) ?? spaceId) === spaceId
    }
    let next = returnTo && !removing.has(returnTo) && inSpace(returnTo) ? returnTo : null
    if (split && split.tabIds.length > 1) next = split.tabIds.find((id) => !removing.has(id) && inSpace(id)) ?? null
    if (!next) next = s.mru.find((id) => !removing.has(id) && inSpace(id)) ?? null
    if (!next && tab?.location === 'today') {
      const list = this.todayTabs(tab.spaceId).filter((t) => t.id === tabId || (!removing.has(t.id) && inSpace(t.id)))
      const i = list.findIndex((t) => t.id === tabId)
      next = (list[i + 1] ?? list[i - 1])?.id ?? null
    }
    this.setState((w) => {
      forget(w)
      w.activeTabBySpace[spaceId] = next
      w.focusedTabId = next
    }, true)
    if (next) this.activateTab(next, true)
    else if (this.kind !== 'main') setTimeout(() => {
      if (!this.win.isDestroyed()) this.win.close()
    }, 0)
  }

  private dismissPageTool(tabId: string): void {
    const tool = this.overlayState
    if (tool?.tabId === tabId && (tool.kind === 'siteControls' || tool.kind === 'translate' || tool.kind === 'captureArea')) this.closeOverlay()
  }

  onTabNavigated(tabId: string): void {
    this.dismissPageTool(tabId)
    this.setHtmlFullscreen(tabId, false)
    if (this.findTab === tabId) this.dismissFind()
    this.clearStatus(tabId)
    const tab = tabs.get(tabId)
    if (tab?.canGoBack || tab?.canGoForward) this.prepareHistorySwipe()
  }

  prepareHistorySwipe(): void {
    this.prewarmHud('swipe')
  }

  onPaneFocused(tabId: string): void {
    tabId = tabs.rowId(tabId)
    const active = this.activeTabId()
    const tab = active ? tabs.get(active) : null
    if (tab?.splitId && store.state.splits[tab.splitId]?.tabIds.includes(tabId) && this.state.focusedTabId !== tabId) {
      this.setState((w) => {
        w.activeTabBySpace[w.activeSpaceId] = tabId
        w.focusedTabId = tabId
        this.rememberTab(w, tabId)
      }, true)
    }
  }

  activateSpace(spaceId: string, source?: ActionPayload<'space.activate'>['source'] | 'shortcut', slideRemaining?: number): void {
    const space = store.state.spaces.find((s) => s.id === spaceId)
    if (this.kind !== 'main' || !space) return
    // Reselecting this Space must keep a tab that another window shows as a still.
    if (spaceId === this.state.activeSpaceId && space.profileId === this.state.profileId) return
    if (space.profileId !== this.state.profileId && this.state.peekTabId) {
      if (this.overlayState?.kind === 'peek') this.closeOverlay(true)
      else this.closePeek()
    }
    const bar = this.overlayState
    if (bar?.kind === 'commandBar') {
      if (bar.mode === 'new' && !bar.tabId && !bar.anchor) {
        // Invalidate pending page captures without changing the mounted picker's identity.
        this.overlayGeneration++
        if (bar.backdrop) {
          this.overlayState = { ...bar, backdrop: undefined }
          this.sendOverlayState()
        }
      } else if (space.profileId !== this.state.profileId) this.closeOverlay(true)
    }
    const prev = this.focusedTabId()
    const fromSidebar = (source === 'swipe' || source === 'sidebar' || source === 'shortcut') && this.state.sidebarCollapsed && spaceId !== this.state.activeSpaceId
    const wasHidden = sidebarHidden(this.state)
    const saved = this.state.activeTabBySpace[spaceId]
    const tab = saved && tabs.get(saved)
    const available = tab && (this.localPages.has(tab.id) || windows.all().every(w => w === this || !w.shownTabIds().includes(tab.id)))
    const active = available && tab.windowScope === null && tab.profileId === space.profileId && (selectionSpaceId(store.state, tab) ?? spaceId) === spaceId ? tab.id : null
    this.markShownActive()
    this.setState((w) => {
      setWindowSpace(w, space)
      w.activeTabBySpace[spaceId] = active
      w.focusedTabId = active
      if (active) this.rememberTab(w, active)
    }, true)
    // A blank Space uses the shell even when unpinned. Keep the same gesture
    // visible and consumed when the destination switches native sidebar views.
    if (fromSidebar && wasHidden !== sidebarHidden(this.state)) {
      const next = active ? this.overlay : this.shell
      // Transfer the visible position before the queued window patch. Only a
      // swipe consumes momentum in the receiving view.
      if (source === 'shortcut') {
        // Ask before the window patch changes the outgoing strip. Only the
        // animation uses this reply, never the selection or keyboard focus.
        const revision = this.state.spaceRevision
        const previous = active ? this.shell : this.overlay
        // The floating view can still be waiting for its first frame. The
        // previous selection is then a full page ahead of the visible list.
        const pending = this.pendingSidebarPaint
        const fallback = !active && pending && pending.revision + 1 === revision ? pending.position : undefined
        next.webContents.send('sidebarMeasure', { revision, read: false, fallback })
        previous.webContents.send('sidebarMeasure', { revision, read: true })
      } else if (typeof slideRemaining === 'number' && Math.abs(slideRemaining) <= (store.state.spaces.length - 1) * 100) {
        next.webContents.send('sidebarPhase', { spaceId, remaining: slideRemaining, source })
      } else if (source === 'swipe') next.webContents.send('sidebarPhase', 'commit')
      if (active) this.edgeHover(true)
      else {
        this.setCommandBarSidebar(false)
        if (this.overlayState?.kind === 'sidebar') this.closeOverlay(true)
      }
      this.updateTrafficLights()
    }
    if (prev && !this.isSharedPreview(prev)) pip.left(prev)
    const page = active && this.pageId(active)
    if (page) {
      this.markShownActive()
      pip.returned(page)
      this.pendingFocus = page
    }
    this.showSelection(page)
  }

  selectSpace(spaceId: string): void {
    if (this.kind !== 'main') return
    // A stationary pointer never crosses the page edge after a keyboard switch.
    const keepList = this.hoverSidebarShown() || (sidebarInset(this.state) && this.cursorInSidebar(5, store.state.settings.sidebarWidth + 5))
    this.activateSpace(spaceId, keepList ? 'shortcut' : undefined)
  }

  cycleSpace(dir: 1 | -1): void {
    const spaces = store.state.spaces
    const i = spaces.findIndex((s) => s.id === this.state.activeSpaceId)
    const next = spaces[(i + dir + spaces.length) % spaces.length]
    if (next) this.selectSpace(next.id)
  }

  cycleTab(dir: 1 | -1): void {
    const ordered = this.sidebarOrder()
    if (!ordered.length) return
    const i = ordered.indexOf(this.activeTabId() ?? '')
    const next = i < 0 ? ordered[dir === 1 ? 0 : ordered.length - 1] : ordered[(i + dir + ordered.length) % ordered.length]
    if (next) this.activateTab(next)
  }

  /** Use the same folded-folder rows as the visible sidebar for tab cycling. */
  sidebarOrder(): string[] {
    const s = this.state
    if (this.kind !== 'main') return this.todayTabs(null).map((t) => t.id)
    const out: string[] = tabsIn(null, 'favorite', null, s.profileId).map((t) => t.id)
    const previews = folderPreviews(store.state, s, s.activeSpaceId)
    const walk = (parentId: string | null): void => {
      const folders = Object.values(store.state.folders)
        .filter((f) => f.spaceId === s.activeSpaceId && f.parentId === parentId)
        .sort((a, b) => a.order - b.order)
      const items = [
        ...folders.map((f) => ({ order: f.order, folder: f, tab: null as Tab | null })),
        ...tabsIn(s.activeSpaceId, 'pinned', parentId).map((t) => ({ order: t.order, folder: null, tab: t }))
      ].sort((a, b) => a.order - b.order)
      for (const it of items) {
        if (it.tab) out.push(it.tab.id)
        else if (it.folder?.open) walk(it.folder.id)
        else if (it.folder) out.push(...previewTabs(store.state, previews, it.folder.id).map(tab => tab.id))
      }
    }
    if (store.state.spaces.find(sp => sp.id === s.activeSpaceId)?.pinnedOpen === false) {
      const active = this.activeTabId()
      if (active && tabs.get(active)?.location === 'pinned') out.push(active)
    } else walk(null)
    out.push(...tabsIn(s.activeSpaceId, 'today').map((t) => t.id))
    return out
  }

  isTabVisible(tabId: string): boolean {
    return this.attached.has(tabId)
  }

  /** The tabs this window shows: the active one and the others in its Split View. Not `attached`, which is empty while the window is minimised. */
  shownTabIds(): string[] {
    const active = this.activeTabId()
    const tab = active ? tabs.get(active) : null
    if (!active || !tab) return []
    return ((tab.splitId && store.state.splits[tab.splitId]?.tabIds) || [active]).map(id => this.pageId(id))
  }

  toggleSidebar(): void {
    const nextCollapsed = !this.state.sidebarCollapsed
    this.setState((w) => (w.sidebarCollapsed = nextCollapsed), true)
    if (this.overlayState && anchorsToSiteControls(this.overlayState)) {
      this.resumeHoverAfterPrompt = false
      this.overlayState = { ...this.overlayState, withSidebar: nextCollapsed && store.state.settings.showUrlInSidebar && this.kind !== 'little' }
      this.sendOverlayState()
      return this.updateTrafficLights()
    }
    if (this.overlayState?.kind === 'commandBar') this.setCommandBarSidebar(false)
    else if (this.overlayState?.kind === 'sidebar' || this.overlayState?.withSidebar) this.closeOverlay(true)
    if (!this.activeTabId()) return this.updateTrafficLights()
    if (nextCollapsed && !this.overlayAttached) {
      const { width, height } = this.win.getContentBounds()
      const w = store.state.settings.sidebarWidth + 28
      const right = store.state.settings.sidebarPosition === 'right'
      this.overlay.setBounds({ x: right ? width - w : 0, y: 0, width: w, height })
    }
    this.animateTrafficLights(!nextCollapsed, SIDEBAR_DOCK_MS, 'dock', store.state.settings.sidebarWidth)
  }

  /** Slides the hover sidebar in for `ms`, wherever the pointer is; after that it closes as usual once the pointer is outside. */
  peekSidebar(ms: number): void {
    if (!sidebarHidden(this.state) || this.kind === 'little') return
    this.sidebarHeldUntil = Date.now() + ms
    if (this.overlayState?.kind !== 'sidebar') this.openOverlay({ kind: 'sidebar' })
  }

  edgeHover(handoff = false): void {
    if (!sidebarHidden(this.state) || this.kind === 'little') return
    if (!this.overlayState) this.openOverlay({ kind: 'sidebar', sidebarHandoff: handoff })
    else this.setCommandBarSidebar(true, handoff)
  }

  // -------------------------------------------------------------------------
  // Split view
  // -------------------------------------------------------------------------

  private splitMember(tabId: string, destination?: Space): boolean {
    const tab = tabs.get(tabId)
    const state = this.state
    if (!tab || !state || this.win.isDestroyed() || tab.profileId !== (destination?.profileId ?? state.profileId) || state.peekTabId === tabId) return false
    if (this.kind === 'incognito') return tab.windowScope === this.id
    return this.kind === 'main' && tab.windowScope === null && (tab.location === 'favorite' || tab.spaceId === (destination?.id ?? state.activeSpaceId))
  }

  canEditSplit(splitId: string, destination?: Space): boolean {
    const ids = store.state.splits[splitId]?.tabIds
    return !!ids && ids.length >= 2 && ids.length <= 4 && new Set(ids).size === ids.length &&
      ids.every(id => this.splitMember(id, destination) && tabs.get(id)?.splitId === splitId)
  }

  // Library columns can accept a drop without selecting the destination Space.
  canDropIntoSplit(base: Tab, incoming: string[], space: Space): boolean {
    if (this.kind !== 'main' || base.spaceId !== space.id || !this.splitMember(base.id, space)) return false
    if (base.splitId && !this.canEditSplit(base.splitId, space)) return false
    const members = base.splitId ? store.state.splits[base.splitId].tabIds : [base.id]
    return members.includes(base.id) && members.length + incoming.length <= 4 && incoming.every(id => !members.includes(id))
  }

  joinDroppedTabs(base: Tab, incoming: string[], space: Space, position: 'start' | 'end'): void {
    if (!this.canDropIntoSplit(base, incoming, space) || !incoming.every(id => this.splitMember(id, space))) return
    for (const id of position === 'start' ? incoming.toReversed() : incoming) {
      if (space.id === this.state.activeSpaceId) this.addSplit({ tabId: base.id, withTabId: id, position })
      else this.insertPane(base, id, { position, withTabId: id })
    }
  }

  // Check the entire operation before moving sidebar rows, promoting Peek or loading a URL.
  canAddSplit(baseId: string, incoming: string[] = [], notify = false): boolean {
    const base = tabs.get(baseId)
    if (!base || !this.state || this.win.isDestroyed() || this.kind === 'little') return false
    if (baseId === this.state.peekTabId) {
      if (this.overlayState?.kind !== 'peek' || this.overlayState.peekClosing || base.windowScope !== this.id || base.profileId !== this.state.profileId || base.splitId) return false
    } else if (!this.splitMember(baseId)) return false
    if (base.splitId && !this.canEditSplit(base.splitId)) return false
    const members = base.splitId ? store.state.splits[base.splitId].tabIds : [baseId]
    if (!members.includes(baseId) || new Set(incoming).size !== incoming.length || incoming.some(id => members.includes(id) || !this.splitMember(id))) return false
    if (members.length + Math.max(1, incoming.length) > 4) {
      if (notify) this.toast('Cannot Add New Pane')
      return false
    }
    return true
  }

  addSplit(opts: { tabId?: string; withTabId?: string; direction?: SplitDirection; position?: 'start' | 'end' }, url?: string): void {
    if (opts.direction !== undefined && opts.direction !== 'row' && opts.direction !== 'column') return
    if (opts.position !== undefined && opts.position !== 'start' && opts.position !== 'end') return
    const focused = opts.tabId ?? this.focusedTabId()
    const baseId = focused && tabs.rowId(focused)
    if (!baseId || !this.canAddSplit(baseId, opts.withTabId === undefined ? [] : [opts.withTabId], true)) return
    if (baseId === this.state.peekTabId) this.expandPeek('preserve')
    store.action(() => this.createSplit(baseId, opts, url))
  }

  private createSplit(baseId: string, opts: ActionPayload<'split.add'>, url?: string): void {
    const base = tabs.get(baseId)
    if (!base || !this.splitMember(baseId)) return
    const otherId = opts.withTabId ?? this.newTab({ url: url ?? 'about:blank', afterTabId: baseId, background: true })
    this.insertPane(base, otherId, opts)
    this.setState((w) => {
      w.activeTabBySpace[w.activeSpaceId] = otherId
      this.rememberTab(w, otherId)
      w.focusedTabId = otherId
    }, true)
    this.markShownActive()
    if (!opts.withTabId) {
      this.pendingFocus = otherId
      if (!url) this.openOverlay({ kind: 'commandBar', mode: 'current', tabId: otherId })
    }
  }

  private insertPane(base: Tab, otherId: string, opts: ActionPayload<'split.add'>): void {
    const baseId = base.id
    const existing = base.splitId ? store.state.splits[base.splitId] : null
    if (opts.withTabId) tabs.leaveSplit(otherId)
    const direction = opts.direction ?? existing?.direction ?? 'row'
    store.update((s) => {
      if (existing && s.splits[existing.id]) {
        const split = s.splits[existing.id]
        if (opts.position === 'start') split.tabIds.unshift(otherId)
        else split.tabIds.push(otherId)
        split.sizes = split.tabIds.map(() => 1 / split.tabIds.length)
        s.tabs[otherId].splitId = split.id
      } else {
        const id = uid()
        s.splits[id] = { id, tabIds: opts.position === 'start' ? [otherId, baseId] : [baseId, otherId], direction, sizes: [0.5, 0.5] }
        s.tabs[baseId].splitId = id
        s.tabs[otherId].splitId = id
      }
      restrictSplitSelections(s, base)
    })
  }

  openInSplit(fromTabId: string, url: string): void {
    if (!url || !this.state || (this.state.peekTabId ? this.state.peekTabId !== fromTabId : !this.shownTabIds().includes(fromTabId))) return
    this.addSplit({ tabId: tabs.rowId(fromTabId) }, url)
  }

  expandSplit(tabId: string): void {
    const tab = tabs.get(tabId)
    if (!tab?.splitId || !this.canEditSplit(tab.splitId)) return
    const split = store.state.splits[tab.splitId]
    if (!split) return
    store.action(() => store.update((s) => {
      for (const id of split.tabIds) if (s.tabs[id]) s.tabs[id].splitId = null
      delete s.splits[split.id]
    }))
    this.activateTab(tabId)
  }

  // -------------------------------------------------------------------------
  // Peek
  // -------------------------------------------------------------------------

  openPeek(url: string, child?: WebContents): void {
    if (this.state.peekTabId) this.closePeek(true)
    const tab = newTab({ profileId: this.state.profileId, url, windowScope: this.id, location: 'today', spaceId: null })
    store.update((s) => (s.tabs[tab.id] = tab), { persist: false })
    this.setState((w) => (w.peekTabId = tab.id))
    this.peekRect = null
    tabs.ensureView(tab.id, child)
    this.openOverlay({ kind: 'peek', tabId: tab.id })
  }

  showingPeek(sender: WebContents, tabId: string, overlayId: number): boolean {
    const peek = this.overlayState
    return !this.win.isDestroyed() && this.overlayAttached && sender === this.overlay.webContents &&
      peek?.kind === 'peek' && !peek.peekClosing && peek.overlayId === overlayId && peek.tabId === tabId && this.state?.peekTabId === tabId
  }

  async peekFrame(tabId: string, rect: Rect): Promise<Uint8Array | null> {
    const view = tabs.view(tabId)
    if (!view || this.state?.peekTabId !== tabId || this.overlayState?.kind !== 'peek') return null
    const wc = view.webContents
    const opening = !this.peekRect
    if (wc.isDestroyed()) return null
    if (opening) {
      // Chromium needs an attached surface to produce its first frame. Keep it outside
      // the window until the preview reaches its final bounds.
      const bounds = round(rect)
      view.setBounds({ ...bounds, x: -bounds.width })
      this.attachPage(view)
      this.attached.set(tabId, view)
    }
    // A slow document must never hold up either the animation or dismissal.
    try {
      if (opening && wc.isLoadingMainFrame()) {
        const loaded = await new Promise<boolean>((resolve) => {
          const ready = (): void => {
            clearTimeout(timer)
            resolve(true)
          }
          const timer = setTimeout(() => {
            wc.off('dom-ready', ready)
            resolve(false)
          }, 120)
          wc.once('dom-ready', ready)
        })
        if (!loaded) return null
        await new Promise((resolve) => setTimeout(resolve, 16))
        if (wc.isDestroyed() || this.state?.peekTabId !== tabId || this.peekRect) return null
      }
      const raw = await Promise.race([
        animationSnapshot(wc),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), opening ? 140 : 48))
      ])
      if (!raw || raw.isEmpty() || wc.isDestroyed() || this.state?.peekTabId !== tabId || opening === !!this.peekRect) return null
      const width = Math.min(1440, Math.ceil(rect.width))
      const image = raw.getSize().width > width ? raw.resize({ width, quality: 'good' }) : raw
      return image.toJPEG(84)
    } catch {
      return null
    }
  }

  setPeekRect(tabId: string, rect: Rect): void {
    const overlay = this.overlayState
    if (tabs.get(tabId)?.failure) return
    if (this.state?.peekTabId !== tabId || !overlay || (overlay.kind !== 'peek' && overlay.peekBehind !== tabId) || overlay.peekClosing) return
    const first = !this.peekRect || !this.attached.has(tabId)
    const moved = !sameRect(this.peekRect, rect)
    this.peekRect = rect
    if (first) {
      this.restack()
      if (overlay.kind === 'peek') tabs.view(tabId)?.webContents.focus()
      else this.refreshCommandBarBackdrop(true)
    } else {
      const view = this.attached.get(tabId)
      if (view) this.layoutPage(tabId, view, rect, PEEK_RADIUS)
      if (moved) this.refreshCommandBarBackdrop()
      if (this.findTab === tabId) this.positionFind()
    }
  }

  finishPeekExit(tabId: string, reduced = false): void {
    if (this.overlayState?.peekClosing && this.overlayState.tabId === tabId) this.closeOverlay(true, reduced ? 'reducedPeek' : undefined)
  }

  closePeek(destroy = true): void {
    const id = this.state?.peekTabId
    if (!id) return
    const view = tabs.view(id)
    if (view) {
      this.removePage(id, view)
    }
    this.peekRect = null
    this.setState((w) => (w.peekTabId = null))
    if (destroy || tabs.get(id)?.windowScope === this.id) {
      tabs.resetSession(id)
      store.update((s) => delete s.tabs[id], { persist: false })
    }
  }

  // Only the user's Open as Tab action routes an address. A split, a live
  // opener or a draft that must survive selection keeps its existing session.
  expandPeek(mode: 'tab' | 'split' | 'preserve' = 'tab'): void {
    const split = mode === 'split'
    const id = this.state.peekTabId
    if (!id || this.overlayState?.kind !== 'peek' || this.overlayState.peekClosing) return
    if (tabs.get(id)?.profileId !== this.state.profileId) return this.closeOverlay(true)
    const base = this.activeTabId()
    if (split && (!base || !this.canAddSplit(base, [], true))) return
    const url = tabs.get(id)?.url
    if (mode === 'tab' && url && this.routeLink(url)) {
      if (this.state.peekTabId === id) this.closeOverlay(true)
      return
    }
    const view = tabs.view(id)
    if (view) {
      this.removePage(id, view)
    }
    this.peekRect = null
    const order = this.minTodayOrder(this.state.activeSpaceId) - 1
    store.update((s) => {
      const t = s.tabs[id]
      if (!t) return
      t.windowScope = this.kind === 'main' ? null : this.id
      t.spaceId = this.kind === 'main' ? this.state.activeSpaceId : null
      t.order = order
    })
    this.setState((w) => (w.peekTabId = null))
    this.overlayGeneration++
    this.overlayState = null
    this.sendOverlayState()
    this.overlayAttached = false
    this.win.contentView.removeChildView(this.overlay)
    if (split && base) {
      this.addSplit({ tabId: base, withTabId: id })
      this.focusActiveTab()
    } else this.activateTab(id)
  }

  // -------------------------------------------------------------------------
  // Little OpenArc
  // -------------------------------------------------------------------------

  /** Moves the Little OpenArc tab into a space of the main window. */
  async moveToSpace(spaceId?: string): Promise<void> {
    const tabId = this.activeTabId()
    if (!tabId || this.kind !== 'little' || tabs.get(tabId)?.windowScope !== this.id) return
    const { spaces, lastSession } = store.state
    const space = spaceId === undefined ? savedLinkSpace(spaces, lastSession.activeSpaceId) : spaces.find(s => s.id === spaceId && !s.draft)
    if (!space) return
    await withProfileMove(this, [tabId], space.id, () => {
      if (this.activeTabId() !== tabId || tabs.get(tabId)?.windowScope !== this.id) return false
      const main = windows.linkWindow(space.id) ?? windows.createMain({ blank: true, spaceId: space.id })
      const view = this.attached.get(tabId)
      if (view) this.removePage(tabId, view)
      // A live view's session is immutable. Recreate it when crossing profiles.
      if (tabs.get(tabId)?.profileId !== space.profileId) tabs.resetSession(tabId)
      const order = main.minTodayOrder(space.id) - 1
      store.update((s) => {
        const t = s.tabs[tabId]
        if (!t) return
        t.windowScope = null
        t.spaceId = space.id
        t.profileId = space.profileId
        t.order = order
      })
      this.setState((w) => (w.activeTabBySpace[w.activeSpaceId] = null))
      main.activateSpace(space.id)
      main.activateTab(tabId)
      main.reveal('tab')
      this.win.close()
      return true
    })
  }

  private async confirmDownloadClose(count: number): Promise<void> {
    this.confirmingDownloads = true
    try {
      const { response } = await dialog.showMessageBox(this.win, {
        type: 'question',
        message: count === 1 ? 'Cancel this download?' : `Cancel ${count} downloads?`,
        detail: 'Closing the last Incognito window cancels unfinished downloads. Files you’ve already saved will stay on your Mac.',
        buttons: ['Continue Downloading', 'Cancel Downloads'],
        defaultId: 0,
        cancelId: 0
      })
      if (response !== 1 || this.win.isDestroyed() || !this.state) return
    } catch {
      // A destroyed parent can dismiss its sheet. Never assume consent.
      return
    } finally {
      this.confirmingDownloads = false
    }
    this.approvedDownloads = count
    try {
      this.win.close()
      await this.documentsClosing
    } finally {
      this.approvedDownloads = 0
    }
  }

  /** The frame outside fullscreen. Electron only tracks it for its own calls, not Zoom, the green button or a filled window. */
  placement(): Rect {
    if (!this.win.isDestroyed() && !this.win.isFullScreen() && !this.win.isMinimized()) this.placed = this.win.getBounds()
    return { ...this.placed }
  }

  get hasLocalDrafts(): boolean {
    for (const id of this.ownPages().values()) if (tabs.liveState(id)?.formEdited) return true
    return false
  }

  /** Pages that end with this window: Little and Incognito tabs, Peek, and copies of shared rows. */
  private ownPages(): Map<string, string> {
    return new Map(Object.values(store.state.tabs).filter(t => t.windowScope === this.id).map(t => [t.id, t.id]))
  }

  /** Closes without asking its pages, for idle windows and deleted profiles. */
  closeNow(): void {
    this.documentClose = 'approved'
    try {
      this.win.close()
    } finally {
      this.documentClose = undefined
    }
  }

  private async confirmDocumentClose(): Promise<void> {
    this.documentClose = 'pending'
    try {
      if (!await tabs.requestWindowUnload(this.ownPages(), this.win) || this.win.isDestroyed() || !this.state) return
      this.documentClose = 'approved'
      this.win.close()
    } finally {
      this.documentClose = undefined
      // A veto can follow an already unloaded page, including a visible split pane.
      if (!this.win.isDestroyed() && this.state) {
        for (const id of this.ownPages().values()) if (!tabs.view(id)) this.refreshDocument(id)
      }
    }
  }

  private onClose(destroyed = false): void {
    this.cancelHtmlEscapeWait?.()
    this.htmlNativeTransition = null
    this.exitHtmlFullscreen()
    this.sharedPreviews.clear()
    this.stopHoverWatch()
    this.stopTrafficLightAnim()
    this.clearLittleArchiveTimer()
    if (this.prewarmTimer) clearTimeout(this.prewarmTimer)
    this.prewarmTimer = null
    if (this.freezeTimer) {
      clearTimeout(this.freezeTimer)
      this.freezeTimer = null
    }
    if (this.statusTimer) {
      clearTimeout(this.statusTimer)
      this.statusTimer = null
    }
    this.statusOwner = null
    for (const hud of this.huds.values()) {
      if (hud.timer) clearTimeout(hud.timer)
      hud.timer = undefined
    }
    const prevOverlay = this.overlayState
    this.overlayState = null
    this.overlayGeneration++
    this.cancelOverlayPending(prevOverlay)
    for (const queued of this.requests.splice(0)) this.cancelOverlayPending(queued)
    const s = this.state
    if (!s) return
    // Stop IPC and broadcasts before deleting the window's private state.
    const ui = this.uiContents()
    for (const wc of ui) retireUiView(wc)
    if (!destroyed && s.kind === 'main') {
      const bounds = this.placement()
      store.update((st) => (st.lastSession.bounds = bounds))
    }
    if (destroyed) {
      for (const view of this.attached.values()) tabs.finishFirstPaint(view.webContents)
      this.attached.clear()
    } else {
      for (const [id, view] of this.attached) this.removePage(id, view)
    }
    this.localPages.clear()
    const transient = Object.values(store.state.tabs).filter((t) => t.windowScope === this.id)
    const archived = this.kind === 'little' ? transient.map(t => tabs.littleArchiveEntry(t)).filter(entry => entry !== null) : []
    const keepStorage = this.kind === 'incognito' && privatePeers(this.id).length > 1
    for (const t of transient) {
      tabs.leaveSplit(t.id)
      tabs.resetSession(t.id, keepStorage)
    }
    store.update(
      (st) => {
        if (archived.length) st.archive.unshift(...archived)
        for (const t of transient) delete st.tabs[t.id]
        delete st.windows[this.id]
      },
      { persist: this.kind === 'main' || archived.length > 0 }
    )
    if (this.kind === 'incognito') tabs.releaseIncognito(this.id)
    if (this.privateUi) void releasePrivateUi(this.id, this.privateUi, ui)
    this.closeSpareHud()
    for (const wc of ui) if (!wc.isDestroyed()) wc.close()
  }
}

// Closing drops window state before the native 'closed' event removes the controller.
function liveWindow(w: BrowserWindowController): boolean {
  return !!w.state && !w.win.isDestroyed()
}

class WindowManager {
  private list: BrowserWindowController[] = []
  downloadQuitApproved = false
  quitting = false
  /** Site data is being cleared on quit. A new window could write more. */
  clearingData = false
  private recent: BrowserWindowController[] = []
  private scrollWatched = false
  private pageOwners = new WeakMap<WebContents, number>()

  private ensureScrollWatcher(): void {
    if (this.scrollWatched) return
    this.scrollWatched = true
    nativeWindows()?.watchScrollPhase?.((windowId, phase) => {
      for (const w of this.list) {
        if (!w.win.isDestroyed() && nativeWindowId(w.win) === windowId) {
          w.notifySwipePhase(phase)
          break
        }
      }
    })
  }

  all(): BrowserWindowController[] {
    return this.list
  }

  /** Recovery reserves whole rows. A live window can return to its own document of a shared row. */
  shownElsewhere(owner: BrowserWindowController, identity: 'row' | 'document' = 'row'): Set<string> {
    const ids = this.list.flatMap(win => win !== owner && win.kind === 'main' ? win.shownTabIds() : [])
    return new Set(identity === 'row' ? ids.map(id => tabs.rowId(id)) : ids)
  }

  /** A new window copies the size of the one it came from and steps away from it. */
  private cascade(source: BrowserWindowController | null | undefined): Rect | undefined {
    const bounds = source?.placement()
    if (!bounds) return
    const area = screen.getDisplayMatching(bounds).workArea
    bounds.x = bounds.x + bounds.width + 29 <= area.x + area.width ? bounds.x + 29 : area.x
    bounds.y = bounds.y + bounds.height + 29 <= area.y + area.height ? bounds.y + 29 : area.y
    return bounds
  }

  /** As in Arc: beside an open Little window at its size, or else centered on the pointer at the last size. */
  private littleBounds(popup: boolean, wanted?: { width?: number; height?: number }): Rect {
    const pointer = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(pointer)
    const area = display.workArea
    const beside = (w: BrowserWindowController): boolean => w.kind === 'little' && !w.popup && liveWindow(w) && !w.win.isMinimized() &&
      screen.getDisplayMatching(w.placement()).id === display.id
    const open = popup ? undefined : (this.recent.find(beside) ?? this.list.find(beside))?.placement()
    const size = open ?? (popup ? undefined : store.state.settings.littleSize) ?? { width: wanted?.width ?? 892, height: wanted?.height ?? 609 }
    const width = Math.min(Math.max(size.width, popup ? 300 : 420), area.width - 40)
    const height = Math.min(Math.max(size.height, popup ? 160 : 320), area.height - 40)
    const place = (at: number, start: number, room: number, length: number): number =>
      Math.round(Math.max(start + 20, Math.min(at, start + room - 20 - length)))
    return {
      x: place(open ? open.x + 30 : pointer.x - width / 2, area.x, area.width, width),
      y: place(open ? open.y + 30 : pointer.y - height / 2, area.y, area.height, height),
      width, height
    }
  }

  /** A user-created window shares the Space and recent tabs, never the current page view. */
  newWindow(): BrowserWindowController {
    const source = this.anyMain()
    const win = this.createMain({ blank: true, spaceId: source?.state.activeSpaceId, sidebarCollapsed: source?.state.sidebarCollapsed })
    if (store.state.settings.onboarded) win.openOverlay({ kind: 'commandBar', mode: 'new' })
    return win
  }

  /** `inactive`: shown without taking focus, and the window the user is in stays the focused one. */
  createMain(opts: { library?: LibrarySection; url?: string; spaceId?: string; blank?: boolean; sidebarCollapsed?: boolean; bounds?: Rect; inactive?: boolean } = {}): BrowserWindowController {
    this.ensureScrollWatcher()
    const first = !this.list.some((w) => w.kind === 'main')
    const spaceId = savedLinkSpace(store.state.spaces, opts.spaceId ?? this.anyMain()?.state.activeSpaceId ?? store.state.lastSession.activeSpaceId)?.id
    const bounds = opts.bounds ?? (first ? store.state.lastSession.bounds : this.cascade(this.anyMain()))
    const blank = !first || !!opts.url || opts.blank
    const win = new BrowserWindowController('main', { library: opts.library, url: opts.url, spaceId, bounds, blank, sidebarCollapsed: opts.sidebarCollapsed, inactive: opts.inactive })
    this.list.push(win)
    if (!opts.inactive || !this.recent.length) this.setFocused(win)
    else store.rememberPlacement(win.state, win.placement())
    return win
  }

  createLittle(opts: { url?: string; profileId?: string; inactive?: boolean; popup?: boolean; size?: { width?: number; height?: number } } = {}): BrowserWindowController {
    this.ensureScrollWatcher()
    const profileId = opts.profileId ?? this.anyMain()?.state.profileId ?? savedLinkSpace(store.state.spaces, store.state.lastSession.activeSpaceId)?.profileId
    const win = new BrowserWindowController('little', { url: opts.url, profileId, inactive: opts.inactive, popup: opts.popup, bounds: this.littleBounds(!!opts.popup, opts.size) })
    this.list.push(win)
    if (!opts.inactive || !this.recent.length) this.setFocused(win)
    return win
  }

  createIncognito(opts: { url?: string; profileId?: string } = {}): BrowserWindowController {
    this.ensureScrollWatcher()
    const previous = store.state.spaces.find(s => s.id === store.state.lastSession.activeSpaceId)
    const profileId = opts.profileId ?? this.focused()?.state.profileId ?? this.anyMain()?.state.profileId ?? previous?.profileId
    const focused = this.focused()
    const bounds = this.cascade(focused?.kind === 'little' ? this.anyMain() : focused) ?? store.state.lastSession.bounds
    const win = new BrowserWindowController('incognito', { url: opts.url, profileId, bounds })
    this.list.push(win)
    this.setFocused(win)
    return win
  }

  remove(win: BrowserWindowController): void {
    this.list = this.list.filter((w) => w !== win)
    this.recent = this.recent.filter(w => w !== win)
    if (win.kind === 'main') {
      const survivor = this.anyMain()
      if (survivor?.state && !survivor.win.isDestroyed()) {
        survivor.resumeSharedPages()
        store.rememberWindow(survivor.state)
      }
    }
  }

  setFocused(win: BrowserWindowController): void {
    if (this.recent[0] === win) return
    this.recent = [win, ...this.recent.filter(w => w !== win)]
    if (win.kind === 'main' && win.state && !win.win.isDestroyed()) store.rememberPlacement(win.state, win.placement(), true)
  }

  focused(): BrowserWindowController | null {
    return this.recent.find(liveWindow) ?? this.list.find(liveWindow) ?? null
  }

  private recentMain(accept: (window: BrowserWindowController) => boolean): BrowserWindowController | null {
    const matches = (w: BrowserWindowController) => w.kind === 'main' && liveWindow(w) && accept(w)
    return this.recent.find(matches) ?? this.list.find(matches) ?? null
  }

  anyMain(profileId?: string): BrowserWindowController | null {
    return this.recentMain(w => profileId === undefined || w.state.profileId === profileId)
  }

  mainForSpace(spaceId: string): BrowserWindowController | null {
    return this.recentMain(w => w.state.activeSpaceId === spaceId)
  }

  /** An ordinary Little OpenArc link keeps its opener's session. */
  mainForLittleLink(profileId: string, background: boolean): BrowserWindowController | null {
    const recent = this.anyMain(profileId)
    if (!recent || recent.canReceiveLink(background)) return recent
    const spaceId = recent.state.activeSpaceId
    if (!store.state.spaces.some(sp => sp.id === spaceId && !sp.draft && sp.profileId === profileId)) return null
    return this.recentMain(w => w.state.activeSpaceId === spaceId && w.canReceiveLink(background))
      ?? this.createMain({ blank: true, spaceId })
  }

  mainShowingTab(tabId: string): BrowserWindowController | null {
    return this.recentMain(w => {
      const page = w.pageId(tabId)
      return !w.isSharedPreview(page) && w.shownTabIds().includes(page)
    })
  }

  /** Reuse a matching window without dismissing edits, pending prompts or Peek. */
  linkWindow(spaceId?: string, background = false): BrowserWindowController | null {
    const recent = this.anyMain()
    const destination = spaceId ?? savedLinkSpace(store.state.spaces, recent?.state.activeSpaceId ?? store.state.lastSession.activeSpaceId)?.id
    return this.recentMain(w => w.state.activeSpaceId === destination && w.canReceiveLink(background))
      ?? (recent?.canReceiveLink(background) ? recent : null)
  }

  byId(id: number): BrowserWindowController | undefined {
    return this.list.find((w) => w.id === id)
  }

  byBaseWindow(win: BaseWindow): BrowserWindowController | undefined {
    return this.list.find((w) => w.win === win)
  }

  forSender(wc: WebContents): BrowserWindowController | null {
    return this.list.find((w) => w.ownsUi(wc)) ?? null
  }

  /** The window a page or browser UI view belongs to. */
  forContents(wc: WebContents): BrowserWindowController | null {
    const tab = tabs.tabForWebContents(wc)
    return tab ? this.forTab(tab.id) : this.forSender(wc)
  }

  /** The window currently showing (or owning) a tab. */
  forTab(tabId: string): BrowserWindowController | null {
    const showing = this.list.find((w) => w.isShowing(tabId) && liveWindow(w))
    if (showing) return showing
    const tab = store.state.tabs[tabId]
    if (!tab) return null
    if (tab.windowScope !== null) {
      const owner = this.byId(tab.windowScope)
      return owner && liveWindow(owner) ? owner : null
    }
    const f = this.focused()
    if (f?.kind === 'main' && (f.state.activeSpaceId === tab.spaceId || tab.location === 'favorite')) return f
    return this.list.find((w) => w.kind === 'main' && liveWindow(w) && w.state.activeSpaceId === tab.spaceId) ?? this.anyMain()
  }

  /** A detached page may have a different document showing under the same row in the focused window. */
  pageOwner(tabId: string): BrowserWindowController | null {
    const page = tabs.view(tabId)?.webContents
    if (!page || page.isDestroyed()) return null
    const id = this.pageOwners.get(page)
    const owner = id !== undefined && this.byId(id)
    if (!owner || owner.win.isDestroyed() || !owner.state || !owner.canTargetTab(tabId)) return null
    return owner.pageId(tabs.rowId(tabId)) === tabId ? owner : null
  }

  ownedElsewhere(owner: BrowserWindowController, page: WebContents, tabId: string): boolean {
    const prior = this.pageOwners.get(page)
    return this.list.some(w => w !== owner && w.kind === 'main' && (prior === w.id || w.shownTabIds().includes(tabId)))
  }

  claimView(owner: BrowserWindowController, tabId: string, view: WebContentsView): void {
    if (this.pageOwners.get(view.webContents) !== owner.id) syncExtensionTab(view.webContents, owner.win)
    this.pageOwners.set(view.webContents, owner.id)
    for (const w of this.list) if (w !== owner && w.isShowing(tabId)) w.yieldPage(tabId, view)
  }

  detachView(view: WebContentsView): void {
    for (const w of this.list) w.detachView(view)
  }

  isTabVisible(tabId: string): boolean {
    return this.list.some((w) => w.isTabVisible(tabId))
  }
}

export const windows = new WindowManager()

store.onChange((patch) => {
  if (patch?.entries.windows || patch?.entries.tabs || patch?.entries.splits || patch?.set.spaces) tabs.refreshLinkHistory()
  for (const w of windows.all()) {
    if (patch?.entries.tabs) w.pruneDocuments()
    w.syncTitle()
    w.dismissOrphanedOverlay()
    if (w.kind === 'incognito' && patch?.entries.windows) privateVisibilityChanged(w.id)
  }
})

