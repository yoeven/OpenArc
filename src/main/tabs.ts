import { registerPageView } from './uiSecurity'
import { onPageIpc } from './pageIpc'
import { forgetDocumentStorage, recordStorageInteraction } from './embeddedStorage'
import { pdfViewer } from './pageOutput'
import { installPdfText } from './pdfText'
import { handlePdfDrive, installPdfDrive } from './pdfDrive'
import { resetDownloadBatch } from './automaticDownloads'
import { app, BrowserWindow, nativeTheme, screen, WebContentsView, type BaseWindow, type NavigationEntry, type Session, type WebContents } from 'electron'
import type { ArchiveEntry, Tab, PageFailure, PageLiveState } from '@shared/types'
import { DEFAULT_THEME, resolveTheme } from '@shared/theme'
import { stepZoom } from '@shared/zoom'
import { hostOf, internalUrlFor, isDevModeSite, isExternalDestination, isSignInUrl, normalizeInput, shownUrl, siteName } from '@shared/urls'
import { registrableDomain } from '@shared/domains'
import { profileHistory } from './history'
import { preloadPath } from './paths'
import { installingWidevine } from './widevine'
import { mark } from './perf'
import { applySiteSound, canDeliverNotifications, canRetryDocument, canSaveDocument, clearSignInRejection, contentOwner, extensionContentSetting, extensionsFor, extensionsLoadingFor, getSitePermissions, hasActiveDownload, incognitoSession, leavePrivateGroup, privatePageSession, permitExternalLaunch, webProtocolsFor, profileIdForSession, profileSession, recordDroppedFiles, syncExtensionTab, releaseBrowserSession } from './profiles'
import { pageFontPreferences } from './browserSettings'
import { checkingStorage, closeAfterStorageCheck, discardPrivateStorage, inspectFrameStorage, inspectStorage, noteLocalStorage } from './siteData'
import { watchShortcuts } from './shortcuts'
import { confirmDiscardDrafts, confirmLeave, setupWebPrompt } from './webPrompt'
import { PAGE_WAIT_MS, registerExternalPopup } from './externalAppPopup'
import { favoriteSpaceId, newTab, store, uid } from './store'
import { MAX_RECENT_TABS } from './tabHistory'
import { clearErrorPage, handleErrorPageMessage, showErrorPage, showHttpErrorPage } from './errorPages'
import { openWifiSignIn, WIFI_CHECK_URL } from './httpsFirst'
import { showSiteCertificate } from './siteControls'
import { hasCertificateException } from './certificateExceptions'
import { showContextMenu } from './contextMenu'
import { copyText, highlightLink, markdownLink, pageLink } from './linkCopy'
import { controlPlayback, preparePrivateArtwork, readPlayback, type MediaTarget } from './mediaPlayback'
import type { ActionPayload, ActionResult } from '@shared/actions'
import { pip } from './pip'
import { windows, type BrowserWindowController } from './windows'
import { cancelDeviceChoosers, setupBluetoothChooser } from './devices'
import { cancelPasskeyRequests } from './passkeys'
import { setViewBackground } from './viewLayers'

export interface ClosedTab {
  tab: Tab
  index: number
  archiveId: string
  at: number
}

interface SavedNavigation {
  profileId: string
  entries: NavigationEntry[]
  index: number
  scroll?: { x: number; y: number }
}

let quitting = false
app.on('will-quit', () => (quitting = true))

const privateZoom = new WeakMap<Session, Map<string, number>>()

function zoomHost(url: string): string {
  try {
    return new URL(url.replace(/^view-source:/i, '')).hostname
  } catch {
    return ''
  }
}

function zoomOwner(ses: Session) {
  const id = profileIdForSession(ses)
  return id === 'default' ? store.state.settings : store.state.profiles.find(p => p.id === id)
}

function defaultZoom(): number {
  const value = store.state.settings.defaultZoom
  return Number.isFinite(value) && value >= 0.25 && value <= 5 ? value : 1
}

function siteZoomFor(url: string, ses: Session): number {
  const host = zoomHost(url)
  const zoom = ses.isPersistent() ? zoomOwner(ses)?.siteZoom?.[host] : privateZoom.get(ses)?.get(host)
  return typeof zoom === 'number' && zoom >= 0.25 && zoom <= 5 ? zoom : defaultZoom()
}

const POPUP_ACTIVATION_MS = 5000

function popupsAllowed(url: string, ses?: Session): boolean {
  let saved: string | undefined
  try {
    saved = extensionContentSetting(ses, 'popups', url) ?? getSitePermissions(new URL(url).origin, ses).popups
  } catch {
    return false
  }
  return saved === 'allow' || (saved !== 'block' && ((ses && contentOwner(ses)?.allowPopups) ?? store.state.settings.allowPopups))
}

export function popupActivation(wc: WebContents): () => boolean {
  let expires = 0
  let browserNavigation = false
  let source: Electron.WebFrameMain | undefined
  const reset = () => {
    expires = 0
    source = undefined
  }
  onPageIpc(wc, 'openarc-user-gesture', (event, active) => {
    if (active === true && !wc.isDestroyed() && event.senderFrame === wc.mainFrame) recordStorageInteraction(wc, wc.mainFrame)
  })
  onPageIpc(wc, 'openarc-frame-activation', event => {
    const frame = event.senderFrame
    if (frame && frame !== wc.mainFrame) recordStorageInteraction(wc, frame)
    // In-process frames already deliver input-event. Don't grant another popup for the same gesture.
    if (!frame || frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame || frame.processId === wc.mainFrame.processId) return
    permitExternalLaunch(wc)
    resetDownloadBatch(wc)
    source = frame
    expires = Date.now() + POPUP_ACTIVATION_MS
  })
  wc.on('input-event', (_e, input) => {
    // Blink excludes Escape from transient user activation.
    if ('key' in input && input.key === 'Escape') return
    if (input.type === 'mouseDown' || input.type === 'keyDown' || input.type === 'rawKeyDown' || input.type === 'touchEnd') {
      permitExternalLaunch(wc)
      resetDownloadBatch(wc)
      source = undefined
      expires = Date.now() + POPUP_ACTIVATION_MS
    }
  })
  wc.on('did-navigate', () => {
    reset()
    // A redirected attachment can start an initiator-less navigation without committing a page.
    if (browserNavigation) resetDownloadBatch(wc)
  })
  wc.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) browserNavigation = !details.initiator
    if (source && details.frame === source && !details.isSameDocument) reset()
    if (details.frame && !details.isSameDocument) forgetDocumentStorage(details.frame)
  })
  return () => {
    const active = Date.now() < expires && (!source || (!source.isDestroyed() && !source.detached))
    reset()
    return active
  }
}

// Chromium attributes target=_blank app links to their initiating frame. Keep that navigation
// intact without adding its transient, empty child or its potentially sensitive URL to the sidebar.
function externalChild(options: Electron.BrowserWindowConstructorOptions): WebContents {
  const child = (options as { webContents: WebContents }).webContents
  const close = (): void => {
    if (!child.isDestroyed()) child.close()
  }
  const timeout = setTimeout(close, 10000)
  child.once('destroyed', () => clearTimeout(timeout))
  child.once('did-stop-loading', () => setImmediate(close))
  child.setWindowOpenHandler(() => ({ action: 'deny' }))
  return child
}

function fitPopup(area: Electron.Rectangle, rect: Electron.Rectangle): Electron.Rectangle {
  const width = Math.min(area.width, Math.max(100, rect.width))
  const height = Math.min(area.height, Math.max(100, rect.height))
  const x = Math.max(area.x, Math.min(rect.x, area.x + area.width - width))
  const y = Math.max(area.y, Math.min(rect.y, area.y + area.height - height))
  return { x, y, width, height }
}

function popupOptions(opener: BaseWindow, features: string, ses: Session): Electron.BrowserWindowConstructorOptions {
  // Electron merges the site's features with these options before firing did-create-window.
  // Keep native chrome under browser control and constrain placement to the opener's display.
  const area = screen.getDisplayMatching(opener.getBounds()).workArea
  const requested: Partial<Electron.Rectangle> = {}
  for (const feature of features.split(',')) {
    const [name, value] = feature.split('=', 2)
    const key = name.trim().toLowerCase()
    const n = Number.parseInt(value, 10)
    if (!Number.isFinite(n)) continue
    if (key === 'width' || key === 'innerwidth') requested.width = n
    if (key === 'height' || key === 'innerheight') requested.height = n
    if (key === 'left' || key === 'screenx') requested.x = n
    if (key === 'top' || key === 'screeny') requested.y = n
  }
  const width = requested.width ?? (features ? 520 : 800)
  const height = requested.height ?? (features ? 680 : 600)
  const x = requested.x ?? area.x + Math.round((area.width - width) / 2)
  const y = requested.y ?? area.y + Math.round((area.height - height) / 2)
  return {
    ...fitPopup(area, { x, y, width, height }),
    useContentSize: requested.height !== undefined,
    center: false, enableLargerThanScreen: false,
    minWidth: 100, minHeight: 100, maxWidth: undefined, maxHeight: undefined,
    frame: true, titleBarStyle: 'default', autoHideMenuBar: true, hasShadow: true,
    show: false, opacity: 1, transparent: false, alwaysOnTop: false, modal: false,
    focusable: true, movable: true, closable: true, resizable: true, minimizable: true, maximizable: true, fullscreenable: true, fullscreen: false,
    skipTaskbar: false, hiddenInMissionControl: false, acceptFirstMouse: false,
    title: 'OpenArc', tabbingIdentifier: undefined, vibrancy: undefined, backgroundColor: undefined,
    webPreferences: { preload: preloadPath('prompt'), additionalArguments: pageArguments(ses), contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: true, webviewTag: false, zoomFactor: 1 }
  }
}

const privatePopupOwners = new WeakMap<WebContents, number>()
const openPopups = new WeakMap<WebContents, Set<WebContents>>()

function popupDescendants(wc: WebContents): WebContents[] {
  const pages = [...openPopups.get(wc) ?? []]
  for (const page of pages) {
    const children = openPopups.get(page)
    if (children) pages.push(...children)
  }
  return pages
}

function watchChildWindows(wc: WebContents, owner?: number): void {
  wc.on('did-create-window', (child) => {
    const page = child.webContents
    const children = openPopups.get(wc) ?? new Set<WebContents>()
    let focused = false
    child.on('focus', () => { focused = true })
    child.on('blur', () => { focused = false })
    child.once('closed', () => {
      if (focused && !quitting && !wc.isDestroyed()) pip.popupClosed(wc)
    })
    openPopups.set(wc, children)
    children.add(page)
    page.once('destroyed', () => children.delete(page))
    if (owner !== undefined) privatePopupOwners.set(page, owner)
    let sampled = false
    child.on('close', event => {
      if (quitting || sampled || page.isDestroyed() || page.isCrashed()) return
      event.preventDefault()
      if (checkingStorage(page)) return
      closeAfterStorageCheck(page, popupDescendants(page), () => {
        if (child.isDestroyed()) return
        sampled = true
        try { child.close() } finally { sampled = false }
      })
    })
    registerExternalPopup(child)
    // A popup has no address bar, so its title starts with the site. Until a page commits there is none: the opener can write into the empty document.
    let address = ''
    let title = ''
    const label = (url = address, name = title): void => {
      address = url
      title = name
      if (child.isDestroyed()) return
      const room = Math.max(16, Math.floor((child.getContentSize()[0] - 150) / 7.5))
      child.setTitle((siteName(address, room) || 'about:blank') + (title && ' – ' + title))
    }
    child.on('page-title-updated', (event, name, explicit) => {
      event.preventDefault()
      label(address, explicit ? name : '')
    })
    child.on('resize', () => label())
    page.on('did-navigate', (_event, url) => label(url, ''))
    page.on('did-fail-load', (_event, _code, _reason, url, main) => {
      if (main && page.getURL() === url) label(url, '')
    })
    label()
    const fit = (bounds: Electron.Rectangle): void => {
      const current = child.getBounds()
      const area = screen.getDisplayMatching(current).workArea
      const rect = fitPopup(area, bounds)
      if (rect.x !== current.x || rect.y !== current.y || rect.width !== current.width || rect.height !== current.height) child.setBounds(rect)
    }
    // Only a constructed window knows the actual height of its native title bar.
    fit(child.getBounds())
    page.on('content-bounds-updated', (event, bounds) => {
      event.preventDefault()
      if (!child.isDestroyed() && !child.isFullScreen()) fit(bounds)
    })
    applySiteSound(page, page.getURL() || wc.getURL())
    page.on('did-navigate', (_event, url) => applySiteSound(page, url))
    setupWebPrompt(page, () => child)
    page.on('will-prevent-unload', (event) => {
      if (!child.isDestroyed() && confirmLeave(child, false)) event.preventDefault()
    })
    const consume = popupActivation(page)
    page.setWindowOpenHandler(({ url, features }) => {
      if (checkingStorage(page) || url.startsWith('openarc:') || (!consume() && !popupsAllowed(page.getURL(), page.session))) return { action: 'deny' }
      if (isExternalDestination(url)) return { action: 'allow', createWindow: externalChild }
      return { action: 'allow', overrideBrowserWindowOptions: popupOptions(child, features, page.session) }
    })
    watchChildWindows(page, owner)
    child.show()
  })
}

// Embedded frames cannot read the top frame's isolated-world startup state.
function pageArguments(ses: Session): string[] {
  const args = []
  if (installingWidevine) args.push('--openarc-installing-widevine')
  if (!ses.isPersistent()) args.push('--openarc-private')
  return args
}

function pagePreferences(ses: Session, url: string): Electron.WebPreferences {
  return {
    session: ses,
    preload: preloadPath('tab'),
    additionalArguments: pageArguments(ses),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    // Preloads run in subframes too: an extension's own frame inside a page (a chat sidebar, a password menu) needs its chrome.* APIs.
    nodeIntegrationInSubFrames: true,
    scrollBounce: true,
    // BrowserWindowController owns native fullscreen for shared tabs, splits and Peek.
    disableHtmlFullscreenWindowResize: true,
    autoplayPolicy: 'user-gesture-required',
    zoomFactor: siteZoomFor(url, ses),
    ...pageFontPreferences(ses)
  }
}

interface PagePalette {
  spaceId: string | undefined
  key?: string
}

class TabManager {
  private views = new Map<string, WebContentsView>()
  private failureSequence = 0
  private lastCrash = new WeakMap<Tab, number>()
  private waiting = new Map<string, NodeJS.Timeout>()
  private closing = new WeakMap<WebContents, { promise: Promise<void>; window: boolean }>()
  private painting = new Map<WebContents, () => void>()
  private pdfZoom = new WeakSet<WebContents>()
  private pendingNavigations = new WeakMap<WebContents, () => void>()
  private littleNavigations = new WeakMap<WebContents, string>()
  private widevine: Promise<void> | null = null
  private themeCssKeys = new Map<string, PagePalette>()
  private byWebContents = new Map<number, string>()
  private closedCache = new WeakMap<ArchiveEntry[], { first?: ArchiveEntry; profiles: Map<string, ClosedTab[]> }>()
  private liveStates = new Map<string, PageLiveState>()
  private frameCaptures = new Map<string, {
    frames: Map<Electron.WebFrameMain, { origin: string; camera: boolean; microphone: boolean; sharing: boolean; rtcMedia: boolean; device: boolean }>
    timer?: NodeJS.Timeout
  }>()
  private mediaTargets = new Map<string, MediaTarget>()
  private mediaProbes = new Map<string, { again: boolean }>()
  /** Last click/keypress per tab; pop-ups need one within POPUP_ACTIVATION_MS (Chrome's transient activation). */
  private blockedPopups = new Set<string>()
  private hiddenScroll = new WeakMap<WebContents, { x: number; y: number; at: number; commit?: number }>()
  /** History of tabs put to sleep, restored when they wake (Chrome keeps it for discarded tabs). */
  private sleptHistory = new Map<string, SavedNavigation>()
  private failedHistory = new WeakMap<WebContents, SavedNavigation>()
  // Browser Back may return to another tab. Never expose this route to page scripts via window.opener or history.
  private returnSources = new Map<string, string>()
  private downloadOpeners = new WeakMap<WebContents, { tabId: string; wcId: number; commit?: number }>()
  private peekLinks = new WeakMap<WebContents, {
    childId: number
    parent: string | null
    destination?: { windowId: number; focusedTabId: string | null; spaceRevision?: number }
  }>()
  private freshTabs = new WeakSet<Tab>()
  private lastAudibleAt = new Map<string, number>()
  /** Tabs showing an error page, with the URL that failed. */
  private failedLoads = new Set<string>()
  /** Told when a page opens a tab (a link with a target, window.open): the tab it came from, the new tab, the URL. */
  readonly onOpenedFrom = new Set<(sourceTabId: string, tabId: string, url: string) => void>()
  /** Tabs an extension asked never to be put to sleep (`autoDiscardable: false`). */
  readonly keepAwake = new Set<string>()

  waitForWidevine(ready: Promise<void>): void {
    this.widevine = ready
    void ready.then(() => {
      if (this.widevine === ready) this.widevine = null
    })
  }

  private navigateWhenReady(tabId: string, wc: WebContents, load: () => void, url?: string, restoring = false): void {
    const extensions = extensionsLoadingFor(wc.session)
    const drm = url && /^(https?|file):/i.test(url) ? this.widevine : null
    if (!extensions && !drm) {
      this.pendingNavigations.delete(wc)
      return load()
    }
    this.pendingNavigations.set(wc, load)
    if (url && url !== 'about:blank') this.patch(tabId, { loading: true })
    void Promise.all([extensions, drm]).then(() => {
      // Stop, a newer navigation or a replacement view takes precedence. A typed address
      // can replace an in-flight page, but a restored tab must still be empty and idle.
      if (this.pendingNavigations.get(wc) !== load) return
      this.pendingNavigations.delete(wc)
      if (this.views.get(tabId)?.webContents !== wc || wc.isDestroyed()) return
      if (restoring && (wc.isLoading() || wc.getURL())) return
      const next = extensionsLoadingFor(wc.session)
      if (next && next !== extensions) return this.navigateWhenReady(tabId, wc, load, url, restoring)
      load()
    })
  }

  get(tabId: string): Tab | undefined {
    return store.state.tabs[tabId]
  }

  canReuseLittlePage(tabId: string, address: string): boolean {
    const tab = this.get(tabId)
    if (!tab || tab.failure || tab.crashed || this.failedLoads.has(tabId)) return false
    const wc = this.views.get(tabId)?.webContents
    if (!wc) return true
    if (wc.isDestroyed() || this.closing.has(wc)) return false
    // The tab still reports the last committed URL until the next response arrives.
    if (this.pendingNavigations.has(wc) && wc.getURL()) return false
    const pending = this.littleNavigations.get(wc)
    return !pending || URL.parse(pending)?.href === address
  }

  rowId(tabId: string): string {
    return this.get(tabId)?.sharedTabId ?? tabId
  }

  documentIds(rowId: string): string[] {
    const ids = [rowId]
    for (const w of windows.all()) {
      const pageId = w.pageId(rowId)
      if (pageId !== rowId) ids.push(pageId)
    }
    return ids
  }

  view(tabId: string): WebContentsView | undefined {
    return this.views.get(tabId)
  }

  // A newly attached page can inherit a 1 Hz compositor until its first frame. Only
  // lift throttling for the displayed document, never for a background tab or PiP.
  beginFirstPaint(wc: WebContents): boolean {
    const id = this.byWebContents.get(wc.id)
    if (!id || !wc.getBackgroundThrottling() || !windows.isTabVisible(id)) return false
    const win = windows.forTab(id)?.win
    if (!win || win.isDestroyed() || win.isMinimized()) return false
    wc.setBackgroundThrottling(false)
    const finish = (): void => {
      clearTimeout(timer)
      this.painting.delete(wc)
      if (!wc.isDestroyed()) wc.setBackgroundThrottling(true)
    }
    // Documents without any paintable content never report FCP.
    const timer = setTimeout(finish, 2000)
    this.painting.set(wc, finish)
    return true
  }

  finishFirstPaint(wc: WebContents): void {
    this.painting.get(wc)?.()
  }

  tabForWebContents(wc: WebContents): Tab | undefined {
    const id = this.byWebContents.get(wc.id)
    return id ? this.get(id) : undefined
  }

  private sessionFor(tab: Tab): Session {
    if (tab.windowScope !== null) {
      const win = store.state.windows[tab.windowScope]
      if (win?.kind === 'incognito') return incognitoSession(tab.windowScope)
    }
    return profileSession(tab.profileId)
  }

  privateSession(windowId: number): Session | undefined {
    return privatePageSession(windowId)
  }

  privatePopupOwner(wc: WebContents): number | undefined {
    return privatePopupOwners.get(wc)
  }

  releaseIncognito(windowId: number): void {
    const retired = leavePrivateGroup(windowId)
    store.clearPrivateDownloads(windowId, true)
    for (const popup of BrowserWindow.getAllWindows()) {
      if (popup.isDestroyed()) continue
      const wc = popup.webContents
      if (retired && wc.session === retired) popup.destroy()
      else if (this.privatePopupOwner(wc) === windowId) {
        if (checkingStorage(wc)) popup.hide()
        else popup.destroy()
      }
    }
    if (!retired) return
    discardPrivateStorage(retired)
    privateZoom.delete(retired)
    releaseBrowserSession(retired)
  }

  patch(tabId: string, fields: Partial<Tab>, persist = false): void {
    store.patchTab(tabId, fields, { persist })
  }

  /**
   * How many navigations each tab's page has committed, same-document ones included. chrome.tabs.onUpdated reports
   * each of them, and two can land in one tick: the store is flushed after every one (and when loading stops) so they
   * reach extensions one by one.
   */
  readonly commits = new Map<string, number>()
  private committed(tabId: string): void {
    const tab = this.get(tabId)
    if (tab) this.freshTabs.delete(tab)
    this.commits.set(tabId, (this.commits.get(tabId) ?? 0) + 1)
  }

  /** Creates the page view for a tab if it does not exist yet. */
  ensureView(tabId: string, child?: WebContents, owner?: BaseWindow): WebContentsView {
    const existing = this.views.get(tabId)
    const existingWc = existing?.webContents as WebContents | undefined
    if (existing && existingWc && !existingWc.isDestroyed()) return existing
    const tab = this.get(tabId)
    if (!tab) throw new Error(`Unknown tab ${tabId}`)

    const ses = this.sessionFor(tab)
    const view = new WebContentsView({ ...(child ? { webContents: child } : {}), webPreferences: pagePreferences(ses, tab.url) })
    const wc = view.webContents
    registerPageView(wc)
    const darkStart = nativeTheme.shouldUseDarkColors && /^https?:/i.test(tab.url)
    setViewBackground(view, darkStart ? '#000000' : '#ffffff')
    // The initial surface is dark in dark mode, but unstyled HTML needs its normal white canvas.
    if (darkStart) wc.once('did-navigate', () => setViewBackground(view, '#ffffff'))
    this.views.set(tabId, view)
    this.byWebContents.set(wc.id, tabId)
    if (child) {
      // A page can close a script-opened tab itself. Browser-initiated closes remove the view first.
      wc.once('destroyed', () => {
        if (quitting || this.closing.has(wc) || this.views.get(tabId) !== view) return
        queueMicrotask(() => {
          const current = this.get(tabId)
          if (quitting || this.views.has(tabId) || !current || current.failure) return
          const win = windows.forTab(tabId)
          if (win?.state?.peekTabId === tabId) win.closeOverlay()
          else this.closeTab(tabId)
        })
      })
    }
    this.wire(tabId, view)

    const win = owner ?? (windows.forTab(tabId) ?? windows.focused())?.win
    if (win) syncExtensionTab(wc, win)

    applySiteSound(wc, wc.getURL() || tab.url)
    this.patch(tabId, { live: true, webContentsId: wc.id, crashed: false, failure: undefined, asleep: false, uncommitted: child?.opener ? true : undefined })
    setupBluetoothChooser(wc)
    wc.setVisualZoomLevelLimits(1, 3).catch(() => undefined)
    // Chromium owns the child's pending navigation, including any POST body and opener.
    if (child) return view
    const url = tab.url && tab.url !== 'about:blank' ? tab.url : 'about:blank'
    const slept = this.sleptHistory.get(tabId)
    this.sleptHistory.delete(tabId)
    const load = (): void => {
      if (slept?.profileId === tab.profileId && slept.entries.length) {
        if (slept.scroll) {
          const { x, y } = slept.scroll
          const commit = (this.commits.get(tabId) ?? 0) + 1
          wc.once('did-finish-load', () => {
            if (this.views.get(tabId) === view && this.commits.get(tabId) === commit && wc.getURL() === url) wc.send('openarc-restore-scroll', url, x, y)
          })
        }
        wc.navigationHistory.restore({ entries: slept.entries, index: slept.index }).catch(error => {
          if (wc.isDestroyed() || this.views.get(tabId) !== view || wc.isLoading() || wc.getURL() || error?.code === 'ERR_ABORTED') return
          wc.loadURL(internalUrlFor(url)).catch(() => undefined)
        })
      } else wc.loadURL(internalUrlFor(url)).catch(() => undefined)
    }
    this.navigateWhenReady(tabId, wc, load, url, true)
    return view
  }

  private clearViewState(tabId: string): void {
    this.stopWaiting(tabId)
    pip.resetTab(tabId)
    this.mediaProbes.delete(tabId)
    this.mediaTargets.delete(tabId)
    this.themeCssKeys.delete(tabId)
    this.clearLiveState(tabId)
    this.blockedPopups.delete(tabId)
    this.failedLoads.delete(tabId)
  }

  private clearTabState(tabId: string): void {
    this.clearViewState(tabId)
    this.sleptHistory.delete(tabId)
    this.lastAudibleAt.delete(tabId)
    this.commits.delete(tabId)
    this.keepAwake.delete(tabId)
    this.returnSources.delete(tabId)
    for (const [child, source] of this.returnSources) {
      if (source !== tabId) continue
      this.returnSources.delete(child)
      this.syncBack(child)
    }
  }

  /** Undo and redo can remove a sleeping tab without ever creating another view. */
  pruneDetachedState(): void {
    for (const [id, history] of this.sleptHistory) {
      if (history.profileId !== this.get(id)?.profileId) this.resetSession(id)
    }
    for (const records of [this.returnSources, this.sleptHistory, this.lastAudibleAt, this.commits, this.keepAwake]) {
      for (const id of records.keys()) if (!this.get(id) && !this.views.has(id)) this.clearTabState(id)
    }
  }

  destroyView(tabId: string, keepStorage = false): void {
    const view = this.views.get(tabId)
    if (!view) return
    const live = this.liveStates.get(tabId)
    this.views.delete(tabId)
    this.clearViewState(tabId)
    windows.detachView(view)
    const wc = view.webContents as WebContents | undefined
    if (wc && !wc.isDestroyed()) {
      this.byWebContents.delete(wc.id)
      extensionsFor(wc.session)?.removeTab(wc)
      if (keepStorage && !quitting && !live?.capturing && !live?.sharing && !live?.device && !wc.isBeingCaptured()) {
        wc.setAudioMuted(true)
        const children = popupDescendants(wc)
        closeAfterStorageCheck(wc, children, () => {
          for (const page of children) if (!page.isDestroyed()) BrowserWindow.fromWebContents(page)?.destroy()
          if (!wc.isDestroyed()) wc.close()
        })
      } else wc.close()
    }
    if (!quitting) this.patch(tabId, { live: false, loading: false, crashed: false, failure: undefined, uncommitted: undefined, devErrors: undefined, audible: false, siteMuted: false, webContentsId: null, media: null, recording: null, translate: undefined })
  }

  /** The page's webContents went away on its own (window closed, app quitting, crash teardown). */
  private onContentsDestroyed(tabId: string, view: WebContentsView, wc: WebContents): void {
    // destroyView already retired this page. Its late close must not clear an Exit Page card.
    if (this.views.get(tabId) !== view) return
    const tab = this.get(tabId)
    const interrupted = !quitting && !this.closing.has(wc) && !!(tab?.failure || this.waiting.has(tabId))
    const failure = interrupted && tab?.crashed ? tab.failure : undefined
    if (interrupted && tab) this.keepFailedHistory(tab, wc)
    this.views.delete(tabId)
    this.clearViewState(tabId)
    windows.detachView(view)
    if (quitting) return
    this.patch(tabId, { live: false, loading: false, crashed: !!failure, failure, uncommitted: undefined, devErrors: undefined, audible: false, siteMuted: false, webContentsId: null, media: null, recording: null, translate: undefined })
    if (interrupted && !failure) this.pageFailed(tabId, 'abnormal-exit')
  }

  private wire(tabId: string, view: WebContentsView): void {
    const wc = view.webContents
    const wcId = wc.id
    wc.once('destroyed', () => {
      this.finishFirstPaint(wc)
      cancelPasskeyRequests(wc)
      cancelDeviceChoosers(wc)
      this.byWebContents.delete(wcId)
      this.onContentsDestroyed(tabId, view, wc)
    })
    // A profile move or reload can replace the view while the old page is still closing.
    const ownsTab = (): boolean => this.views.get(tabId) === view
    onPageIpc(wc, 'openarc-file-drop', (event, paths: unknown) => {
      if (!ownsTab() || event.senderFrame !== wc.mainFrame || !windows.forTab(tabId)?.canPromptFor(tabId)) return
      recordDroppedFiles(wc, paths)
    })
    onPageIpc(wc, 'openarc-local-storage', (event, stored: boolean, sampledAt: number) => {
      const frame = event.senderFrame
      if (!ownsTab() || !frame || frame.isDestroyed() || frame.frameTreeNodeId !== wc.mainFrame.frameTreeNodeId || typeof stored !== 'boolean') return
      noteLocalStorage(wc, frame.origin, stored, sampledAt)
    })
    onPageIpc(wc, 'openarc-hidden-scroll', (event, x: number, y: number) => {
      if (!ownsTab() || event.senderFrame !== wc.mainFrame || !Number.isFinite(x) || !Number.isFinite(y)) return
      if (x || y) this.hiddenScroll.set(wc, { x, y, at: Date.now(), commit: this.commits.get(tabId) })
      else this.hiddenScroll.delete(wc)
    })
    const events: NodeJS.EventEmitter = wc
    const onCurrent: typeof wc.on = <Args extends unknown[]>(name: string, handle: (...args: Args) => void) => {
      events.on(name, (...args: Args) => {
        if (ownsTab()) handle(...args)
      })
      return wc
    }
    const sync = (): void => {
      if (!ownsTab() || wc.isDestroyed()) return
      const nav = wc.navigationHistory
      this.patch(tabId, { canGoBack: this.canGoBack(tabId), canGoForward: nav.canGoForward() })
    }

    const revealPeekChild = (): void => this.revealPeekChild(tabId, wc)

    onCurrent('did-start-loading', () => this.patch(tabId, { loading: true }))
    onCurrent('did-stop-loading', () => {
      this.littleNavigations.delete(wc)
      this.patch(tabId, { loading: false })
      store.flush()
      sync()
    })
    let httpStatus = 0
    onCurrent('dom-ready', () => {
      mark('first-tab-dom-ready')
      this.syncThemeData(tabId)
      // Chromium won't reload the answer to a form without Chrome's confirmation, which Electron lacks.
      if (httpStatus >= 400) void showHttpErrorPage(wc, httpStatus, canSaveDocument(wc, wc.getURL())).then(shown => { if (shown && ownsTab()) this.failedLoads.add(tabId) })
      httpStatus = 0
    })
    onCurrent('page-title-updated', (_e, title) => {
      const tab = this.get(tabId)
      this.patch(tabId, { title }, true)
      if (tab && !privatePage && !this.failedLoads.has(tabId)) profileHistory(tab.profileId).updateVisit(wc.getURL(), { title })
    })
    const privatePage = !wc.session.isPersistent()
    let iconToken = 0
    let iconSource: string | null | undefined
    if (privatePage) {
      // A renderer can disappear before a network image decodes. A one-way
      // request leaves no pending Electron frame invocation retaining the page.
      onPageIpc(wc, 'openarc-private-icon', (event, token: number, icon: unknown) => {
        if (!ownsTab() || token !== iconToken || event.senderFrame !== wc.mainFrame || this.failedLoads.has(tabId)) return
        const favicon = typeof icon === 'string' && icon.length <= 8192 && icon.startsWith('data:image/png;base64,') ? icon : null
        this.patch(tabId, { favicon })
      })
      onPageIpc(wc, 'openarc-private-artwork', (event, id: string, png: unknown) => {
        const target = this.mediaTargets.get(tabId)
        const frame = event.senderFrame
        const media = this.get(tabId)?.media
        if (!ownsTab() || !target?.artwork?.requested || target.artwork.id !== id || !media || media.artworkRequest !== id) return
        if (!frame || frame.isDestroyed() || frame.detached || frame.frameToken !== target.frameToken) return
        target.artwork.png = typeof png === 'string' && png.length <= 32768 && png.startsWith('data:image/png;base64,') ? png : null
        this.patch(tabId, { media: { ...media, artworkRequest: undefined, artwork: target.artwork.png } })
      })
    }
    onCurrent('page-favicon-updated', (_e, favicons) => {
      if (this.failedLoads.has(tabId)) return
      // Each subsequent tab patch also serializes the icon for every browser window.
      const source = favicons[0]
      const favicon = source && source.length <= 131072 ? source : null
      if (privatePage) {
        if (iconSource === favicon) return
        iconToken++
        const icon = favicon ? URL.parse(favicon) : null
        if (!icon || icon.username || icon.password || !(/^https?:$/.test(icon.protocol) || /^data:image\//i.test(icon.href)) || !/^https?:\/\//.test(wc.getURL())) {
          iconSource = null
          this.patch(tabId, { favicon: null })
          return
        }
        iconSource = favicon
        wc.send('openarc-draw-icon', iconToken, favicon, wc.getURL())
        return
      }
      this.patch(tabId, { favicon }, true)
      const tab = this.get(tabId)
      if (tab) profileHistory(tab.profileId).updateVisit(wc.getURL(), { favicon })
    })
    // Downloads and 204 responses start a navigation but keep the current draft and capture alive.
    const clearDocumentActivity = (): void => {
      this.mediaProbes.delete(tabId)
      this.clearLiveState(tabId)
      this.mediaTargets.delete(tabId)
      const current = this.get(tabId)
      if (current?.recording || current?.media || current?.audible) this.patch(tabId, { recording: null, media: null, audible: false })
    }
    // Electron keeps isolated zoom across navigations. Restore the host policy only on a new document.
    const leavePdf = (): void => {
      if (this.pdfZoom.delete(wc)) wc.setZoomMode('default')
    }
    onCurrent('did-frame-navigate', (_event, url, _code, _status, main, processId, routingId) => {
      if (main) return
      if (this.frameCaptures.get(tabId)?.timer) this.pruneCaptures(tabId, processId, routingId)
      if (url !== pdfViewer) return
      const frame = wc.mainFrame.frames.find(f => f.processId === processId && f.routingId === routingId)
      if (!frame) return
      // An embedded PDF must leave the surrounding HTML page's zoom alone.
      void wc.executeJavaScriptInIsolatedWorld(1001, [{ code: 'document.contentType === "application/pdf"' }]).then(isPdf => {
        if (!isPdf || !ownsTab() || wc.isDestroyed() || !wc.mainFrame.frames.includes(frame) || frame.url !== pdfViewer) return
        void installPdfText(frame).then(() => installPdfDrive(wc, frame)).catch(() => undefined)
        const zoom = defaultZoom()
        wc.setZoomMode('isolated')
        this.pdfZoom.add(wc)
        wc.setZoomFactor(zoom)
        this.patch(tabId, { zoom })
      }).catch(() => undefined)
    })
    onCurrent('did-navigate', (_e, url, code) => {
      httpStatus = code
      this.littleNavigations.delete(wc)
      leavePdf()
      this.stopWaiting(tabId)
      this.failedHistory.delete(wc)
      iconToken++
      iconSource = undefined
      revealPeekChild()
      this.downloadOpeners.delete(wc)
      if (this.failedLoads.delete(tabId)) clearErrorPage(wc)
      clearDocumentActivity()
      applySiteSound(wc, url)
      mark('first-tab-committed')
      if (isSignInUrl(url) && url.includes('/signin/rejected')) clearSignInRejection(wc.session)
      const tab = this.get(tabId)
      this.committed(tabId)
      if (tab && tab.url !== url) this.lastCrash.delete(tab)
      const recovering = !!tab?.failure
      this.patch(tabId, { url, uncommitted: undefined, crashed: false, failure: undefined, devErrors: undefined, certError: hasCertificateException(wc.session, url), favicon: sameOrigin(tab?.url, url) ? tab?.favicon ?? null : null }, true)
      if (recovering) this.recoveryWindow(tabId)?.restorePageView(tabId)
      // Navigation events give a view-source: page's inner URL; Chrome shows and names the tab by the full one.
      if (wc.getURL().startsWith('view-source:')) this.patch(tabId, { url: wc.getURL(), title: wc.getURL() }, true)
      const zoom = siteZoomFor(url, wc.session)
      if (Math.abs(wc.getZoomFactor() - zoom) > 0.001) wc.setZoomFactor(zoom)
      if (tab?.zoom !== zoom) this.patch(tabId, { zoom }, true)
      store.flush()
      if (!ownsTab()) return
      sync()
      if (tab && !privatePage) profileHistory(tab.profileId).recordVisit(url, wc.getTitle(), null)
      windows.forTab(tabId)?.onTabNavigated(tabId)
    })
    onCurrent('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (!isMainFrame) return
      this.committed(tabId)
      this.patch(tabId, { url, uncommitted: undefined }, true)
      store.flush()
      if (!ownsTab()) return
      sync()
      const tab = this.get(tabId)
      if (tab && !privatePage) profileHistory(tab.profileId).recordVisit(url, wc.getTitle(), tab.favicon)
      if (tab?.canGoBack || tab?.canGoForward) windows.forTab(tabId)?.prepareHistorySwipe()
    })
    onCurrent('audio-state-changed', (e) => {
      this.lastAudibleAt.set(tabId, Date.now())
      this.patch(tabId, { audible: e.audible })
      if (e.audible) this.refreshMedia(tabId)
    })
    onCurrent('media-started-playing', () => {
      this.mediaTargets.delete(tabId)
      void this.refreshMedia(tabId)
    })
    onCurrent('media-paused', () => this.refreshMedia(tabId))
    onCurrent('unresponsive', () => this.pageStalled(tabId, wc))
    onCurrent('responsive', () => {
      this.stopWaiting(tabId)
      if (!this.get(tabId)?.crashed) this.failedHistory.delete(wc)
      if (this.get(tabId)?.failure?.kind === 'unresponsive') this.resumePage(tabId)
    })
    onCurrent('render-process-gone', (_e, details) => {
      this.stopWaiting(tabId)
      cancelPasskeyRequests(wc)
      cancelDeviceChoosers(wc)
      windows.forTab(tabId)?.setHtmlFullscreen(tabId, false)
      pip.resetTab(tabId, true)
      this.finishFirstPaint(wc)
      clearDocumentActivity()
      if (details.reason === 'clean-exit' || quitting) return
      revealPeekChild()
      this.pageFailed(tabId, details.reason === 'memory-eviction' ? 'oom' : details.reason, details.exitCode)
    })
    onCurrent('update-target-url', (_e, url) => windows.forTab(tabId)?.showStatus(url, tabId))
    onCurrent('found-in-page', (_e, result) => {
      windows.forTab(tabId)?.findResult(tabId, result)
    })
    onCurrent('zoom-changed', (_e, direction) => this.zoom(tabId, direction === 'in' ? 0.1 : -0.1))
    onCurrent('enter-html-full-screen', () => windows.forTab(tabId)?.setHtmlFullscreen(tabId, true))
    onCurrent('leave-html-full-screen', () => windows.forTab(tabId)?.setHtmlFullscreen(tabId, false))
    onCurrent('focus', () => {
      // A borrowed call view is visible in its panel. A fullscreen sibling is attached but hidden.
      const owner = windows.forTab(tabId)
      if (owner?.isShowing(tabId) && view.getVisible()) owner.onPaneFocused(tabId)
    })
    onCurrent('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame || wc.isCrashed() || !showErrorPage(wc, code, description, url, canRetryDocument(wc, url))) return
      revealPeekChild()
      leavePdf()
      clearDocumentActivity()
      this.failedLoads.add(tabId)
      this.stopWaiting(tabId)
      this.failedHistory.delete(wc)
      const recovering = !!this.get(tabId)?.failure
      this.patch(tabId, { url, uncommitted: undefined, crashed: false, failure: undefined, loading: false, devErrors: undefined, certError: url.startsWith('https:'), favicon: null }, true)
      if (recovering) this.recoveryWindow(tabId)?.restorePageView(tabId)
      sync()
    })
    onCurrent('console-message', (event) => {
      if (event.message === 'openarc-pdf-save-to-drive' && this.pdfZoom.has(wc) && windows.forTab(tabId)?.focusedTabId() === tabId) {
        void handlePdfDrive(wc, event.frame)
        return
      }
      if (
        this.failedLoads.has(tabId) &&
        handleErrorPageMessage(wc, event.message, {
          reload: () => this.reload(tabId),
          back: () => this.canGoBack(tabId) ? this.back(tabId) : this.requestClose(tabId),
          learnMore: (url) => windows.forTab(tabId)?.newTab({ url, afterTabId: tabId }),
          viewCertificate: () => {
            const win = windows.forTab(tabId)
            if (win && (win.focusedTabId() === tabId || win.state.peekTabId === tabId)) showSiteCertificate(win, tabId)
          },
          wifiSignIn: () => {
            const win = windows.forTab(tabId)
            if (!win || win.focusedTabId() !== tabId && win.state.peekTabId !== tabId) return
            const id = win.newTab({ afterTabId: tabId, linkSource: tabId })
            if (!id) return
            const page = this.ensureView(id, undefined, win.win).webContents
            this.navigateWhenReady(id, page, () => openWifiSignIn(page), WIFI_CHECK_URL)
          }
        })
      )
        return
      if (event.level !== 'error') return
      const tab = this.get(tabId)
      if (!tab || tab.webContentsId !== wcId) return
      const overrides = tab.windowScope !== null ? store.state.windows[tab.windowScope]?.privateDevMode : undefined
      if (isDevModeSite(wc.getURL(), store.state.settings, overrides)) this.patch(tabId, { devErrors: (tab.devErrors ?? 0) + 1 })
    })
    watchShortcuts(wc, true)
    onCurrent('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.key !== 'Escape' || input.isComposing) return
      if (windows.forTab(tabId)?.handlePageEscape(tabId, input.isAutoRepeat)) event.preventDefault()
    })
    onCurrent('will-prevent-unload', (event) => {
      const owner = windows.forTab(tabId)
      const closing = this.closing.get(wc)
      // Leave a background page's draft in place. Only an explicit close can ask on its behalf.
      if (owner && !owner.win.isDestroyed() && (closing || owner.canPromptFor(tabId)) && confirmLeave(owner.win, !!closing && !closing.window)) event.preventDefault()
      else if (wc.getURL()) this.patch(tabId, { url: wc.getURL(), loading: false }, true)
    })
    const checkOutgoingStorage = (url: string): void => {
      // executeJavaScriptInIsolatedWorld waits for the incoming page while navigation is active.
      const frame = wc.mainFrame
      if (!frame.detached && /^https?:\/\//.test(frame.origin) && frame.origin !== URL.parse(url)?.origin) frame.send('openarc-check-local-storage', frame.origin)
    }
    const trackLittleNavigation = (url: string): void => {
      const scope = this.get(tabId)?.windowScope
      if (scope != null && store.state.windows[scope]?.kind === 'little') this.littleNavigations.set(wc, url)
    }
    onCurrent('will-redirect', event => {
      if (!event.isMainFrame) return
      trackLittleNavigation(event.url)
      checkOutgoingStorage(event.url)
    })
    onCurrent('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return
      trackLittleNavigation(details.url)
      this.peekLinks.delete(wc)
      checkOutgoingStorage(details.url)
      void inspectFrameStorage(wc).catch(() => undefined)
      this.pendingNavigations.delete(wc)
      pip.resetTab(tabId)
      this.finishFirstPaint(wc)
      cancelPasskeyRequests(wc)
      cancelDeviceChoosers(wc)
      this.blockedPopups.delete(tabId)
    })

    onCurrent('context-menu', (_e, params) => showContextMenu(tabId, wc, params))

    setupWebPrompt(wc, () => {
      const tab = this.get(tabId)
      if (!ownsTab() || !tab || tab.failure || tab.crashed) return
      revealPeekChild()
      const win = windows.forTab(tabId)
      if (!win || win.isSharedPreview(tabId)) return
      if (win.state?.peekTabId || win.isShowing(tabId)) return win.canPromptFor(tabId) ? win.win : undefined
      // A new foreground tab can receive an HTTP challenge before its first layout.
      return win.shownTabIds().includes(tabId) ? win.win : undefined
    }, () => windows.forTab(tabId)?.win)
    const consumeActivation = popupActivation(wc)
    let pendingLink: { url: string; expires: number } | undefined
    onPageIpc(wc, 'openarc-link-gesture', (event, url) => {
      if (event.senderFrame === wc.mainFrame && typeof url === 'string' && url.length <= 32768 && store.state.settings.linkRouting?.routes.length) {
        pendingLink = { url, expires: Date.now() + 500 }
      }
    })
    wc.on('did-navigate', () => { pendingLink = undefined })
    watchChildWindows(wc, wc.session.isPersistent() ? undefined : this.get(tabId)?.windowScope ?? undefined)
    wc.setWindowOpenHandler((details) => {
      const link = pendingLink
      pendingLink = undefined
      if (!ownsTab()) return { action: 'deny' }
      const win = windows.forTab(tabId)
      const tab = this.get(tabId)
      if (!win || !tab) return { action: 'deny' }
      const { url, disposition } = details
      if (url.startsWith('openarc:')) return { action: 'deny' }
      if (pip.isDocumentRequest(details.features)) {
        const target = URL.parse(url)
        const source = URL.parse(wc.getURL())
        if (!target || target.protocol !== 'blob:' || !source || !/^https?:$/.test(source.protocol) || target.origin !== source.origin) return { action: 'deny' }
        // The page's call window (document picture in picture): needs a click, or the pop-out OpenArc itself asked for.
        if (!consumeActivation() && !pip.documentRequested(tabId)) return { action: 'deny' }
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: { session: wc.session, preload: preloadPath('document-pip'), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false }
          },
          createWindow: (options) => pip.createDocumentWindow(tabId, options, details.features, url)
        }
      }
      const activated = consumeActivation()
      if (!activated && !popupsAllowed(wc.getURL(), wc.session)) {
        this.blockedPopups.add(tabId)
        win.toast('Pop-up blocked')
        return { action: 'deny' }
      }

      if (isExternalDestination(url)) {
        const destination = webProtocolsFor(wc.session)?.destination(url)
        if (!destination) return { action: 'allow', createWindow: externalChild }
        // Keep the requested tab disposition without exposing the raw link to a child.
        if (win.state.profileId === tab.profileId && win.isShowing(tabId) && !win.win.isMinimized() && win.win.isVisible() && /^https?:\/\//.test(wc.mainFrame.origin)) {
          const background = disposition === 'background-tab'
          win.newTab({ url: destination, afterTabId: tabId, linkSource: tabId, background, notify: background })
        }
        return { action: 'deny' }
      }

      // Real popups (OAuth, payment flows) keep their opener.
      if (disposition === 'new-window' && details.features) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: popupOptions(win.win, details.features, wc.session)
        }
      }

      const background = disposition === 'background-tab'
      // Redirect only direct link gestures. POSTs and scripted windows need their original opener.
      if (activated && link?.url === url && link.expires >= Date.now() && (disposition === 'foreground-tab' || disposition === 'background-tab') && !details.postBody && !details.features &&
          (!details.frameName || details.frameName === '_blank') && win.isShowing(tabId) && win.state.profileId === tab.profileId) {
        const fromPeek = !background && win.state.peekTabId === tabId
        const routed = win.routeLink(url, { background, fromPeek })
        if (routed) {
          // Keep Peek alive for attachments and reveal only the latest committed document.
          const target = routed.deferred
          const child = target && this.view(routed.tabId)?.webContents
          if (target && child) {
            const destination = target === win ? undefined : { windowId: target.id, focusedTabId: target.focusedTabId(), spaceRevision: target.state.spaceRevision }
            this.peekLinks.set(wc, { childId: child.id, parent: win.activeTabId(), destination })
            this.downloadOpeners.set(child, { tabId, wcId, commit: this.commits.get(tabId) })
          }
          return { action: 'deny' }
        }
      }
      const fromSaved = tab.location !== 'today' && tab.windowScope === null
      const peek = fromSaved && store.state.settings.peekEnabled && disposition === 'foreground-tab' && /^https?:/i.test(url) && registrableDomain(url) !== registrableDomain(tab.url)
      const target = win.kind === 'little' ? windows.mainForLittleLink(tab.profileId, background) : win
      if (!target || target.state.profileId !== tab.profileId ||
          (target.kind === 'main' && store.state.spaces.some(sp => sp.id === target.state.activeSpaceId && sp.draft))) {
        // A draft can return to a different profile. Never transfer the opener's session.
        return { action: 'allow', overrideBrowserWindowOptions: popupOptions(win.win, details.features, wc.session) }
      }
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: pagePreferences(wc.session, url) },
        createWindow: (options) => {
          // Electron supplies an existing WebContents here, as for document PiP.
          const { webContents: child } = options as Electron.BrowserWindowConstructorOptions & { webContents: WebContents }
          const fromPeek = !background && target === win && win.state.peekTabId === tabId
          if (fromPeek) this.peekLinks.set(wc, { childId: child.id, parent: win.activeTabId() })
          this.downloadOpeners.set(child, { tabId, wcId, commit: this.commits.get(tabId) })
          if (peek) target.openPeek(url, child)
          else {
            const created = target.newTab({ url, child, background: background || fromPeek, afterTabId: tabId, linkSource: tabId, notify: background })
            if (fromPeek && !/^https?:/i.test(url)) setImmediate(() => this.revealPeekChild(created, child))
            if (target !== win && !background) target.reveal('tab')
            for (const tell of this.onOpenedFrom) tell(tabId, created, url)
          }
          return child
        }
      }
    })
  }

  async refreshMedia(tabId: string, retry = true): Promise<void> {
    const view = this.views.get(tabId)
    if (!view || !view.webContents || view.webContents.isDestroyed()) return
    // One page can start many players at once. Run at most one frame scan and one follow-up.
    const running = this.mediaProbes.get(tabId)
    if (running) {
      running.again = true
      return
    }
    const scan = { again: false }
    this.mediaProbes.set(tabId, scan)
    try {
      const previous = this.mediaTargets.get(tabId)
      let best: Awaited<ReturnType<typeof readPlayback>> = null
      let token = ''
      let score = -1
      for (const frame of view.webContents.mainFrame.framesInSubtree) {
        const info = await readPlayback(frame)
        if (this.mediaProbes.get(tabId) !== scan) return
        if (!info || frame.isDestroyed() || frame.detached) continue
        // A paused video or a muted teaser must not displace an embedded audio player.
        const rank = (info.playing ? info.silent ? 4 : 8 : 0) + (frame.frameToken === previous?.frameToken ? 2 : 0) + (info.hasVideo ? 1 : 0)
        if (rank <= score) continue
        score = rank
        best = info
        token = frame.frameToken
        if (best.playing && !best.silent && best.hasVideo) break
      }
      if (!best) {
        this.mediaTargets.delete(tabId)
        this.patch(tabId, { media: null })
        return
      }
      const target = previous?.frameToken === token ? previous : { frameToken: token, resume: false, dismissed: false }
      this.mediaTargets.set(tabId, target)
      const { pending, ended, silent: _silent, ...media } = best
      if (!view.webContents.session.isPersistent()) preparePrivateArtwork(target, media)
      if (ended) target.resume = false
      this.patch(tabId, { media: target.dismissed ? null : { ...media, resume: target.resume } })
      if (retry && pending && !scan.again) setTimeout(() => {
        if (this.mediaTargets.get(tabId) === target) void this.refreshMedia(tabId, false)
      }, 500)
    } catch {
      /* page may be navigating */
    } finally {
      if (this.mediaProbes.get(tabId) === scan) {
        this.mediaProbes.delete(tabId)
        if (scan.again) void this.refreshMedia(tabId)
      }
    }
  }

  async mediaCommand(tabId: string, command: ActionPayload<'tab.media'>['command']): Promise<void> {
    if (command === 'pip') return pip.toggle(tabId)
    const view = this.views.get(tabId)
    const target = this.mediaTargets.get(tabId)
    if (!view || view.webContents.isDestroyed() || !target) return
    const frame = view.webContents.mainFrame.framesInSubtree.find(f => f.frameToken === target.frameToken)
    if (!frame || frame.detached) return this.refreshMedia(tabId)
    if (typeof command === 'object') {
      const art = target.artwork
      if (!art || art.id !== command?.artwork || art.requested || target.dismissed || !/^https?:\/\//.test(frame.url)) return
      art.requested = true
      frame.send('openarc-draw-artwork', art.id, art.source, frame.url)
      return
    }
    const playing = this.get(tabId)?.media?.playing
    const action = command === 'dismiss' ? 'pause' : command === 'toggle' ? playing ? 'pause' : 'play' : command
    target.dismissed = command === 'dismiss'
    if (action === 'pause' || action === 'play') target.resume = action === 'pause' && !target.dismissed
    if (target.dismissed) this.patch(tabId, { media: null })
    if (action !== 'pause' || playing) await controlPlayback(frame, action)
    setTimeout(() => {
      if (this.mediaTargets.get(tabId) === target) void this.refreshMedia(tabId)
    }, 150)
  }

  navigate(tabId: string, input: string): void {
    this.navigateUrl(tabId, internalUrlFor(normalizeInput(input, store.state.settings.searchEngine)), true)
  }

  navigateUrl(tabId: string, url: string, userInitiated = false): void {
    const view = this.views.get(tabId)
    // A download, Stop or a 204 keeps the old document. Live views publish the URL on commit.
    if (view) {
      const wc = view.webContents
      const load = (): void => {
        if (userInitiated) permitExternalLaunch(wc)
        void wc.loadURL(url).catch(() => undefined)
      }
      this.navigateWhenReady(tabId, wc, load, url)
    } else {
      this.patch(tabId, { url }, true)
      const slept = this.sleptHistory.get(tabId)
      if (slept) {
        // Restore directly at the requested URL, keeping Back and dropping the old forward branch.
        slept.entries.splice(slept.index + 1, Infinity, { url, title: '' })
        slept.index = slept.entries.length - 1
        delete slept.scroll
      }
      this.ensureView(tabId)
    }
  }

  linkFrom(tabId: string, sourceId: string): void {
    this.returnSources.set(tabId, sourceId)
    this.syncBack(tabId)
  }

  // A target=_blank response may be an attachment. Keep Peek and its download
  // permissions alive until there is a document, an error page or a prompt to show.
  private revealPeekChild(tabId: string, child: WebContents): void {
    const opener = this.downloadOpeners.get(child)
    if (!opener || child.isDestroyed() || this.view(tabId)?.webContents !== child) return
    const source = this.view(opener.tabId)?.webContents
    if (!source || source.isDestroyed() || source.id !== opener.wcId) return
    const latest = this.peekLinks.get(source)
    if (latest?.childId !== child.id) return
    this.peekLinks.delete(source)
    const win = windows.forTab(opener.tabId)
    if (!win || win.state?.peekTabId !== opener.tabId || win.overlayKind() !== 'peek' || !win.canPromptFor(opener.tabId)) return
    if (win.activeTabId() !== latest.parent || this.commits.get(opener.tabId) !== opener.commit || windows.isTabVisible(tabId)) return
    // A Little OpenArc preview cannot select another profile's tab. Keep the
    // original destination only while its selection is still undisturbed.
    const { destination } = latest
    if (destination) {
      const target = windows.byId(destination.windowId)
      if (!target?.state || target.win.isDestroyed() || target.state.peekTabId || target.overlayKind() ||
          target.state.spaceRevision !== destination.spaceRevision || target.focusedTabId() !== destination.focusedTabId) return
      target.activateTab(tabId)
      if (target.activeTabId() === tabId) {
        win.closeOverlay(true)
        target.reveal('tab')
      }
      return
    }
    // A scripted popup may still need its opener for a message or a close request.
    if (child.opener) {
      win.expandPeek('preserve')
      this.linkFrom(tabId, opener.tabId)
    }
    win.activateTab(tabId)
    if (win.activeTabId() === tabId && win.state.peekTabId === opener.tabId) win.closeOverlay(true)
  }

  // A target=_blank attachment can report the new, uncommitted child as its source, even with noopener.
  downloadOpener(wc: WebContents): WebContents | undefined {
    const opened = this.downloadOpeners.get(wc)
    if (!opened || wc.isDestroyed() || wc.getURL() || this.commits.get(opened.tabId) !== opened.commit) return
    const source = this.view(opened.tabId)?.webContents
    if (source && !source.isDestroyed() && source.id === opened.wcId && source.session === wc.session) return source
  }

  // Only discard the uncommitted shell of a fresh download. Restored, pinned, and existing pages
  // must survive a download, and archiving the shell would replay the transfer on Reopen.
  finishDownloadTab(wc: WebContents, item: Electron.DownloadItem, blocked: boolean): void {
    if (wc.isDestroyed() || wc.getURL()) return
    const tab = this.tabForWebContents(wc)
    if (!tab || (!this.freshTabs.has(tab) && !this.downloadOpeners.has(wc))) return
    const url = URL.parse(tab.url)?.href.split('#')[0]
    if (!url || !/^(https?|file):/.test(url) || item.getURLChain()[0]?.split('#')[0] !== url) return
    const finish = (): void => {
      item.off('updated', finish)
      item.off('done', finish)
      setImmediate(() => {
        // Chromium counts the initial empty placeholder in length(), but it has no committed entries.
        if (quitting || wc.isDestroyed() || wc.getURL() || wc.isLoadingMainFrame() || wc.navigationHistory.getAllEntries().length) return
        if (this.tabForWebContents(wc) !== tab || tab.location !== 'today' || tab.splitId || tab.customTitle || tab.savedUrl || this.commits.has(tab.id)) return
        const win = windows.forTab(tab.id)
        if (win?.state?.peekTabId === tab.id) return win.closeOverlay(true)
        // Removing the only tab would also close a private or Little window.
        if (tab.windowScope !== null && !Object.values(store.state.tabs).some(t => t !== tab && t.windowScope === tab.windowScope)) {
          this.patch(tab.id, { url: 'about:blank', title: 'New Tab' })
          return
        }
        this.closeOne(tab.id, 'download', undefined, this.returnSource(tab.id))
      })
    }
    // Let Chromium finish choosing a destination before removing the source view.
    if (blocked) finish()
    else {
      item.once('updated', finish)
      item.once('done', finish)
    }
  }

  private returnSource(tabId: string): string | undefined {
    const sourceId = this.returnSources.get(tabId)
    if (!sourceId) return
    const child = this.get(tabId)
    const source = this.get(sourceId)
    if (!child || !source || source.profileId !== child.profileId || source.windowScope !== child.windowScope ||
      (source.location !== 'favorite' && source.spaceId !== child.spaceId)) {
      this.returnSources.delete(tabId)
      return
    }
    if (child.location !== 'today' || child.splitId) return
    const owner = windows.forTab(tabId)
    if (owner && !windows.shownElsewhere(owner, 'document').has(owner.pageId(sourceId))) return sourceId
  }

  canGoBack(tabId: string): boolean {
    const wc = this.view(tabId)?.webContents
    const nativeBack = wc && !wc.isDestroyed() ? wc.navigationHistory.canGoBack() : (this.sleptHistory.get(tabId)?.index ?? 0) > 0
    return nativeBack || !!this.returnSource(tabId)
  }

  private syncBack(tabId: string): void {
    this.patch(tabId, { canGoBack: this.canGoBack(tabId) })
  }

  refreshLinkHistory(): void {
    if (!this.returnSources.size) return
    for (const win of windows.all()) {
      for (const id of win.shownTabIds()) if (this.returnSources.has(id)) this.syncBack(id)
    }
  }

  private stepAfterExit(tabId: string, delta: -1 | 1): string | undefined {
    const tab = this.get(tabId)
    if (!tab?.crashed || this.views.has(tabId)) return
    const history = this.sleptHistory.get(tabId)
    if (history && history.profileId === tab.profileId) {
      const index = history.index + delta
      const entry = history.entries[index]
      if (entry) {
        history.index = index
        this.patch(tabId, { url: entry.url, title: entry.title, favicon: null })
        this.reload(tabId)
        return
      }
    }
    if (delta < 0) return this.returnSource(tabId)
  }

  back(tabId: string, options?: { owner: BrowserWindowController; canClose: () => boolean }): 'blocked' | void {
    const wc = this.view(tabId)?.webContents
    const live = wc && !wc.isDestroyed()
    if (live && wc.navigationHistory.canGoBack()) return this.navigateWhenReady(tabId, wc, () => {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
    })
    // Returning to an opener closes the entire sidebar row, including other windows' copies.
    const source = live ? this.returnSource(tabId) : this.stepAfterExit(tabId, -1)
    if (!source) return
    if (options && !options.canClose()) return 'blocked'
    void this.requestClose(tabId, 'closed', { returnTo: source, owner: options?.owner })
  }

  forward(tabId: string): void {
    const wc = this.view(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return void this.stepAfterExit(tabId, 1)
    if (!wc.navigationHistory.canGoForward()) return
    this.navigateWhenReady(tabId, wc, () => {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
    })
  }

  private stopWaiting(tabId: string): void {
    clearTimeout(this.waiting.get(tabId))
    this.waiting.delete(tabId)
  }

  private pageStalled(tabId: string, wc: WebContents): void {
    const tab = this.get(tabId)
    if (quitting || !tab || tab.failure || this.waiting.has(tabId) || wc.isDestroyed() || this.view(tabId)?.webContents !== wc) return
    this.pageFailed(tabId, 'unresponsive')
  }

  // A second teardown can destroy the navigation controller before the user chooses Reload.
  // Keep only the addresses and titles. Chromium PageState can include POST bodies and form data.
  private rememberFailedHistory(tab: Tab, wc: WebContents): void {
    if (wc.isDestroyed()) return
    try {
      const nav = wc.navigationHistory
      const index = nav.getActiveIndex()
      const length = nav.length()
      if (length < 2 || index < 0 || index >= length) return
      // Avoid materializing every entry's PageState at once on a low-memory exit.
      const entries: NavigationEntry[] = []
      for (let i = 0; i < length; i++) {
        const entry = nav.getEntryAtIndex(i)
        if (!entry || (i === index && entry.url !== tab.url)) return
        entries.push({ url: entry.url, title: entry.title })
      }
      this.failedHistory.set(wc, { profileId: tab.profileId, index, entries })
    } catch {
      // The controller can disappear during process teardown. Recovery must still be available.
    }
  }

  private keepFailedHistory(tab: Tab, wc: WebContents): void {
    const saved = this.failedHistory.get(wc)
    this.failedHistory.delete(wc)
    if (saved && saved.profileId === tab.profileId && saved.entries[saved.index]?.url === tab.url) this.sleptHistory.set(tab.id, saved)
  }

  private pageFailed(tabId: string, kind: PageFailure['kind'], code?: number): void {
    const tab = this.get(tabId)
    if (!tab) return
    const wc = this.view(tabId)?.webContents
    if (wc) this.rememberFailedHistory(tab, wc)
    const failure: PageFailure = { id: ++this.failureSequence, kind }
    const crashed = kind !== 'unresponsive'
    if (crashed) {
      const now = performance.now()
      failure.repeated = now - (this.lastCrash.get(tab) ?? -Infinity) < 10_000
      this.lastCrash.set(tab, now)
      if (Number.isInteger(code)) failure.code = code
    }
    this.patch(tabId, { crashed, failure, loading: false })
    for (const win of windows.all()) win.pageUnavailable(tabId)
  }

  private recoveryWindow(tabId: string): BrowserWindowController | null {
    // Failure detaches the page before recovery. Another window can show a different document of this row.
    return windows.pageOwner(tabId)
      ?? windows.all().find(w => !w.win.isDestroyed() && w.state && w.shownTabIds().includes(tabId) && !w.isSharedPreview(tabId))
      ?? windows.forTab(tabId)
  }

  private resumePage(tabId: string): void {
    const wc = this.view(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return
    this.patch(tabId, { failure: undefined, crashed: false, loading: wc.isLoadingMainFrame() })
    this.recoveryWindow(tabId)?.restorePageView(tabId)
  }

  recover({ tabId, failureId, action }: ActionPayload<'tab.recover'>): void {
    const tab = this.get(tabId)
    if (!tab?.failure || tab.failure.id !== failureId) return
    if (tab.crashed) {
      if (action === 'reload') this.reload(tabId)
      return
    }
    const wc = this.view(tabId)?.webContents
    if (!wc || wc.isDestroyed() || tab.webContentsId !== wc.id || tab.failure.kind !== 'unresponsive') return
    if (action === 'wait') {
      // Chromium normally sends responsive on the next input ACK. Only re-prompt if still blocked.
      this.waiting.set(tabId, setTimeout(() => {
        this.waiting.delete(tabId)
        this.pageStalled(tabId, wc)
      }, PAGE_WAIT_MS))
      this.resumePage(tabId)
    } else if (action === 'exit') {
      // A renderer can be shared with another tab or iframe. Retire only this WebContents.
      this.keepFailedHistory(tab, wc)
      this.destroyView(tabId)
      this.pageFailed(tabId, 'killed')
    }
  }

  reload(tabId: string, hard = false): void {
    const tab = this.get(tabId)
    const view = this.views.get(tabId)
    // A queued address can differ from the last committed URL that recreating the view would use.
    if (view && !tab?.crashed && this.pendingNavigations.has(view.webContents)) return
    if (!view || (!view.webContents.getURL() && (tab?.crashed || !view.webContents.isLoading()))) {
      if (!tab) return
      const owner = this.recoveryWindow(tabId)
      this.destroyView(tabId)
      this.ensureView(tabId, undefined, owner?.win)
      // Stopping the first load leaves the slot unchanged, so the shell won't send another layout.
      owner?.restorePageView(tabId)
      return
    }
    // A renderer exit leaves Chromium's navigation controller alive, including the forward stack.
    const failureId = tab?.failure?.id
    this.navigateWhenReady(tabId, view.webContents, () => {
      const current = this.get(tabId)
      if (!current || current.failure?.id !== failureId) return
      // A blocked renderer can ignore Reload. Keep Wait and Exit Page until it responds or commits.
      if (current.crashed) {
        this.stopWaiting(tabId)
        this.resumePage(tabId)
      }
      if (hard) view.webContents.reloadIgnoringCache()
      else view.webContents.reload()
    })
  }

  stop(tabId: string): void {
    const wc = this.views.get(tabId)?.webContents
    if (!wc) return
    if (this.pendingNavigations.delete(wc)) this.patch(tabId, { loading: false })
    wc.stop()
  }

  setMuted(tabId: string, muted: boolean): void {
    const wc = this.views.get(tabId)?.webContents
    if (wc && !wc.isDestroyed()) applySiteSound(wc, wc.getURL(), muted)
    this.patch(tabId, { muted }, true)
  }

  toggleMute(tabId: string): void {
    const tab = this.get(tabId)
    if (tab) this.setMuted(tabId, !tab.muted)
  }

  zoomLevels(ses: Session): ActionResult<'browser.zoomLevels'> {
    const entries = ses.isPersistent() ? Object.entries(zoomOwner(ses)?.siteZoom ?? {}) : Array.from(privateZoom.get(ses) ?? [])
    return entries
      .filter(([host, zoom]) => !!host && typeof zoom === 'number' && zoom >= 0.25 && zoom <= 5)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([host, zoom]) => ({ host, zoom }))
  }

  resetHostZoom(ses: Session, host: string): void {
    if (!host || typeof host !== 'string') return
    if (ses.isPersistent()) {
      const levels = zoomOwner(ses)?.siteZoom
      if (!levels || !Object.hasOwn(levels, host)) return
      store.update(() => { delete levels[host] })
    } else if (!privateZoom.get(ses)?.delete(host)) return
    this.syncZoom(ses, host)
  }

  resetSiteZoom(ses: Session): void {
    if (ses.isPersistent()) {
      const owner = zoomOwner(ses)
      if (owner) store.update(() => { owner.siteZoom = {} })
    } else privateZoom.delete(ses)
    this.syncZoom(ses)
  }

  syncZoom(ses?: Session, host?: string): void {
    for (const [id, view] of this.views) {
      const tab = this.get(id)
      const wc = view.webContents
      if (!tab || wc.isDestroyed() || this.pdfZoom.has(wc) || (ses && wc.session !== ses)) continue
      const url = wc.getURL() || tab.url
      if (ses && url.startsWith('openarc://browser-settings/')) wc.send('zoomLevelsChanged')
      if (host && zoomHost(url) !== host) continue
      const zoom = siteZoomFor(url, wc.session)
      if (Math.abs(wc.getZoomFactor() - zoom) > 0.001) wc.setZoomFactor(zoom)
      if (tab.zoom !== zoom) this.patch(id, { zoom }, true)
    }
  }

  /** Chrome remembers zoom per host within the current browser profile. */
  zoom(tabId: string, delta: number | 'reset' | { to: number }, quiet = false): void {
    const view = this.views.get(tabId)
    const tab = this.get(tabId)
    if (!view || !tab || view.webContents.isDestroyed()) return
    const fallback = defaultZoom()
    const next = delta === 'reset' ? fallback : typeof delta === 'number'
      ? stepZoom(view.webContents.getZoomFactor(), delta, fallback)
      : Math.min(5, Math.max(0.25, delta.to))
    if (!Number.isFinite(next)) return
    const host = this.pdfZoom.has(view.webContents) ? '' : zoomHost(view.webContents.getURL() || tab.url)
    const ses = view.webContents.session
    if (host && !ses.isPersistent()) {
      const levels = privateZoom.get(ses) ?? new Map<string, number>()
      privateZoom.set(ses, levels)
      if (next === fallback) levels.delete(host)
      else levels.set(host, next)
    } else if (host) {
      const owner = zoomOwner(ses)
      if (owner) store.update(() => {
        owner.siteZoom = { ...owner.siteZoom, [host]: next }
        if (Math.abs(next - fallback) < 0.001) delete owner.siteZoom[host]
      })
    }
    for (const [id, v] of this.views) {
      const t = this.get(id)
      if (!t || v.webContents.isDestroyed() || v.webContents.session !== ses) continue
      const url = v.webContents.getURL() || t.url
      if (host && url.startsWith('openarc://browser-settings/')) v.webContents.send('zoomLevelsChanged')
      if (id !== tabId && (!host || this.pdfZoom.has(v.webContents) || zoomHost(url) !== host)) continue
      if (Math.abs(v.webContents.getZoomFactor() - next) > 0.001) v.webContents.setZoomFactor(next)
      if (t.zoom !== next) this.patch(id, { zoom: next }, true)
    }
    if (!quiet) windows.forTab(tabId)?.toast(`${Math.round(next * 100)}%`)
  }

  copyUrl(tabId: string, markdown = false, owner = windows.forTab(tabId)): void {
    const tab = this.get(tabId)
    if (!tab?.url || !owner || (tab.windowScope !== null ? tab.windowScope !== owner.id : owner.kind !== 'main')) return
    const url = pageLink(shownUrl(tab))
    const title = tab.customTitle || (tab.title !== tab.url && tab.title) || url
    // Arc words both copies the same, with its Share button.
    void copyText(owner, markdown ? markdownLink(title, url) : url, 'Copied Current URL', url)
  }

  /** Copies a W3C Text Fragment quote link (#:~:text=...) for the active selection, matching Arc's Shared Quotes. */
  async copyQuote(tabId: string, providedText?: string): Promise<void> {
    const tab = this.get(tabId)
    const wc = this.views.get(tabId)?.webContents
    if (!tab || !wc || wc.isDestroyed() || !/^https?:/.test(shownUrl(tab))) return
    const url = tab.url
    const frame = wc.mainFrame
    const win = windows.forTab(tabId)
    let raw = providedText
    if (raw === undefined) {
      // Read the selection from an isolated world, never from page-overridable JavaScript.
      try {
        raw = await wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: 'document.activeElement?.matches("input, textarea") || document.activeElement?.isContentEditable ? "" : window.getSelection()?.toString()'
        }])
      } catch {
        return
      }
    }
    // Arc copies nothing without a selection.
    if (typeof raw !== 'string' || !raw.trim() || wc.isDestroyed() || wc.mainFrame !== frame || this.get(tabId)?.url !== url || win?.focusedTabId() !== tabId) return
    await copyText(win, highlightLink(url, raw, 'quote'), 'Copied URL as Quote')
  }

  private themeSpaceId(tab: Tab): string | undefined {
    const row = tab.sharedTabId ? this.get(tab.sharedTabId) : tab
    if (!row || row.profileId !== tab.profileId) return
    if (row.spaceId) return row.spaceId
    const owner = windows.pageOwner(tab.id)
    return favoriteSpaceId(row, owner?.kind === 'main' ? owner.state : undefined)
  }

  // A Favorite can follow a different Space without another dom-ready.
  refreshThemeSpace(tabId: string, activeSpaceId: string): void {
    const current = this.themeCssKeys.get(tabId)
    if (!current || current.spaceId === activeSpaceId) return
    const tab = this.get(tabId)
    if (tab && current.spaceId !== this.themeSpaceId(tab)) this.syncThemeData(tabId)
  }

  /** Exposes the active Space's palette as --arc-palette-* CSS variables to webpages when shareThemeData is enabled. */
  private syncThemeData(tabId: string): void {
    const view = this.views.get(tabId)
    const tab = this.get(tabId)
    if (!view || view.webContents.isDestroyed() || !tab) return
    const wc = view.webContents
    const prevKey = this.themeCssKeys.get(tabId)
    if (prevKey) {
      this.themeCssKeys.delete(tabId)
      if (prevKey.key) wc.removeInsertedCSS(prevKey.key).catch(() => {})
    }
    if (!store.state.settings.shareThemeData || !/^https?:/.test(tab.url)) return
    const incognito = !wc.session.isPersistent()
    const spaceId = incognito ? undefined : this.themeSpaceId(tab)
    const space = store.state.spaces.find((s) => s.id === spaceId && s.profileId === tab.profileId)
    const t = resolveTheme(space?.theme ?? DEFAULT_THEME, nativeTheme.shouldUseDarkColors, incognito)
    const css = `:root { --arc-palette-title: ${t.text}; --arc-palette-subtitle: ${t.textDim}; --arc-palette-foregroundPrimary: ${t.accent}; --arc-palette-foregroundSecondary: ${t.textDim}; --arc-palette-foregroundTertiary: ${t.textFaint}; --arc-palette-background: ${t.base}; --arc-palette-backgroundExtra: ${t.overlayBg}; --arc-palette-focus: ${t.accent}; --arc-palette-hover: ${t.hover}; --arc-palette-cutoutColor: ${t.accentText}; --arc-palette-maxContrastColor: ${t.dark ? '#ffffff' : '#000000'}; --arc-palette-minContrastColor: ${t.dark ? '#000000' : '#ffffff'}; }`
    // A second palette update may arrive before Chromium returns the first key.
    const pending: PagePalette = { spaceId }
    this.themeCssKeys.set(tabId, pending)
    wc.insertCSS(css)
      .then((key) => {
        if (this.themeCssKeys.get(tabId) === pending && store.state.settings.shareThemeData) pending.key = key
        else if (!wc.isDestroyed()) wc.removeInsertedCSS(key).catch(() => {})
      })
      .catch(() => {
        if (this.themeCssKeys.get(tabId) === pending) this.themeCssKeys.delete(tabId)
      })
  }

  syncAllThemeData(spaceId?: string): void {
    for (const tabId of this.views.keys()) {
      const tab = this.get(tabId)
      if (tab && (!spaceId || spaceId === this.themeSpaceId(tab))) this.syncThemeData(tabId)
    }
  }

  resetSession(tabId: string, keepStorage = false): void {
    this.destroyView(tabId, keepStorage)
    this.clearTabState(tabId)
    this.patch(tabId, { asleep: false, crashed: false, failure: undefined, canGoBack: false, canGoForward: false })
  }

  sidebarTarget(tab: Tab): () => boolean {
    const { id, spaceId, location, folderId, order, profileId, windowScope, splitId } = tab
    const panes = splitId && store.state.splits[splitId]?.tabIds.join()
    return () => this.get(id) === tab && tab.spaceId === spaceId && tab.location === location &&
      tab.folderId === folderId && tab.order === order && tab.profileId === profileId && tab.windowScope === windowScope &&
      tab.splitId === splitId && (!splitId || store.state.splits[splitId]?.tabIds.join() === panes)
  }

  splitMenuTarget(tab: Tab, owner: BrowserWindowController): () => boolean {
    const sameRow = this.sidebarTarget(tab)
    const space = owner.state.activeSpaceId
    const split = tab.splitId ? store.state.splits[tab.splitId] : undefined
    const direction = split?.direction
    return () => !owner.win.isDestroyed() && owner.state?.activeSpaceId === space && sameRow() &&
      (!split || (store.state.splits[split.id] === split && split.direction === direction && owner.canEditSplit(split.id)))
  }

  /** Another window can move, close or unsplit the menu's targets while it's open. */
  archiveMenuAction(members: Tab[], action: 'selected' | 'below', owner: BrowserWindowController): () => void {
    const current = members.map(tab => this.sidebarTarget(tab))
    return () => {
      const first = members[0]
      if (!first || !current.every(valid => valid())) return
      if (action === 'selected') {
        void this.requestCloseMany(members.map(t => t.id), owner)
        return
      }
      const rows = Object.values(store.state.tabs)
        .filter(t => t.location === 'today' && t.windowScope === first.windowScope && t.spaceId === first.spaceId)
        .sort((a, b) => a.order - b.order)
      // TodayList shows a split once at its earliest pane, even if its pane orders are interleaved.
      const row = (t: Tab) => (t.splitId && store.state.splits[t.splitId]) || t
      const anchors = new Set(members.map(row))
      const keep = new Set<ReturnType<typeof row>>()
      const below: string[] = []
      for (const tab of rows) {
        const key = row(tab)
        if (anchors.size) {
          keep.add(key)
          anchors.delete(key)
        } else if (!keep.has(key)) below.push(tab.id)
      }
      if (!anchors.size) void this.requestCloseMany(below, owner)
    }
  }

  /** One shared row can have a different beforeunload handler in each window. */
  private requestRowUnload(id: string, owner: BrowserWindowController | null | undefined, accept: () => void): void | Promise<void> {
    const ids = this.documentIds(id)
    if (ids.length === 1) return this.requestUnload(id, accept)
    if (ids.some(key => this.liveState(key)?.formEdited)) {
      if (owner && !owner.win.isDestroyed() && confirmDiscardDrafts(owner.win, 'tab')) return accept()
      // Match a Chromium veto so the shortcut queue stops without running a pending close or undo.
      return Promise.resolve()
    }
    const approved = new Map<string, WebContentsView | undefined>()
    const pending = ids.map(pageId => this.requestUnload(pageId, () => {
      approved.set(pageId, this.view(pageId))
    }))
    return Promise.all(pending).then(() => {
      if (quitting) return
      if (this.documentIds(id).every(key => approved.has(key) && approved.get(key) === this.view(key))) return accept()
      // A sibling vetoed the close after another document had already unloaded.
      for (const w of windows.all()) {
        const key = w.pageId(id)
        if (approved.has(key) && !this.view(key) && this.get(key)) w.refreshDocument(key)
      }
    })
  }

  /** A user may cancel individual pages. Archive all the accepted closes in a single undo action. */
  requestCloseMany(ids: string[], owner: BrowserWindowController): void | Promise<void> {
    const pending: Promise<void>[] = []
    const selected = new Map<string, () => boolean>()
    for (const id of new Set(ids)) {
      const tab = this.get(id)
      if (!tab) continue
      const current = this.sidebarTarget(tab)
      let accepted = false
      let remaining: WebContentsView | undefined
      const closing = this.requestRowUnload(id, owner, () => {
        accepted = true
        remaining = this.view(id)
      })
      // Do not remove a replacement page, or a tab moved elsewhere while a dialog was open.
      selected.set(id, () => accepted && current() && this.view(id) === remaining)
      if (closing) pending.push(closing)
    }
    const commit = (): void => {
      if (quitting) return
      const closed: string[] = []
      for (const [id, approved] of selected) if (approved()) closed.push(id)
      this.closeMany(closed, 'manual', owner)
    }
    return pending.length ? Promise.all(pending).then(commit) : commit()
  }

  /** Snapshot the initiating window's document for both the Archive and Undo. */
  prepareArchive(tabId: string, page: Tab | null | undefined): void {
    if (page?.sharedTabId === tabId && this.get(page.id) === page && this.get(tabId)?.location === 'today') {
      this.patch(tabId, { url: page.url, title: page.title, favicon: page.favicon })
    }
  }

  closeMany(ids: string[], reason: 'manual' | 'auto', primary = windows.focused(), beforeClose?: () => void): void {
    if (!ids.length) {
      if (beforeClose) store.action(beforeClose)
      return
    }
    const removing = new Set(ids)
    const positions = new Map<string, number>()
    if (reason !== 'auto') {
      if (primary) for (const id of removing) this.prepareArchive(id, this.get(primary.pageId(id)))
      const counts = new Map<string | null, number>()
      for (const tab of Object.values(store.state.tabs).sort((a, b) => a.order - b.order)) {
        if (tab.windowScope !== null || tab.location !== 'today') continue
        const index = counts.get(tab.spaceId) ?? 0
        if (removing.has(tab.id)) positions.set(tab.id, index)
        counts.set(tab.spaceId, index + 1)
      }
    }
    const close = () => {
      beforeClose?.()
      const activeId = primary?.activeTabId()
      for (const w of windows.all()) {
        const active = w.activeTabId()
        if (active && removing.has(active)) w.beforeTabRemoved(active, removing, undefined, w !== primary && active === activeId)
      }
      for (const id of removing) this.closeOne(id, reason, positions.get(id) ?? -1)
      store.update((s) => {
        for (const w of [s.lastSession, ...Object.values(s.windows)]) {
          w.mru = w.mru.filter((id) => !removing.has(id))
          for (const [key, id] of Object.entries(w.activeTabBySpace)) if (id && removing.has(id)) w.activeTabBySpace[key] = null
        }
      })
    }
    if (reason === 'auto') close()
    else store.action(close)
  }

  /** Keep the tab and its undo history intact until Chromium allows a user-initiated close. */
  requestClose(tabId: string, reason: 'closed' | 'manual' = 'closed', opts?: { returnTo?: string; beforeClose?: () => void; owner?: BrowserWindowController | null }): void | Promise<void> {
    const owner = opts?.owner ?? windows.focused()
    tabId = this.rowId(tabId)
    const page = owner && this.get(owner.pageId(tabId))
    return this.requestRowUnload(tabId, owner, () => {
      opts?.beforeClose?.()
      this.prepareArchive(tabId, page)
      this.closeTab(tabId, reason, opts?.returnTo, owner)
    })
  }

  /** Electron grants activation on close. Check Blink's sticky activation first, including input in child frames. */
  private async inspectBeforeUnload(wc: WebContents): Promise<boolean> {
    if (wc.isLoadingMainFrame()) return true
    const [main] = await Promise.all([inspectStorage(wc), ...popupDescendants(wc).map(page => inspectStorage(page))])
    return main?.active !== false
  }

  /** Leaving a window discards only its own documents. Never close the shared row or a sibling's draft. */
  async requestWindowUnload(pages: ReadonlyMap<string, string>, win: BaseWindow): Promise<boolean> {
    const ids = [...pages.values()]
    if (ids.some(id => this.liveState(id)?.formEdited && (ids.length > 1 || this.get(id)?.failure))) {
      return confirmDiscardDrafts(win, 'window')
    }
    const approved = new Map<string, { view?: WebContentsView; url?: string }>()
    for (const id of ids) {
      await this.requestUnload(id, () => approved.set(id, { view: this.view(id), url: this.get(id)?.url }), true)
      if (!approved.has(id)) return false
    }
    // An untouched page can stay live while another page is being checked.
    for (const id of pages.values()) {
      const prior = approved.get(id)
      if (!prior || prior.view !== this.view(id) || prior.url !== this.get(id)?.url || (prior.view && this.liveState(id)?.formEdited)) return false
    }
    return true
  }

  /** Undo and Redo can close several pages. Ask in order, so the first refusal leaves the rest open. */
  async requestStepUnload(closing: string[], moving: string[]): Promise<boolean> {
    const approved = new Map<string, WebContentsView | undefined>()
    for (const id of [...closing, ...moving]) {
      await this.requestUnload(id, () => approved.set(id, this.view(id)), moving.includes(id))
      if (!approved.has(id)) return false
    }
    // An untouched page stays open, and can still be edited, while the others are asked.
    return !quitting && Array.from(approved).every(([id, view]) => this.view(id) === view && !this.liveState(id)?.formEdited)
  }

  private requestUnload(tabId: string, accept: () => void, closingWindow = false): void | Promise<void> {
    const tab = this.get(tabId)
    const wc = this.view(tabId)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed() || tab?.failure) return accept()
    const pending = this.closing.get(wc)
    if (pending) return pending.promise
    const promise = new Promise<void>((resolve) => {
      const finish = (): void => {
        this.closing.delete(wc)
        wc.off('destroyed', closed)
        wc.off('will-prevent-unload', prevented)
        resolve()
      }
      const closed = (): void => {
        if (!quitting && this.get(tabId) === tab && !this.views.has(tabId)) accept()
        finish()
      }
      const prevented = (event: Electron.Event): void => {
        if (!event.defaultPrevented) finish()
      }
      wc.once('destroyed', closed)
      void this.inspectBeforeUnload(wc).then(active => {
        if (wc.isDestroyed()) return
        if (quitting || this.get(tabId) !== tab || this.view(tabId)?.webContents !== wc) return finish()
        if (!active && !this.liveStates.get(tabId)?.formEdited) {
          finish()
          return accept()
        }
        wc.once('will-prevent-unload', prevented)
        wc.close({ waitForBeforeUnload: true })
      })
    })
    this.closing.set(wc, { promise, window: closingWindow })
    return promise
  }

  /** Closing a pinned tab or favorite unloads it and resets it; closing a Today tab archives it. */
  closeTab(tabId: string, reason: 'closed' | 'manual' | 'auto' = 'closed', returnTo?: string, owner = windows.focused()): void {
    const tab = this.get(tabId)
    if (!tab) return
    if (tab.sharedTabId) {
      // Extension tab IDs can target a local document directly, bypassing requestClose.
      if (reason !== 'auto') this.prepareArchive(tab.sharedTabId, tab)
      return this.closeTab(tab.sharedTabId, reason, returnTo, owner)
    }
    if (tab.windowScope !== null || tab.location !== 'today' || reason === 'auto') this.closeOne(tabId, reason, undefined, returnTo, owner)
    else store.action(() => this.closeOne(tabId, reason, undefined, returnTo, owner))
  }

  /** Save only the link, never the transient tab, page state, credentials or a Peek. */
  littleArchiveEntry(tab: Tab): ArchiveEntry | null {
    if (tab.windowScope === null) return null
    const owner = store.state.windows[tab.windowScope]
    if (owner?.kind !== 'little' || owner.profileId !== tab.profileId || owner.peekTabId === tab.id) return null
    const url = URL.parse(tab.url)
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null
    return {
      id: uid(), url: url.href, title: tab.title, favicon: tab.favicon, spaceId: null,
      profileId: tab.profileId, archivedAt: Date.now(), reason: 'little'
    }
  }

  private closeOne(tabId: string, reason: 'closed' | 'manual' | 'auto' | 'download', position?: number, returnTo?: string, primary = windows.focused()): void {
    this.sleptHistory.delete(tabId)
    const tab = this.get(tabId)
    if (!tab) return
    const little = reason !== 'download' && this.littleArchiveEntry(tab)
    if (position === undefined) {
      const next = returnTo && this.returnSource(tabId) === returnTo ? returnTo : undefined
      const shared = primary?.activeTabId() === tabId && tab.location === 'today' && !tab.splitId
      for (const win of windows.all()) win.beforeTabRemoved(tabId, undefined, next, shared && win !== primary)
    }
    for (const win of windows.all()) win.releaseDocument(tabId)

    if (tab.location !== 'today' && tab.windowScope === null) {
      this.resetSession(tabId)
      this.patch(tabId, { url: tab.savedUrl ?? tab.url, title: tab.savedTitle ?? tab.title, splitId: null }, true)
      this.leaveSplit(tabId)
      return
    }

    let reopen: ArchiveEntry['reopen']
    const archive = reason !== 'download' && tab.windowScope === null && !!tab.url && tab.url !== 'about:blank'
    if (archive && reason !== 'auto') {
      const index = position ?? Object.values(store.state.tabs).filter((t) => t.spaceId === tab.spaceId && t.location === 'today' && t.order < tab.order).length
      const { id, order, createdAt, customTitle, customIcon, muted } = tab
      reopen = { id, index, order, createdAt, customTitle, customIcon, muted, arcItemId: tab.arcItemId, arcItemAliases: tab.arcItemAliases }
    }

    this.destroyView(tabId)
    this.clearTabState(tabId)
    this.leaveSplit(tabId)
    store.update((s) => {
      delete s.tabs[tabId]
      if (little) s.archive.unshift(little)
      if (archive) {
        s.archive.unshift({
          id: uid(),
          reopen,
          url: tab.url,
          title: tab.customTitle ?? tab.title,
          favicon: tab.favicon,
          spaceId: tab.spaceId,
          profileId: tab.profileId,
          archivedAt: Date.now(),
          reason
        })
      }
    })
  }

  /** Deletes a pinned tab or favorite and keeps it in the Archive. */
  removeSaved(tabId: string): void {
    const tab = this.get(tabId)
    if (!tab || tab.location === 'today') return
    store.action(() => this.deleteSaved(tabId, tab))
  }

  private deleteSaved(tabId: string, tab: Tab): void {
    for (const win of windows.all()) win.beforeTabRemoved(tabId)
    this.leaveSplit(tabId)
    this.destroyView(tabId)
    this.clearTabState(tabId)
    const url = tab.savedUrl ?? tab.url
    store.update((s) => {
      delete s.tabs[tabId]
      if (url && url !== 'about:blank') {
        s.archive.unshift({
          id: uid(),
          url,
          title: tab.customTitle ?? tab.savedTitle ?? tab.title,
          favicon: tab.favicon,
          spaceId: tab.spaceId,
          profileId: tab.profileId,
          archivedAt: Date.now(),
          reason: 'manual'
        })
      }
    })
  }

  leaveSplit(tabId: string): void {
    const tab = this.get(tabId)
    const splitId = tab?.splitId ?? Object.values(store.state.splits).find((s) => s.tabIds.includes(tabId))?.id
    if (!splitId) return
    store.update((s) => {
      const split = s.splits[splitId]
      if (!split) return
      const i = split.tabIds.indexOf(tabId)
      if (i >= 0) {
        split.tabIds.splice(i, 1)
        const removed = split.sizes.splice(i, 1)[0] ?? 0
        const total = split.sizes.reduce((a, b) => a + b, 0) || 1
        split.sizes = split.sizes.map((v) => v + (removed * v) / total)
      }
      if (s.tabs[tabId]) s.tabs[tabId].splitId = null
      if (split.tabIds.length <= 1) {
        for (const id of split.tabIds) if (s.tabs[id]) s.tabs[id].splitId = null
        delete s.splits[splitId]
      }
    })
  }

  private archivedTab(entry: ArchiveEntry): Tab {
    const saved = entry.reopen
    return newTab({
      url: entry.url, profileId: entry.profileId, spaceId: entry.spaceId, title: entry.title, favicon: entry.favicon,
      id: saved?.id || entry.id,
      arcItemId: saved?.arcItemId,
      arcItemAliases: saved?.arcItemAliases,
      order: saved?.order ?? -Date.now(),
      createdAt: saved?.createdAt ?? entry.archivedAt,
      customTitle: saved?.customTitle ?? null,
      customIcon: saved?.customIcon,
      muted: saved?.muted ?? false
    })
  }

  /** Extension event delivery asks on every state change. Archive edits prepend or replace the list. */
  recentlyClosed(profileId: string): ClosedTab[] {
    const { archive } = store.state
    let cache = this.closedCache.get(archive)
    if (!cache || cache.first !== archive[0]) {
      cache = { first: archive[0], profiles: new Map() }
      this.closedCache.set(archive, cache)
    }
    const { profiles } = cache
    let closed = profiles.get(profileId)
    if (!closed) {
      closed = []
      for (const entry of archive) {
        if (entry.profileId !== profileId || (!entry.reopen && entry.reason !== 'closed')) continue
        closed.push({ tab: this.archivedTab(entry), index: entry.reopen?.index ?? 0, archiveId: entry.id, at: entry.archivedAt })
        if (closed.length === MAX_RECENT_TABS) break
      }
      profiles.set(profileId, closed)
    }
    return closed.filter(({ tab }) => !this.get(tab.id))
  }

  reopenClosed(profileId: string, tabId?: string): Tab | null {
    const recent = this.recentlyClosed(profileId).find((c) => !tabId || c.tab.id === tabId)
    const entry = recent && store.state.archive.find((a) => a.id === recent.archiveId)
    return entry ? this.restoreArchived(entry) : null
  }

  restoreArchived(entry: ArchiveEntry): Tab | null {
    const spaces = store.state.spaces.filter((s) => s.profileId === entry.profileId)
    const space = spaces.find((s) => s.id === entry.spaceId) ?? spaces[0]
    if (!space) return null
    const tab = this.archivedTab(entry)
    if (this.get(tab.id)) return null
    tab.spaceId = space.id
    store.removeArchived((a) => a.id === entry.id)
    store.update((s) => (s.tabs[tab.id] = tab))
    return tab
  }

  insert(tab: Tab, after?: Tab): void {
    if (tab.location === 'today' && !tab.title) this.freshTabs.add(tab)
    store.update((s) => {
      if (after && after.location === 'today' && tab.location === 'today' && after.spaceId === tab.spaceId && after.windowScope === tab.windowScope) {
        const siblings = Object.values(s.tabs)
          .filter((t) => t.location === 'today' && t.spaceId === tab.spaceId && t.windowScope === tab.windowScope)
          .sort((a, b) => a.order - b.order)
        const index = siblings.findIndex((t) => t.id === after.id)
        const next = siblings[index + 1]
        tab.order = next ? (after.order + next.order) / 2 : after.order + 1
        // Repeated insertion at the same position eventually exhausts floating point precision.
        if (next && (tab.order <= after.order || tab.order >= next.order)) {
          siblings.forEach((t, i) => { t.order = i })
          tab.order = index + 0.5
        }
      }
      s.tabs[tab.id] = tab
    })
  }

  duplicate(tabId: string, withHistory = false): Tab | null {
    const page = this.get(tabId)
    const tab = this.get(this.rowId(tabId))
    if (!tab || !page) return null
    const spaceId = tab.location === 'favorite' && tab.windowScope === null ? favoriteSpaceId(tab, windows.forTab(tabId)?.state) : tab.spaceId
    if (tab.windowScope === null && !spaceId) return null
    const copy = newTab({
      profileId: tab.profileId,
      spaceId: tab.windowScope === null ? spaceId : null,
      url: page.url,
      title: page.title,
      favicon: page.favicon,
      location: 'today',
      order: -Date.now(),
      windowScope: tab.windowScope
    })
    if (withHistory) this.duplicateHistory(page, copy)
    this.insert(copy, tab)
    return copy
  }

  private duplicateHistory(tab: Tab, copy: Tab): void {
    if (tab.crashed || tab.certError || this.failedLoads.has(tab.id)) return
    let history = this.sleptHistory.get(tab.id)
    const wc = this.view(tab.id)?.webContents
    if (wc) {
      if (wc.isDestroyed() || wc.isCrashed() || wc.navigationHistory.length() < 2) return
      const nav = wc.navigationHistory
      history = { profileId: tab.profileId, index: nav.getActiveIndex(), entries: nav.getAllEntries() }
    }
    if (!history || history.profileId !== tab.profileId) return
    const { index, entries } = history
    if (entries.length < 2 || entries[index]?.url !== tab.url) return
    for (const entry of entries) {
      const url = URL.parse(entry.url)
      if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return
    }
    // Restore on first selection. PageState may contain form values and POST data.
    this.sleptHistory.set(copy.id, { profileId: tab.profileId, index, entries: entries.map(({ url, title }) => ({ url, title })) })
    copy.canGoBack = index > 0
    copy.canGoForward = index + 1 < entries.length
  }

  popupBlocked(tabId: string): boolean {
    return this.blockedPopups.has(tabId)
  }

  liveState(tabId: string): PageLiveState | undefined {
    return this.liveStates.get(tabId)
  }

  private clearLiveState(tabId: string): void {
    clearInterval(this.frameCaptures.get(tabId)?.timer)
    this.frameCaptures.delete(tabId)
    this.liveStates.delete(tabId)
  }

  private pruneCaptures(tabId: string, processId?: number, routingId?: number): void {
    const active = this.frameCaptures.get(tabId)
    if (!active) return
    const wc = this.views.get(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return this.clearLiveState(tabId)
    const before = active.frames.size
    for (const [frame, capture] of active.frames) {
      if (frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame || frame.origin !== capture.origin ||
          (processId !== undefined && frame.processId === processId && frame.routingId === routingId)) active.frames.delete(frame)
    }
    if (active.frames.size !== before) this.publishLiveState(tabId)
  }

  setLiveState(tabId: string, frame: Electron.WebFrameMain, state: PageLiveState | 'frame-draft'): void {
    if (state === 'frame-draft') return this.publishLiveState(tabId, state)
    if (state.camera || state.microphone || state.sharing || state.rtcMedia === true || state.device === true) {
      if (!this.frameCaptures.has(tabId)) this.frameCaptures.set(tabId, { frames: new Map() })
      const active = this.frameCaptures.get(tabId)!
      active.frames.set(frame, { origin: frame.origin, camera: state.camera, microphone: state.microphone, sharing: state.sharing, rtcMedia: state.rtcMedia === true, device: state.device === true })
      // There is no WebFrameMain removal event. Poll only while a subframe has an active connection.
      if (frame.parent && !active.timer) active.timer = setInterval(() => this.pruneCaptures(tabId), 500).unref()
    } else this.frameCaptures.get(tabId)?.frames.delete(frame)
    this.publishLiveState(tabId, frame.parent ? undefined : state)
  }

  private publishLiveState(tabId: string, update?: PageLiveState | 'frame-draft'): void {
    const previous = this.liveStates.get(tabId)
    const main = update && update !== 'frame-draft' ? update : previous
    const state: PageLiveState = {
      capturing: false, camera: false, microphone: false, sharing: false, rtcMedia: false,
      device: false, pip: !!main?.pip,
      // A later media update must not clear a subframe draft before the next document commits.
      formEdited: !!previous?.formEdited || update === 'frame-draft' || !!main?.formEdited
    }
    const active = this.frameCaptures.get(tabId)
    if (active) {
      let embedded = false
      for (const [frame, capture] of active.frames) {
        if (frame.isDestroyed() || frame.detached || frame.origin !== capture.origin) {
          active.frames.delete(frame)
          continue
        }
        embedded ||= !!frame.parent
        state.camera ||= capture.camera
        state.microphone ||= capture.microphone
        state.sharing ||= capture.sharing
        state.rtcMedia ||= capture.rtcMedia
        state.device ||= capture.device
      }
      state.capturing = state.camera || state.microphone
      if (!embedded && active.timer) {
        clearInterval(active.timer)
        active.timer = undefined
      }
      if (!active.frames.size) this.frameCaptures.delete(tabId)
    }
    this.liveStates.set(tabId, state)
    if (state.pip !== !!previous?.pip) pip.pageChanged(tabId, state.pip)
    // Measured on Arc: the dot comes on once camera and microphone are both live and stays until the camera stops.
    const recording = state.camera && (state.microphone || this.get(tabId)?.recording) ? 'camera' : null
    if ((this.get(tabId)?.recording ?? null) !== recording) this.patch(tabId, { recording })
  }

  /** Work that must survive automatic archive, closing an idle Little window and Memory Saver. */
  activityBlocker(tabId: string): string | null {
    const tab = this.get(tabId)
    if (!tab) return null
    // Wait hides the recovery controls while Chromium is still waiting for the page to respond.
    if (tab.failure || this.waiting.has(tabId)) return 'page recovery'
    const live = this.liveStates.get(tabId)
    if (live?.pip || pip.isActive(tabId)) return 'picture in picture'
    if (live?.capturing) return 'camera or microphone'
    if (live?.sharing) return 'screen sharing'
    if (live?.rtcMedia) return 'WebRTC media'
    if (live?.device) return 'connected device'
    if (live?.formEdited) return 'unsaved form'
    if (tab.audible || tab.media?.playing || Date.now() - (this.lastAudibleAt.get(tabId) ?? 0) < 60_000) return 'audio'
    const wc = this.views.get(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return null
    if (openPopups.get(wc)?.size) return 'open popup'
    // The receiving tab reports getDisplayMedia. Chromium knows which tab supplies its frames.
    if (wc.isBeingCaptured()) return 'screen sharing'
    if (hasActiveDownload(wc)) return 'download'
    if (wc.isLoadingMainFrame() || this.pendingNavigations.has(wc)) return 'loading'
    return null
  }

  /** Why Chrome's Memory Saver would keep this tab awake, or null if it may sleep. */
  sleepBlocker(tabId: string): string | null {
    const tab = this.get(tabId)
    const wc = this.views.get(tabId)?.webContents
    if (!tab || !wc || wc.isDestroyed()) return null
    if (windows.isTabVisible(tabId) || windows.all().some((w) => w.state?.peekTabId === tabId || w.shownTabIds().includes(tabId))) return 'visible'
    const activity = this.activityBlocker(tabId)
    if (activity) return activity
    if (this.keepAwake.has(tabId)) return 'kept awake by an extension'
    const host = hostOf(tab.url)
    if (host && store.state.settings.keepActiveSites?.some((site) => host === site || host.endsWith(`.${site}`))) return 'kept active'
    if (wc.isDevToolsOpened()) return 'devtools'
    try {
      if (canDeliverNotifications(wc, new URL(tab.url).origin)) return 'notifications'
    } catch {
      // not a site URL
    }
    return null
  }

  /** Unloads views of tabs that have not been used for a while, unless Chrome's Memory Saver would keep them. */
  hibernate(): void {
    const minutes = store.state.settings.hibernateAfterMinutes
    if (!minutes) return
    const cutoff = Date.now() - minutes * 60_000
    for (const [tabId] of this.views) {
      const tab = this.get(tabId)
      if (!tab || tab.lastActiveAt > cutoff || this.sleepBlocker(tabId)) continue
      void this.sleep(tabId)
    }
  }

  /** Unloads a tab but keeps its back/forward history (with scroll and form state) for when it wakes. */
  async sleep(tabId: string, explicit = false): Promise<boolean> {
    const wc = this.views.get(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return false
    const commit = this.commits.get(tabId)
    const lastActive = this.get(tabId)?.lastActiveAt
    // A background page can write to storage long after its last visibility change.
    if (/^https?:/.test(wc.getURL())) await this.inspectBeforeUnload(wc)
    if (wc.isDestroyed() || this.closing.has(wc) || this.views.get(tabId)?.webContents !== wc || commit !== this.commits.get(tabId) || lastActive !== this.get(tabId)?.lastActiveAt) return false
    const blocker = this.sleepBlocker(tabId)
    if (blocker === 'visible' || (!explicit && blocker)) return false
    const nav = wc.navigationHistory
    const entries = nav.getAllEntries()
    const tab = this.get(tabId)
    if (tab && entries.length) {
      const index = nav.getActiveIndex()
      const pos = this.hiddenScroll.get(wc)
      const scroll = pos && Date.now() - pos.at < 5000 && pos.commit === this.commits.get(tabId) && entries[index]?.url === tab.url ? { x: pos.x, y: pos.y } : undefined
      this.sleptHistory.set(tabId, { profileId: tab.profileId, entries, index, scroll })
    }
    this.destroyView(tabId)
    if (this.get(tabId)) this.patch(tabId, { asleep: true })
    return true
  }

  hasLiveTabs(): boolean {
    return this.views.size > 0
  }

  liveTabIds(): string[] {
    return [...this.views.keys()]
  }

  allWebContents(): WebContents[] {
    return [...this.views.values()].map((v) => v.webContents).filter((wc) => !wc.isDestroyed())
  }
}

function sameOrigin(a: string | undefined, b: string): boolean {
  try {
    return !!a && new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

export const tabs = new TabManager()
