import { lockUiView } from './uiSecurity'
import { app, BaseWindow, screen, systemPreferences, WebContentsView, type BrowserWindowConstructorOptions, type Rectangle, type WebContents, type WebFrameMain } from 'electron'
import type { PipPlacement, PipState, Tab } from '@shared/types'
import { DOCUMENT_PIP_FEATURE } from '@shared/pip'
import { shownUrl } from '@shared/urls'
import { nativeWindowId, nativeWindows } from './nativeWindows'
import { preloadPath, uiUrl } from './paths'
import { getSitePermissions } from './profiles'
import { favoriteSpaceId, store } from './store'
import { popupActivation, tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

/**
 * Picture in picture, as in Arc: a video (or a call) pops out into a small floating window when its tab stops being
 * visible, and goes back when the tab is shown again.
 *
 * Video: Chromium draws the picture in a native window of its own that Electron cannot style. A transparent window with
 * Arc's controls (the "overlay") is kept exactly over it, one window level up, and every move is applied to both.
 * Chromium's window is told to ignore the pointer, so its stock controls never appear. The two are not parent and
 * child: macOS leaves a child window behind on its desktop when the user moves to another one.
 *
 * Calls (Google Meet): Electron has no document picture-in-picture window. The page-side shim opens a popup instead
 * (preload/documentPip.ts) and `createDocumentWindow` hosts it in a floating window with Arc's title bar.
 */

/**
 * Measured on Arc with real pointer input (arc-parity.md › "Picture in picture"): 10 pt inside the screen's work area,
 * 6 pt continuous corners; never narrower than 224 pt nor shorter than 126 pt; as tall as the work area less the
 * margins. The widest was 1111 pt on an 1800 pt screen, which is all that is known about that limit.
 */
const MARGIN = 10
const RADIUS = 6
const MIN_SIZE = { width: 224, height: 126 }
const MAX_WIDTH_SHARE = 0.617
const DEFAULT_PLACEMENT: PipPlacement = { ...MIN_SIZE }
/** Past the edge of the work area the pop-out follows the pointer at this rate, and eases back inside on release. */
const OVERSHOOT = 0.6
const SETTLE_MS = 400
/** The controls go away after this long without the pointer moving, even over the pop-out. */
const IDLE_MS = 3000

/** The rims that resize the pop-outs, as `.oa-pip-grab` lays them out in styles.css. OpenArc's own sizes: Arc's rim has not been measured. */
const GRAB = { side: 6, callSide: 4, corner: 14 }

/** The call pop-out: a 54 pt bar (drawn by PipApp), then the page 9 pt below it and 4 pt in from the sides and the bottom. */
const CALL_PAGE = { x: 4, y: 63 }
const CALL_DEFAULT_SIZE = { width: 300, height: 356 }
const CALL_SLIDE_MS = 430
/** Meet's own shortcut for its chat panel, which is what the bar's chat button stands for. */
const CHAT_HOSTS = new Set(['meet.google.com'])
const PIP_REQUEST_MS = 3000
/** How often to look for covered windows and stock pop-outs: with media or a pop-out in view, and otherwise. */
const WATCH_MS = 150
const IDLE_WATCH_MS = 1000
/** A renderer that takes longer to say whether its video is popped out no longer holds up the other pages. */
const PROBE_MS = 500

// While the opener is detached, another window can be showing a different document of the same Today row.
const sourceWindow = (tabId: string) => windows.pageOwner(tabId) ?? windows.forTab(tabId)

const REQUEST = (auto: boolean): string => `(async () => {
  const videos = [...document.querySelectorAll('video')].filter((v) => v.videoWidth > 0 && v.readyState > 1 && !v.disablePictureInPicture)
  const playing = videos.filter((v) => !v.paused && !v.ended)
  const v = ${auto} ? playing.find((v) => !v.muted && v.volume > 0) : playing[0] || videos[0]
  if (!v) return null
  if (document.pictureInPictureElement !== v) {
    let timer
    try {
      await Promise.race([v.requestPictureInPicture(), new Promise(resolve => { timer = setTimeout(resolve, ${PIP_REQUEST_MS}) })])
    } finally {
      clearTimeout(timer)
    }
    if (document.pictureInPictureElement !== v) return null
  }
  return { width: v.videoWidth, height: v.videoHeight }
})()`

// A component player exposes its shadow host to the owner document. Only open roots expose the video.
const ACTIVE_VIDEO = `
  let v = document.pictureInPictureElement
  if (v && !(v instanceof HTMLVideoElement)) {
    const seen = new Set()
    while (v && !(v instanceof HTMLVideoElement)) {
      if (seen.has(v)) return null
      seen.add(v)
      v = v.shadowRoot?.pictureInPictureElement
    }
  }
`

const STATE = `(() => {
  ${ACTIVE_VIDEO}
  if (!v) return null
  return { playing: !v.paused && !v.ended, time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0, width: v.videoWidth, height: v.videoHeight }
})()`

interface VideoInfo {
  playing: boolean
  time: number
  duration: number
  width: number
  height: number
}

const onVideo = (body: string): string => `(() => { ${ACTIVE_VIDEO} if (v) { ${body} } })()`
const EXIT = `document.pictureInPictureElement && document.exitPictureInPicture().catch(() => {})`

/** Use the committed top frame, even if the video lives in an embedded player. */
export function automaticPipAllowed(wc: WebContents | undefined): boolean {
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return false
  const frame = wc.mainFrame
  if (frame.isDestroyed() || frame.detached) return false
  const origin = frame.origin
  if (/^https?:\/\//.test(origin)) {
    const rule = getSitePermissions(origin, wc.session).automaticPictureInPicture
    if (rule === 'allow' || rule === 'block') return rule === 'allow'
  }
  return wc.session.isPersistent() && store.state.settings.autoPip
}

interface DocumentRequest {
  started: number
  source: WebContents
  frame: WebFrameMain
  timer: NodeJS.Timeout
}

interface VideoSession {
  tabId: string
  frame: WebFrameMain
  nativeId: number
  aspect: number
  misses: number
  polling?: boolean
}

interface DocumentSession {
  tabId: string
  win: BaseWindow
  page: WebContentsView
  /** Fills the window behind the page: the bar, the border and the gap around the page. */
  chrome: WebContentsView
  auto: boolean
  borrowed: boolean
  /** Clicked at least once. Arc then leaves the pop-out open when its tab is shown again. */
  touched: boolean
  timer: NodeJS.Timeout | null
  /** The sizes the window may take: what the page asked for, up to the work area less the margins. */
  least: { width: number; height: number }
  most: { width: number; height: number }
  resizeTimer: NodeJS.Timeout | null
  remember: () => void
  refit: () => void
}

/** The sizes a picture of this shape may take on a screen. */
// Math.round gives -0 for a value just under zero, and Electron refuses -0 as a window coordinate (it throws).
const round = (v: number): number => Math.round(v) + 0

const available = (area: Rectangle) => ({ width: Math.max(1, area.width - 2 * MARGIN), height: Math.max(1, area.height - 2 * MARGIN) })

function widthLimits(area: Rectangle, aspect: number): { min: number; max: number } {
  const min = Math.max(MIN_SIZE.width, MIN_SIZE.height * aspect)
  return { min, max: Math.max(min, Math.min(area.width * MAX_WIDTH_SHARE, (area.height - MARGIN * 2) * aspect)) }
}

function sizeFor(width: number, aspect: number, area: Rectangle): { width: number; height: number } {
  if (!Number.isFinite(aspect) || aspect <= 0) aspect = MIN_SIZE.width / MIN_SIZE.height
  const { min, max } = widthLimits(area, aspect)
  const w = Math.min(Math.max(Number.isFinite(width) ? width : min, min), max)
  // For an extreme aspect ratio the controls' minimum can be larger than the display.
  const room = available(area)
  return { width: Math.min(round(w), room.width), height: Math.min(round(w / aspect), room.height) }
}

/** Arc fits a new picture inside the size the pop-out last had (331 × 331 then shows a 21:9 video at 331 × 141). */
const fitInside = (box: { width: number; height: number }, aspect: number): number => Math.min(box.width, box.height * aspect)

function limits(area: Rectangle, size: { width: number; height: number }): { minX: number; maxX: number; minY: number; maxY: number } {
  const minX = area.x + MARGIN
  const minY = area.y + MARGIN
  return { minX, minY, maxX: Math.max(minX, area.x + area.width - MARGIN - size.width), maxY: Math.max(minY, area.y + area.height - MARGIN - size.height) }
}

function clampInto(area: Rectangle, rect: Rectangle): Rectangle {
  const l = limits(area, rect)
  return { ...rect, x: round(Math.min(Math.max(rect.x, l.minX), l.maxX)), y: round(Math.min(Math.max(rect.y, l.minY), l.maxY)) }
}

const pastLimit = (v: number, min: number, max: number): number => round(v < min ? min + (v - min) * OVERSHOOT : v > max ? max + (v - max) * OVERSHOOT : v)

class PictureInPicture {
  private video: VideoSession | null = null
  private doc: DocumentSession | null = null
  private overlay: { win: BaseWindow; view: WebContentsView; id: number } | null = null
  private state: PipState | null = null
  private hovered = false
  private pointer = { x: 0, y: 0, movedAt: 0 }
  private pollTimer: NodeJS.Timeout | null = null
  private hoverTimer: NodeJS.Timeout | null = null
  private videoGesture: { kind: 'drag' | 'resize'; timer: NodeJS.Timeout } | null = null
  private animTimer: NodeJS.Timeout | null = null
  private scaleSaveTimer: NodeJS.Timeout | null = null
  private watchTimer: NodeJS.Timeout | null = null
  /** Tabs that are out of view and may be popped out, until they are shown again. */
  private away = new Set<string>()
  /** Tabs whose pop-out the user closed or minimised; they stay in their tab until it has been shown again. */
  private dismissed = new Set<string>()
  private opening = new Map<string, () => void>()
  private checkingVideo = new WeakSet<WebFrameMain>()
  private adoptionScan = 0
  /** Chromium's pop-out that no page has claimed yet, and the back-off between looks for its page. */
  private unclaimed: number | null = null
  private scanPasses = 0
  private nextScan = 0
  private idle = false
  private hiddenWindows = new Map<number, Set<string>>()
  private documentHandlers = new Set<string>()
  private documentRequests = new Map<string, DocumentRequest>()
  private quitting = false

  /** Starts watching for windows going out of view and for pages that enter picture in picture on their own. */
  init(): void {
    const changed = (): void => this.refitDisplays()
    screen.on('display-added', changed)
    screen.on('display-removed', changed)
    screen.on('display-metrics-changed', changed)
    // Registered after the quit confirmation, so a cancelled quit is seen here as prevented.
    app.on('before-quit', (event) => (this.quitting = !event.defaultPrevented))
    app.on('will-quit', () => {
      screen.off('display-added', changed)
      screen.off('display-removed', changed)
      screen.off('display-metrics-changed', changed)
      stopWaking()
      if (this.watchTimer) clearTimeout(this.watchTimer)
      this.watchTimer = null
    })
    const tick = (): void => {
      this.watch()
      this.watchTimer = setTimeout(tick, this.idle ? IDLE_WATCH_MS : WATCH_MS)
    }
    // Playback, a call or a new selection may need a closer watch at once.
    const stopWaking = store.onChange((patch) => {
      if (!this.idle || !this.watchTimer || !(patch?.entries.tabs || patch?.entries.windows)) return
      this.idle = false
      clearTimeout(this.watchTimer)
      this.watchTimer = setTimeout(tick, WATCH_MS)
    })
    if (!nativeWindows()) return
    this.watchTimer = setTimeout(tick, WATCH_MS)
    if (process.platform === 'darwin') {
      const observer = systemPreferences.subscribeWorkspaceNotification('NSWorkspaceActiveSpaceDidChangeNotification', () => {
        this.watch()
        const native = nativeWindows()
        const panel = this.doc?.win ?? (this.video ? this.overlay?.win : null)
        if (!panel || panel.isDestroyed() || !panel.isVisible() || !native) return
        const id = nativeWindowId(panel)
        native.tune(id, { allSpaces: true, below: 0 })
        if (this.video) native.tune(this.video.nativeId, { allSpaces: true, below: id })
      })
      app.once('will-quit', () => systemPreferences.unsubscribeWorkspaceNotification(observer))
    }
  }

  // ---------------------------------------------------------------------------
  // Triggers
  // ---------------------------------------------------------------------------

  handlerChanged(tabId: string, registered: boolean): void {
    if (registered) this.documentHandlers.add(tabId)
    else this.documentHandlers.delete(tabId)
  }

  isActive(tabId: string): boolean {
    return this.doc?.tabId === tabId || this.video?.tabId === tabId
  }

  inCallPanel(tabId: string): boolean {
    return this.doc?.tabId === tabId && this.doc.borrowed
  }

  // AppKit can promote a floating panel instead of the page when its popup
  // closes. Only dismiss an untouched automatic panel that received that focus.
  popupClosed(opener: WebContents): void {
    const panel = this.doc
    if (!panel?.auto || panel.touched || tabs.view(panel.tabId)?.webContents !== opener) return
    setImmediate(() => {
      if (this.doc !== panel || panel.touched || panel.win.isDestroyed() || !panel.win.isFocused() || this.quitting) return
      const owner = sourceWindow(panel.tabId)
      if (owner?.focusedTabId() === panel.tabId && !owner.win.isDestroyed() && owner.win.isVisible() && !owner.win.isMinimized()) this.closeDocument()
    })
  }

  /** Only for hosting media prompts. The child must never act as its opener for browser IPC. */
  documentOpenerId(wc: WebContents): string | undefined {
    const doc = this.doc
    if (!doc || doc.borrowed || doc.page.webContents !== wc || doc.win.isDestroyed() || wc.isDestroyed()) return
    const opener = tabs.view(doc.tabId)?.webContents
    if (!opener || opener.isDestroyed() || wc.session !== opener.session) return
    const origin = wc.mainFrame.origin
    if (/^https?:\/\//.test(origin) && origin === opener.mainFrame.origin) return doc.tabId
  }

  // Listen-only calls may have neither a local capture track nor audible playback.
  private callCandidate(tabId: string): boolean {
    const live = tabs.liveState(tabId)
    const tab = tabs.get(tabId)
    return !!(live?.capturing || live?.sharing || tab?.url.startsWith('https://meet.google.com/') ||
      (this.documentHandlers.has(tabId) && (live?.rtcMedia || tab?.audible || tab?.media?.playing)))
  }

  private canAutoEnter(tabId: string): boolean {
    return this.away.has(tabId) && !this.dismissed.has(tabId) && !tabs.get(tabId)?.crashed && automaticPipAllowed(tabs.view(tabId)?.webContents)
  }

  /** Leave on tab or Space changes, loss of window focus and occlusion. */
  left(tabId: string): void {
    this.away.add(tabId)
    if (!this.canAutoEnter(tabId) || this.doc || this.video || this.opening.has(tabId)) return
    // A live camera/mic call uses document PiP; opening video PiP at the same time would spawn two pop-out boxes.
    if (this.callCandidate(tabId)) {
      this.requestDocument(tabId)
      return
    }
    const tab = tabs.get(tabId)
    // Arc leaves a video that makes no sound in its tab: a silent or muted one stayed put when its tab was left.
    if (tab?.audible && (tab.media?.hasVideo || tab.media?.playing)) void this.open(tabId, true)
  }

  /** The tab is visible again: its video or call goes back into the page. */
  returned(tabId: string): void {
    this.away.delete(tabId)
    this.cancelDocumentRequest(tabId)
    this.dismissed.delete(tabId)
    if (this.video?.tabId === tabId) void this.leave('return')
    if (this.doc?.tabId === tabId && this.doc.auto && (this.doc.borrowed || !this.doc.touched)) this.closeDocument()
  }

  /** The Picture in Picture button in the sidebar's mini player. */
  toggle(tabId: string): void {
    if (this.video?.tabId === tabId) void this.leave('return')
    else void this.open(tabId, false)
  }

  /** A page entered or left picture in picture by itself (its own button, the context menu). */
  pageChanged(tabId: string, active: boolean): void {
    if (active && !this.video && !this.opening.has(tabId)) void this.adopt(tabId)
    else if (!active && this.video?.tabId === tabId && this.video.frame === tabs.view(tabId)?.webContents.mainFrame) this.teardown()
  }

  private watch(): void {
    const native = nativeWindows()
    if (!native) return
    const allWins = windows.all()
    const liveIds = new Set<number>()
    let busy = !!(this.video || this.doc || this.opening.size)
    for (const w of allWins) {
      if (w.win.isDestroyed()) continue
      liveIds.add(w.id)
      // A still in another window cannot pop out the live tab. Minimized windows
      // and borrowed call pages still own their tabs even though the view is detached.
      const shown = w.shownTabIds().filter(id => !w.isSharedPreview(id))
      const before = this.hiddenWindows.get(w.id)
      const eligible = shown.filter((id) => {
        const tab = tabs.get(id)
        if (tab?.crashed) return false
        return this.doc?.tabId === id || this.video?.tabId === id ||
          ((this.callCandidate(id) || tab?.audible || tab?.media?.playing) && automaticPipAllowed(tabs.view(id)?.webContents))
      })
      if (shown.some((id) => tabs.get(id)?.media)) busy = true
      if (!eligible.length && !before) continue
      busy = true
      const hidden = w.lostFocus || !w.win.isVisible() || w.win.isMinimized() || native.occluded(nativeWindowId(w.win))
      if (!hidden) {
        this.hiddenWindows.delete(w.id)
        // A focused window can reclaim a shared tab without a tab activation.
        for (const id of shown) if (before?.has(id) || this.away.has(id)) this.returned(id)
        continue
      }
      // A covered window can change tabs or start capturing without another occlusion transition.
      const next = new Set(eligible)
      for (const id of before ?? []) if (shown.includes(id)) next.add(id)
      for (const id of eligible) if (!before?.has(id) || !this.away.has(id)) this.left(id)
      this.hiddenWindows.set(w.id, next)
    }
    for (const id of this.hiddenWindows.keys()) if (!liveIds.has(id)) this.hiddenWindows.delete(id)
    if (!this.video && !this.doc && !this.opening.size && tabs.hasLiveTabs()) this.findOwner()
    this.idle = !busy && this.unclaimed === null
  }

  /** Embedded players don't report their pop-out, and a popup's can't be adopted. One look at a time, less often without a match. */
  private findOwner(): void {
    const nativeId = this.findNative()
    if (nativeId !== this.unclaimed) {
      this.unclaimed = nativeId
      this.scanPasses = this.nextScan = 0
    }
    if (nativeId === null || Date.now() < this.nextScan) return
    this.nextScan = Infinity
    void this.adopt().finally(() => {
      if (this.unclaimed === nativeId) this.nextScan = Date.now() + Math.min(30_000, WATCH_MS * 2 ** this.scanPasses++)
    })
  }

  // ---------------------------------------------------------------------------
  // Video
  // ---------------------------------------------------------------------------

  private async open(tabId: string, auto: boolean): Promise<void> {
    const wc = tabs.view(tabId)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed() || tabs.get(tabId)?.crashed || this.opening.has(tabId) || this.video?.tabId === tabId) return
    const source = wc.mainFrame
    const cancelled = (): boolean => auto && (!!this.doc || !!this.video || !this.canAutoEnter(tabId) || tabs.view(tabId)?.webContents.mainFrame !== source)
    if (cancelled()) return
    // A pending page promise can outlive its document. Its eventual reply must not affect a newer request.
    const current = (): boolean => this.opening.get(tabId) === finish
    const finish = (): void => {
      if (!current()) return
      clearTimeout(deadline)
      this.opening.delete(tabId)
      wc.off('destroyed', finish)
      if (tabs.view(tabId)?.webContents === wc && this.video?.tabId !== tabId && this.doc?.tabId !== tabId && !this.documentRequested(tabId)) this.setThrottling(tabId, true)
    }
    // A paused renderer cannot run its own timeout. Always release the decoding exemption and allow another try.
    const deadline = setTimeout(finish, PIP_REQUEST_MS)
    this.opening.set(tabId, finish)
    wc.once('destroyed', finish)
    this.setThrottling(tabId, false)
    try {
      const native = nativeWindows()
      const known = new Set(native?.list().map((w) => w.id))
      let found: { frame: WebFrameMain; width: number; height: number } | null = null
      for (const frame of source.framesInSubtree) {
        if (cancelled()) return
        const size = (await frame.executeJavaScript(REQUEST(auto), true).catch(() => null)) as { width: number; height: number } | null
        if (!current()) return
        if (size) {
          found = { frame, ...size }
          break
        }
      }
      if (!found || !native) return
      // The user may have returned or a site window may have opened while Chromium was creating the video panel.
      let nativeId: number | null = null
      for (let i = 0; i < 20 && nativeId === null && !cancelled(); i++) {
        nativeId = this.findNative(known)
        if (nativeId === null) await new Promise((r) => setTimeout(r, 15))
        if (!current()) return
      }
      if (cancelled()) {
        if (!found.frame.isDestroyed() && !found.frame.detached) found.frame.executeJavaScript(EXIT, false).catch(() => undefined)
        return
      }
      if (nativeId !== null) this.begin(tabId, found.frame, nativeId, found.width / found.height)
    } finally {
      finish()
    }
  }

  /** Takes over a picture-in-picture window a page opened itself. */
  private async adopt(reportedTab?: string): Promise<void> {
    const nativeId = this.findNative()
    if (nativeId === null) return
    const scan = ++this.adoptionScan
    // The player has usually been playing, so its tab goes first.
    const played = (id: string): number => Number(!!tabs.get(id)?.media)
    for (const tabId of reportedTab ? [reportedTab] : tabs.liveTabIds().sort((a, b) => played(b) - played(a))) {
      const wc = tabs.view(tabId)?.webContents
      if (!wc || wc.isDestroyed() || wc.isCrashed()) continue
      for (const frame of wc.mainFrame.framesInSubtree) {
        if (wc.isDestroyed() || wc.isCrashed() || tabs.get(tabId)?.crashed || tabs.view(tabId)?.webContents !== wc) break
        if (frame.isDestroyed() || frame.detached || this.checkingVideo.has(frame)) continue
        let timer: NodeJS.Timeout | undefined
        const settled = await Promise.race([
          this.adoptFrame(tabId, wc, frame, nativeId),
          new Promise<boolean>((resolve) => { timer = setTimeout(resolve, PROBE_MS, false) })
        ])
        clearTimeout(timer)
        if (settled || scan !== this.adoptionScan) return
      }
    }
  }

  /** True when there is nothing left to look for. A late answer still counts. */
  private async adoptFrame(tabId: string, wc: WebContents, frame: WebFrameMain, nativeId: number): Promise<boolean> {
    this.checkingVideo.add(frame)
    let st: VideoInfo | null = null
    try {
      st = (await frame.executeJavaScript(STATE, false)) as VideoInfo | null
    } catch {
      // A subframe may disappear between enumeration and the probe.
    } finally {
      this.checkingVideo.delete(frame)
    }
    if (this.video || this.doc || this.opening.size || this.quitting) return true
    if (!st || frame.isDestroyed() || frame.detached || wc.isDestroyed() || wc.isCrashed() || tabs.get(tabId)?.crashed || tabs.view(tabId)?.webContents !== wc) return false
    if (this.findNative() === nativeId) this.begin(tabId, frame, nativeId, st.width / st.height)
    return true
  }

  /** Chromium's picture-in-picture window: a frameless widget window at the floating level that is not one of ours. */
  private findNative(known?: Set<number>): number | null {
    const native = nativeWindows()
    if (!native) return null
    if (!known && native.findPip) return native.findPip(this.video?.nativeId ?? -1)
    const candidates = native.list().filter((w) => w.visible && w.level === 3 && w.className.startsWith('NativeWidgetMacFrameless') && w.id !== this.video?.nativeId)
    return (candidates.find((w) => known && !known.has(w.id)) ?? candidates.find((w) => !known || w.title === 'Picture in Picture'))?.id ?? null
  }

  private setThrottling(tabId: string, on: boolean): void {
    const wc = tabs.view(tabId)?.webContents
    if (!wc || wc.isDestroyed()) return
    if (!on) tabs.finishFirstPaint(wc)
    if (wc.getBackgroundThrottling() !== on) wc.setBackgroundThrottling(on)
  }

  private begin(tabId: string, frame: WebFrameMain, nativeId: number, aspect: number): void {
    const native = nativeWindows()
    if (!native) return
    if (this.doc) this.closeDocument()
    if (this.video) this.teardown()
    // Keep the source tab decoding video frames even while its window is occluded on another Space or screen.
    this.setThrottling(tabId, false)
    const overlay = this.ensureOverlay()
    const rect = this.restingRect(aspect, tabId)
    native.tune(nativeId, { inert: true, radius: RADIUS, shadow: true, allSpaces: true })
    native.setFrame(nativeId, rect.x, rect.y, rect.width, rect.height)
    overlay.win.setBounds(rect)
    overlay.win.showInactive()
    // Order Chromium's video window directly beneath the overlay so it immediately joins the active Space/screen.
    native.tune(nativeId, { below: overlay.id })
    this.video = { tabId, frame, nativeId, aspect, misses: 0 }
    this.setState({ tabId, kind: 'video', host: hostName(tabs.get(tabId)), playing: true, time: 0, duration: 0, at: Date.now() })
    this.pollTimer = setInterval(() => void this.poll(), 250)
    this.hoverTimer = setInterval(() => this.trackPointer(), 80)
    void this.poll()
  }

  private async poll(): Promise<void> {
    const session = this.video
    const native = nativeWindows()
    if (!session || !native) return
    const frame = native.frame(session.nativeId)
    let st: VideoInfo | null = null
    if (frame) {
      if (session.polling) return
      session.polling = true
      try {
        st = (await session.frame.executeJavaScript(STATE, false)) as VideoInfo | null
      } catch {
        // A removed subframe can disappear while its video is still floating.
      } finally {
        session.polling = false
      }
    }
    if (session !== this.video) return
    // Chromium moves or resizes its window again on video/screen changes; keep it aligned and on the active Space beneath the overlay.
    const bounds = this.overlay?.win.getBounds()
    if (frame && bounds && (frame.x !== bounds.x || frame.y !== bounds.y || frame.width !== bounds.width || frame.height !== bounds.height)) this.applyRect(bounds)
    else if (frame && frame.onActiveSpace === false && this.overlay && !this.overlay.win.isDestroyed()) native.tune(session.nativeId, { allSpaces: true, below: this.overlay.id })
    // Chromium's own controls showed through once, which no later attempt brought back; kept deaf in case it re-arms its view.
    native.tune(session.nativeId, { inert: true })
    if (!st) {
      // One miss is normal while a site swaps its video; two means picture in picture is over.
      if (++session.misses >= 2) this.teardown()
      return
    }
    session.misses = 0
    const aspect = st.width / st.height
    if (st.width && st.height && Math.abs(aspect - session.aspect) > 0.01) {
      this.cancelVideoPlacement()
      session.aspect = aspect
      this.applyRect(this.restingRect(aspect, session.tabId))
    }
    this.setState({ tabId: session.tabId, kind: 'video', host: hostName(tabs.get(session.tabId)), playing: st.playing, time: st.time, duration: st.duration, at: Date.now() })
  }

  private setState(state: PipState | null): void {
    this.state = state
    const wc = this.overlay?.view.webContents
    if (wc && !wc.isDestroyed()) wc.send('pipState', state)
  }

  /**
   * Web views get no hover events while another app is in front, so the pointer is followed from here. As in Arc the
   * controls also go away once the pointer has rested for three seconds.
   */
  private trackPointer(): void {
    const overlay = this.overlay
    if (!overlay || overlay.win.isDestroyed()) return
    const p = screen.getCursorScreenPoint()
    const now = Date.now()
    if (p.x !== this.pointer.x || p.y !== this.pointer.y) this.pointer = { x: p.x, y: p.y, movedAt: now }
    const b = overlay.win.getBounds()
    const over = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
    const inside = !!this.videoGesture || (over && now - this.pointer.movedAt < IDLE_MS)
    if (inside === this.hovered) return
    this.hovered = inside
    overlay.view.webContents.send('pipHover', inside)
  }

  private run(body: string): void {
    const frame = this.video?.frame
    if (frame && !frame.isDestroyed() && !frame.detached) frame.executeJavaScript(body, true).catch(() => undefined)
  }

  /**
   * return: the tab is visible again. close: stop watching (pauses, like closing Chrome's window). minimize: keep
   * listening without the window. backToTab: show the tab.
   */
  private async leave(mode: 'return' | 'close' | 'minimize' | 'backToTab'): Promise<void> {
    const session = this.video
    if (!session) return
    if (mode === 'close' || mode === 'minimize') this.dismissed.add(session.tabId)
    // Keep pause and exit in the same renderer task. An exit can otherwise clear the element before pause runs.
    this.run(mode === 'close' ? onVideo('v.pause(); document.exitPictureInPicture().catch(() => {})') : EXIT)
    this.teardown()
    if (mode === 'backToTab') this.showTab(session.tabId)
  }

  private teardown(rendererGone = false): void {
    const session = this.video
    if (!session) return
    this.video = null
    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.hoverTimer) clearInterval(this.hoverTimer)
    this.pollTimer = this.hoverTimer = null
    this.cancelVideoPlacement()
    this.hovered = false
    if (this.overlay && !this.overlay.win.isDestroyed()) {
      this.overlay.view.webContents.send('pipHover', false)
      this.overlay.win.hide()
    }
    this.setState(null)
    this.setThrottling(session.tabId, true)
    if (!rendererGone) void tabs.refreshMedia(session.tabId)
  }

  private showTab(tabId: string): void {
    if (this.quitting || windows.quitting) return
    const tab = tabs.get(tabId)
    if (!tab) return
    const rowId = tabs.rowId(tabId)
    const canRestore = (w: BrowserWindowController): boolean => !w.win.isDestroyed() && !!w.state &&
      (tab.windowScope === null ? w.kind === 'main' : w.id === tab.windowScope) && w.pageId(rowId) === tabId
    let win = sourceWindow(tabId)
    if (!win || !canRestore(win)) {
      // A regular page survives its window. Only an explicit return may need a new home for it.
      if (tab.windowScope !== null) return
      win = windows.all().find(canRestore) ?? windows.createMain({ blank: true, spaceId: tab.spaceId ?? undefined })
    }
    win.activateTab(tabId)
    app.focus({ steal: true })
    win.reveal('tab')
    this.returned(tabId)
  }

  // ---------------------------------------------------------------------------
  // Placement
  // ---------------------------------------------------------------------------

  private placement(): PipPlacement {
    return store.state.settings.pipPlacement ?? DEFAULT_PLACEMENT
  }

  /** The screen a pop-out belongs on: the one it was left on, else the one showing its tab. */
  private workArea(tabId?: string, placement: PipPlacement = this.placement()): Rectangle {
    const displays = screen.getAllDisplays()
    const saved = displays.find((d) => d.id === placement.displayId)
    if (saved) return saved.workArea
    const source = tabId ? sourceWindow(tabId)?.win : null
    return (source && !source.isDestroyed() ? screen.getDisplayMatching(source.getBounds()) : screen.getPrimaryDisplay()).workArea
  }

  /** Where a picture of this shape opens: where the pop-out was left, fitted inside the size it had. */
  private restingRect(aspect: number, tabId?: string): Rectangle {
    const placement = this.placement()
    const area = this.workArea(tabId, placement)
    const known = screen.getAllDisplays().some((d) => d.id === placement.displayId)
    const size = sizeFor(fitInside(placement, aspect), aspect, area)
    return clampInto(area, { x: known && placement.x !== undefined ? placement.x : area.x + MARGIN, y: known && placement.y !== undefined ? placement.y : area.y + MARGIN, ...size })
  }

  // An old gesture must not move the picture, or save a stale placement, after a newer gesture or monitor change.
  private cancelVideoPlacement(): void {
    if (this.animTimer) clearInterval(this.animTimer)
    if (this.videoGesture) clearInterval(this.videoGesture.timer)
    if (this.scaleSaveTimer) clearTimeout(this.scaleSaveTimer)
    this.videoGesture = null
    this.animTimer = this.scaleSaveTimer = null
  }

  private refitDisplays(): void {
    if ((!this.doc && !this.video) || !screen.getAllDisplays().length) return
    if (this.doc && !this.doc.win.isDestroyed()) this.doc.refit()
    if (!this.video || !this.overlay || this.overlay.win.isDestroyed()) return
    this.cancelVideoPlacement()
    const bounds = this.overlay.win.getBounds()
    const area = screen.getDisplayMatching(bounds).workArea
    this.applyRect(clampInto(area, { ...bounds, ...sizeFor(bounds.width, this.video.aspect, area) }))
  }

  private applyRect(rect: Rectangle): void {
    if (!this.overlay || this.overlay.win.isDestroyed()) return
    this.overlay.win.setBounds(rect)
    if (this.video) {
      const native = nativeWindows()
      native?.setFrame(this.video.nativeId, rect.x, rect.y, rect.width, rect.height)
      native?.tune(this.video.nativeId, { allSpaces: true, below: this.overlay.id })
    }
  }

  private animateTo(target: Rectangle): void {
    const overlay = this.overlay
    if (!overlay) return
    if (this.animTimer) clearInterval(this.animTimer)
    this.animTimer = null
    if (systemPreferences.getAnimationSettings().prefersReducedMotion) return this.applyRect(target)
    const from = overlay.win.getBounds()
    if (from.x === target.x && from.y === target.y && from.width === target.width && from.height === target.height) return
    const started = Date.now()
    this.animTimer = setInterval(() => {
      const t = Math.min(1, (Date.now() - started) / SETTLE_MS)
      const e = 1 - Math.pow(1 - t, 3)
      const mix = (a: number, b: number): number => round(a + (b - a) * e)
      this.applyRect({ x: mix(from.x, target.x), y: mix(from.y, target.y), width: mix(from.width, target.width), height: mix(from.height, target.height) })
      if (t >= 1 && this.animTimer) {
        clearInterval(this.animTimer)
        this.animTimer = null
      }
    }, 8)
  }

  /** The pop-out stays where it is dropped; only what hangs over the screen's margins eases back inside. */
  private settle(kind: 'drag' | 'resize'): void {
    // Pointer release can arrive after a display change or a different gesture took over.
    if (this.videoGesture?.kind !== kind) return
    this.cancelVideoPlacement()
    const overlay = this.overlay
    if (!overlay || !this.video) return
    const bounds = overlay.win.getBounds()
    const display = screen.getDisplayMatching(bounds)
    const rect = clampInto(display.workArea, { ...bounds, ...sizeFor(bounds.width, this.video.aspect, display.workArea) })
    const placement: PipPlacement = { ...rect, displayId: display.id }
    store.update((s) => (s.settings.pipPlacement = placement))
    this.animateTo(rect)
  }

  private ensureOverlay(): NonNullable<PictureInPicture['overlay']> {
    if (this.overlay && !this.overlay.win.isDestroyed()) return this.overlay
    const win = new BaseWindow({
      ...MIN_SIZE,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      roundedCorners: false,
      // The page's own rim resizes it (`resize` below). The window's own edges are 3 pt deep and show no resize cursor.
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      acceptFirstMouse: true,
      // A panel takes clicks and keys without bringing OpenArc's other windows forward; `noActivate` below keeps the app itself back.
      type: 'panel'
    })
    // One level above Chromium's window, which floats: the controls stay over the picture without the two being tied.
    win.setAlwaysOnTop(true, 'floating', 1)
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    win.excludedFromShownWindowsMenu = true
    const view = new WebContentsView({ webPreferences: { preload: preloadPath('shell'), sandbox: true, contextIsolation: true, backgroundThrottling: false } })
    view.setBackgroundColor('#00000000')
    const controls = view.webContents
    lockUiView(controls)
    // Chromium's own panel ignores input permanently. Return the video to its page if our controls die.
    const lostControls = (): void => {
      if (this.overlay?.win !== win || win.isDestroyed()) return
      this.overlay = null
      void this.leave('return')
      win.destroy()
    }
    controls.once('render-process-gone', lostControls)
    controls.once('destroyed', lostControls)
    controls.loadURL(uiUrl('pip', { kind: 'video' })).catch(lostControls)
    controls.on('did-finish-load', () => {
      if (this.overlay?.win !== win) return
      controls.send('pipState', this.state)
      controls.send('pipHover', this.hovered)
    })
    win.contentView.addChildView(view)
    const fit = (): void => {
      const { width, height } = win.getBounds()
      view.setBounds({ x: 0, y: 0, width, height })
      const b = win.getBounds()
      if (this.video) nativeWindows()?.setFrame(this.video.nativeId, b.x, b.y, b.width, b.height)
    }
    win.on('resize', fit)
    win.once('closed', () => {
      controls.off('render-process-gone', lostControls)
      controls.off('destroyed', lostControls)
      if (this.overlay?.win === win) {
        this.overlay = null
        this.teardown()
      }
      if (!controls.isDestroyed()) controls.close()
    })
    win.on('close', (event) => {
      // ⌘W on the pop-out closes picture in picture, not the reusable window.
      if (!this.video || this.quitting) return
      event.preventDefault()
      void this.leave('close')
    })
    fit()
    this.overlay = { win, view, id: nativeWindowId(win) }
    // As in Arc, using the pop-out leaves the app that is in front where it is.
    nativeWindows()?.tune(this.overlay.id, { noActivate: true, noAnimation: true, rimCursors: [GRAB.side, GRAB.corner] })
    return this.overlay
  }

  // ---------------------------------------------------------------------------
  // The pop-outs' own controls
  // ---------------------------------------------------------------------------

  currentState(wc: WebContents): PipState | null {
    if (this.doc && wc === this.doc.chrome.webContents) {
      const host = hostName(tabs.get(this.doc.tabId))
      return { tabId: this.doc.tabId, kind: 'document', host, chat: CHAT_HOSTS.has(host), playing: false, time: 0, duration: 0, at: Date.now() }
    }
    return this.state
  }

  command(wc: WebContents, command: 'toggle' | 'seekBy' | 'seekTo' | 'backToTab' | 'close' | 'minimize' | 'chat' | 'wake', value = 0): void {
    if (this.doc && wc === this.doc.chrome.webContents) {
      const { tabId, page } = this.doc
      this.doc.touched = true
      if (command === 'chat' && page.webContents && !page.webContents.isDestroyed()) {
        page.webContents.focus()
        for (const type of ['keyDown', 'keyUp'] as const) page.webContents.sendInputEvent({ type, keyCode: 'c', modifiers: ['control', 'meta'] })
      }
      if ((command === 'close' || command === 'minimize') && this.away.has(tabId)) this.dismissed.add(tabId)
      if (command === 'close' || command === 'minimize' || command === 'backToTab') this.closeDocument()
      if (command === 'backToTab') this.showTab(tabId)
      return
    }
    if (!this.video || wc !== this.overlay?.view.webContents || command === 'chat') return
    if (command === 'wake') {
      this.pointer.movedAt = Date.now()
      return this.trackPointer()
    }
    const seconds = Number(value) || 0
    if (command === 'toggle') this.run(onVideo('v.paused ? v.play() : v.pause()'))
    else if (command === 'seekBy') this.run(onVideo(`v.currentTime = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : Infinity, v.currentTime + ${seconds}))`))
    else if (command === 'seekTo') this.run(onVideo(`v.currentTime = Math.max(0, ${seconds})`))
    else void this.leave(command)
    if (command === 'toggle' || command === 'seekBy' || command === 'seekTo') setTimeout(() => void this.poll(), 60)
  }

  drag(wc: WebContents, phase: 'start' | 'end'): void {
    const overlay = this.overlay
    if (!overlay || wc !== overlay.view.webContents || !this.video) return
    if (phase === 'end') return this.settle('drag')
    this.cancelVideoPlacement()
    const start = screen.getCursorScreenPoint()
    const from = overlay.win.getBounds()
    const timer = setInterval(() => {
      const p = screen.getCursorScreenPoint()
      const raw = { x: from.x + p.x - start.x, y: from.y + p.y - start.y }
      const l = limits(screen.getDisplayNearestPoint(p).workArea, from)
      this.applyRect({ ...from, x: pastLimit(raw.x, l.minX, l.maxX), y: pastLimit(raw.y, l.minY, l.maxY) })
    }, 8)
    this.videoGesture = { kind: 'drag', timer }
  }

  /**
   * A press on a pop-out's rim (PipApp's ResizeRim): the named sides follow the pointer and the opposite ones stay put.
   * The video keeps its shape; a call resizes freely.
   */
  resize(wc: WebContents, phase: 'start' | 'end', edge = 'se'): void {
    const sx = edge.includes('e') ? 1 : edge.includes('w') ? -1 : 0
    const sy = edge.includes('s') ? 1 : edge.includes('n') ? -1 : 0
    const follow = (from: Rectangle, sizeAt: (dx: number, dy: number) => { width: number; height: number } | null, apply: (rect: Rectangle) => void): NodeJS.Timeout => {
      const start = screen.getCursorScreenPoint()
      let previous = start
      return setInterval(() => {
        const p = screen.getCursorScreenPoint()
        if (p.x === previous.x && p.y === previous.y) return
        previous = p
        const size = sizeAt(sx * (p.x - start.x), sy * (p.y - start.y))
        if (size) apply({ x: sx < 0 ? from.x + from.width - size.width : from.x, y: sy < 0 ? from.y + from.height - size.height : from.y, ...size })
      }, 8)
    }
    const doc = this.doc
    if (doc && wc === doc.chrome.webContents) {
      const { win, least, most } = doc
      if (phase === 'end' && !doc.resizeTimer) return
      if (doc.resizeTimer) clearInterval(doc.resizeTimer)
      doc.resizeTimer = null
      if (win.isDestroyed() || doc.timer) return
      const from = win.getBounds()
      if (phase === 'end') {
        win.setBounds(clampInto(screen.getDisplayMatching(from).workArea, from))
        return doc.remember()
      }
      const within = (v: number, min: number, max: number): number => round(Math.min(Math.max(v, min), max))
      doc.resizeTimer = follow(from, (dx, dy) => ({ width: within(from.width + dx, least.width, most.width), height: within(from.height + dy, least.height, most.height) }), (rect) => !win.isDestroyed() && win.setBounds(rect))
      return
    }
    const overlay = this.overlay
    if (!overlay || wc !== overlay.view.webContents || !this.video) return
    if (phase === 'end') return this.settle('resize')
    this.cancelVideoPlacement()
    const from = overlay.win.getBounds()
    const area = screen.getDisplayMatching(from).workArea
    const timer = follow(
      from,
      (dx, dy) => {
        const aspect = this.video?.aspect
        // From a corner, the axis the pointer has moved farther along decides.
        return aspect ? sizeFor(round(from.width + (!sy || (sx && Math.abs(dx) >= Math.abs(dy * aspect)) ? dx : dy * aspect)), aspect, area) : null
      },
      (rect) => this.applyRect(rect)
    )
    this.videoGesture = { kind: 'resize', timer }
  }

  /** Pinch: resizes around the pop-out's centre. */
  scale(wc: WebContents, factor: number): void {
    const overlay = this.overlay
    if (!overlay || wc !== overlay.view.webContents || !this.video || !Number.isFinite(factor) || factor <= 0) return
    this.cancelVideoPlacement()
    const bounds = overlay.win.getBounds()
    const display = screen.getDisplayMatching(bounds)
    const size = sizeFor(bounds.width * factor, this.video.aspect, display.workArea)
    const rect = clampInto(display.workArea, { x: round(bounds.x + (bounds.width - size.width) / 2), y: round(bounds.y + (bounds.height - size.height) / 2), ...size })
    this.applyRect(rect)
    const placement: PipPlacement = { ...rect, displayId: display.id }
    this.scaleSaveTimer = setTimeout(() => {
      this.scaleSaveTimer = null
      store.update((s) => (s.settings.pipPlacement = placement))
    }, 300)
  }

  // ---------------------------------------------------------------------------
  // Calls: document picture in picture
  // ---------------------------------------------------------------------------

  isDocumentRequest(features: string): boolean {
    return features.split(',').some((f) => f.trim() === DOCUMENT_PIP_FEATURE)
  }

  // The tab may have left while a navigation was already in progress. A WebContents can outlive its initiating frame.
  private sameDocument(tabId: string, request?: DocumentRequest): boolean {
    return !!request && tabs.view(tabId)?.webContents === request.source && !request.source.isDestroyed() && !request.source.isCrashed() &&
      request.source.mainFrame === request.frame && !request.frame.isDestroyed() && !request.frame.detached
  }

  /** True shortly after the tab was asked to pop its call out; such a popup has no click behind it. */
  documentRequested(tabId: string): boolean {
    const request = this.documentRequests.get(tabId)
    return !!request && Date.now() - request.started < PIP_REQUEST_MS && this.sameDocument(tabId, request) &&
      !this.video && (!this.doc || this.inCallPanel(tabId)) && this.canAutoEnter(tabId)
  }

  /** Asks the page to open its call window, the way Chrome does when a tab with a live camera or microphone is left. */
  private requestDocument(tabId: string): void {
    const wc = tabs.view(tabId)?.webContents
    if (!wc || wc.isDestroyed() || this.doc || this.video) return
    // A window may already have been covered before the call joined. A real tab switch must retry.
    if (this.sameDocument(tabId, this.clearDocumentRequest(tabId))) wc.send('document-pip-cancel')
    // The call's next animation frame can be suspended as soon as its view is detached.
    this.setThrottling(tabId, false)
    const started = Date.now()
    const timer = setTimeout(() => {
      if (this.documentRequests.get(tabId)?.timer !== timer) return
      if (!this.cancelDocumentRequest(tabId)) return
      // A media site may register an action but decline it. Retain regular video PiP for audible playback.
      const tab = tabs.get(tabId)
      const live = tabs.liveState(tabId)
      if (!this.doc && !this.video && this.canAutoEnter(tabId) &&
          tab?.audible && tab.media?.hasVideo && !live?.capturing && !live?.sharing && !tab.url.startsWith('https://meet.google.com/')) void this.open(tabId, true)
    }, PIP_REQUEST_MS)
    this.documentRequests.set(tabId, { started, source: wc, frame: wc.mainFrame, timer })
    wc.send('document-pip-auto', this.documentHandlers.has(tabId))
  }

  private clearDocumentRequest(tabId: string) {
    const request = this.documentRequests.get(tabId)
    if (request) {
      clearTimeout(request.timer)
      this.documentRequests.delete(tabId)
    }
    return request
  }

  private cancelDocumentRequest(tabId: string): boolean {
    const request = this.clearDocumentRequest(tabId)
    if (!request || this.inCallPanel(tabId) || tabs.view(tabId)?.webContents !== request.source) return false
    const current = this.sameDocument(tabId, request)
    if (current) request.source.send('document-pip-cancel')
    if (this.doc?.tabId !== tabId && this.video?.tabId !== tabId) this.setThrottling(tabId, true)
    return current
  }

  /** Meet can omit the auxiliary document. In that case present the live tab, without cloning streams or controls. */
  meetLive(tabId: string, active: boolean): void {
    if (!active) {
      if (this.inCallPanel(tabId)) this.closeDocument()
      return
    }
    const page = tabs.view(tabId)
    if (!page || this.video || !this.canAutoEnter(tabId)) return
    if (this.doc) {
      if (this.doc.tabId !== tabId || !this.doc.auto || this.doc.borrowed || this.doc.win.isVisible()) return
    } else if (!this.documentRequested(tabId)) return
    this.createDocumentWindow(tabId, { width: 300, height: 528 }, '', '', page)
  }

  resetTab(tabId: string, rendererGone = false): void {
    this.opening.get(tabId)?.()
    this.documentHandlers.delete(tabId)
    this.cancelDocumentRequest(tabId)
    this.away.delete(tabId)
    this.dismissed.delete(tabId)
    for (const ids of this.hiddenWindows.values()) ids.delete(tabId)
    if (this.doc?.tabId === tabId) this.closeDocument()
    if (this.video?.tabId === tabId && (rendererGone || !tabs.view(tabId))) this.teardown(rendererGone)
  }

  /**
   * `createWindow` for the popup the page-side shim opened: hosts it in a floating window drawn like Arc's call
   * pop-out. As in Arc the size the page asks for is the whole window's (Meet 300 × 356, a test page 480 × 270), and
   * the size the pop-out was last left at comes before it.
   */
  createDocumentWindow(tabId: string, options: BrowserWindowConstructorOptions, features: string, initialUrl: string, livePage?: WebContentsView): WebContents {
    if (this.video) void this.leave('return')
    const auto = !!livePage || this.documentRequested(tabId)
    const source = tabs.view(tabId)?.webContents.mainFrame
    const cancelled = (): boolean => auto && (!this.canAutoEnter(tabId) || tabs.view(tabId)?.webContents.mainFrame !== source)
    this.closeDocument()
    this.setThrottling(tabId, false)
    // A late site request can still replace the live view within the original activation window.
    if (!livePage) this.clearDocumentRequest(tabId)
    if (!livePage && auto) tabs.view(tabId)?.webContents.send('document-pip-cancel')
    const flags = features.split(',').map(flag => flag.trim())
    const initial = flags.includes(DOCUMENT_PIP_FEATURE + '-initial')
    const noReturn = flags.includes(DOCUMENT_PIP_FEATURE + '-no-return')
    const previous = initial ? undefined : store.state.settings.callPipPlacement
    const area = this.workArea(tabId, previous ?? CALL_DEFAULT_SIZE)
    // Older versions saved the animation start position, with just four points visible.
    const saved = previous && previous.x !== area.x - previous.width + 4 && previous.x !== area.x + area.width - 4 ? previous : undefined
    const most = available(area)
    const asked = { width: Math.min(round(options.width || CALL_DEFAULT_SIZE.width), most.width), height: Math.min(round(options.height || CALL_DEFAULT_SIZE.height), most.height) }
    const size = { width: Math.min(saved?.width ?? asked.width, most.width), height: Math.min(saved?.height ?? asked.height, most.height) }
    const least = { width: Math.min(asked.width, size.width), height: Math.min(asked.height, size.height) }
    const originalLeast = { ...least }
    const known = screen.getAllDisplays().some((d) => d.id === saved?.displayId)
    const rect = clampInto(area, { x: known && saved?.x !== undefined ? saved.x : area.x + MARGIN, y: known && saved?.y !== undefined ? saved.y : area.y + MARGIN, ...size })
    const native = nativeWindows()
    const win = new BaseWindow({
      ...rect,
      minWidth: least.width,
      minHeight: least.height,
      maxWidth: most.width,
      maxHeight: most.height,
      show: false,
      frame: false,
      // As for the video pop-out: the rim around the page resizes it (`resize`), and shows the cursors for it.
      resizable: false,
      // The native helper rounds the window to Arc's 6 pt continuous corners; without it macOS rounds it.
      roundedCorners: !native,
      backgroundColor: '#131314',
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      acceptFirstMouse: true,
      type: 'panel'
    })
    win.setAlwaysOnTop(true, 'floating')
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    win.excludedFromShownWindowsMenu = true
    native?.tune(nativeWindowId(win), { allSpaces: true, radius: RADIUS, shadow: true, noActivate: true, noAnimation: true, rimCursors: [GRAB.callSide, GRAB.corner, CALL_PAGE.x, CALL_PAGE.y, CALL_PAGE.x, CALL_PAGE.x] })
    // Electron passes the popup's own WebContents here; the type leaves it out.
    const page = livePage ?? new WebContentsView({
      webContents: (options as BrowserWindowConstructorOptions & { webContents: WebContents }).webContents,
      webPreferences: options.webPreferences
    })
    page.webContents.setBackgroundThrottling(false)
    if (livePage) {
      windows.detachView(page)
      page.setVisible(true)
    } else {
      // As in Chrome, the call window can't navigate (past the blank document the shim starts it on), and links it opens
      // go to the browser window.
      page.webContents.on('will-navigate', (event, url) => {
        if (url !== initialUrl || page.webContents.getURL() === initialUrl) event.preventDefault()
      })
      const consumeActivation = popupActivation(page.webContents)
      page.webContents.on('content-bounds-updated', (event, bounds) => {
        // Chromium reports both moveTo and resizeTo here. Only the user can position the panel.
        event.preventDefault()
        if (this.doc !== session || win.isDestroyed() || session.resizeTimer || !win.isVisible()) return
        const from = win.getBounds()
        if (bounds.x !== from.x || bounds.y !== from.y || !consumeActivation()) return
        const width = Math.max(least.width, Math.min(bounds.width, most.width))
        const height = Math.max(least.height, Math.min(bounds.height, most.height))
        if (width === from.width && height === from.height) return
        if (session.timer) {
          clearInterval(session.timer)
          session.timer = null
        }
        win.setBounds(clampInto(screen.getDisplayMatching(from).workArea, { ...from, width, height }))
        session.remember()
      })
      page.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url) && consumeActivation()) {
          // The user can switch profiles while the floating call remains open.
          const owner = sourceWindow(tabId)
          const row = tabs.get(tabs.rowId(tabId))
          if (owner && row) {
            const spaceId = row.location === 'favorite' ? favoriteSpaceId(row, owner.state) : row.spaceId ?? undefined
            if (spaceId || owner.kind !== 'main') owner.newTab({ url, spaceId, afterTabId: tabId, linkSource: tabId })
          }
        }
        return { action: 'deny' }
      })
    }
    const chrome = new WebContentsView({ webPreferences: { preload: preloadPath('shell'), sandbox: true, contextIsolation: true, backgroundThrottling: false } })
    chrome.setBackgroundColor('#131314')
    lockUiView(chrome.webContents)
    const host = hostName(tabs.get(tabId))
    chrome.webContents.loadURL(uiUrl('pip', { kind: 'document', host, chat: CHAT_HOSTS.has(host) ? '1' : '0', noReturn: noReturn ? '1' : '0' }))
    win.contentView.addChildView(chrome)
    win.contentView.addChildView(page)
    const fit = (): void => {
      const [w, h] = win.getContentSize()
      chrome.setBounds({ x: 0, y: 0, width: w, height: h })
      page.setBounds({ ...CALL_PAGE, width: Math.max(1, w - CALL_PAGE.x * 2), height: Math.max(1, h - CALL_PAGE.y - CALL_PAGE.x) })
    }
    win.on('resize', fit)
    fit()
    let lastBounds = rect
    let refitting = false
    const refit = (moved = false): void => {
      const bounds = win.getBounds()
      const current = screen.getDisplayMatching(bounds).workArea
      const room = available(current)
      const changed = room.width !== most.width || room.height !== most.height
      if (moved && !changed) return
      if (session.timer) clearInterval(session.timer)
      if (session.resizeTimer) clearInterval(session.resizeTimer)
      session.timer = session.resizeTimer = null
      refitting = true
      try {
        if (changed) {
          // A move between portrait and landscape screens can shrink one axis while enlarging the other.
          win.setMinimumSize(Math.min(least.width, room.width), Math.min(least.height, room.height))
          Object.assign(most, room)
          least.width = Math.min(originalLeast.width, room.width)
          least.height = Math.min(originalLeast.height, room.height)
          win.setMaximumSize(most.width, most.height)
          win.setMinimumSize(least.width, least.height)
        }
        const target = clampInto(current, {
          ...bounds,
          width: Math.min(most.width, Math.max(least.width, bounds.width)),
          height: Math.min(most.height, Math.max(least.height, bounds.height))
        })
        if (!moved) lastBounds = target
        if (target.x !== bounds.x || target.y !== bounds.y || target.width !== bounds.width || target.height !== bounds.height) win.setBounds(target)
      } finally {
        refitting = false
      }
    }
    const remember = (): void => {
      if (refitting || session.timer || session.resizeTimer || win.isDestroyed()) return
      refit(true)
      if (initial) return
      const bounds = win.getBounds()
      if (lastBounds.x === bounds.x && lastBounds.y === bounds.y && lastBounds.width === bounds.width && lastBounds.height === bounds.height) return
      lastBounds = bounds
      const placement: PipPlacement = { ...bounds, displayId: screen.getDisplayMatching(bounds).id }
      store.update((s) => (s.settings.callPipPlacement = placement))
    }
    const session: DocumentSession = { tabId, win, page, chrome, auto, borrowed: !!livePage, touched: false, timer: null, least, most, resizeTimer: null, remember, refit }
    this.doc = session
    // A panel can become key without a click, or receive input without becoming key.
    for (const view of livePage ? [chrome] : [page, chrome]) {
      view.webContents.on('input-event', (_event, input) => {
        if (input.type === 'mouseDown' || input.type === 'touchStart' || input.type === 'keyDown' || input.type === 'rawKeyDown') session.touched = true
      })
    }
    // The page closed its window, or its tab went away.
    const sourceClosed = (): void => {
      if (!win.isDestroyed()) win.destroy()
    }
    const content = page.webContents
    const controls = chrome.webContents
    const rendererGone = (): void => {
      if (this.doc === session) this.closeDocument()
    }
    content.once('destroyed', sourceClosed)
    content.once('render-process-gone', rendererGone)
    controls.once('render-process-gone', rendererGone)
    controls.once('destroyed', rendererGone)
    if (livePage) {
      win.on('close', () => {
        if (!content.isDestroyed()) win.contentView.removeChildView(livePage)
      })
    }
    win.on('closed', () => {
      content.off('render-process-gone', rendererGone)
      controls.off('render-process-gone', rendererGone)
      controls.off('destroyed', rendererGone)
      for (const t of [session.timer, session.resizeTimer]) if (t) clearInterval(t)
      if (this.doc === session) this.doc = null
      if (livePage && this.doc?.tabId !== tabId) this.clearDocumentRequest(tabId)
      if (this.doc?.tabId !== tabId && this.video?.tabId !== tabId && !this.documentRequested(tabId)) this.setThrottling(tabId, true)
      if (!content.isDestroyed()) {
        content.removeListener('destroyed', sourceClosed)
        if (!livePage) content.close()
        else if (!content.isCrashed() && this.doc?.tabId !== tabId) {
          content.send('document-pip-cancel')
          if (!this.quitting && tabs.view(tabId) === livePage) {
            // If focus moved while the view was borrowed, let the focused window claim it last.
            const focused = windows.focused()
            for (const owner of windows.all()) if (owner !== focused) owner.restorePageView(tabId)
            focused?.restorePageView(tabId)
          }
        }
      }
      if (!controls.isDestroyed()) controls.close()
    })
    const reveal = (): void => {
      if (this.doc !== session || win.isDestroyed()) return
      if (cancelled()) return this.closeDocument()
      if (auto && !systemPreferences.getAnimationSettings().prefersReducedMotion) {
        const bounds = win.getBounds()
        this.slideIn(session, screen.getDisplayMatching(bounds).workArea, bounds)
      } else win.showInactive()
      win.on('moved', remember)
      native?.tune(nativeWindowId(win), { allSpaces: true, below: 0 })
    }
    if (livePage) {
      content.send('meet-pip-compact')
      reveal()
      return content
    }
    // Electron retains unanswered executeJavaScript requests when an empty popup closes before painting.
    content.once('did-finish-load', () => {
      if (this.doc !== session || win.isDestroyed()) return
      if (cancelled() || !source || content.isDestroyed()) return this.closeDocument()
      const frame = content.mainFrame
      const current = (): boolean => !source.isDestroyed() && !source.detached && !frame.isDestroyed() && !frame.detached &&
        !content.isDestroyed() && content.mainFrame === frame && frame.url === initialUrl &&
        this.documentOpenerId(content) === tabId && tabs.view(tabId)?.webContents.mainFrame === source
      if (!current()) return this.closeDocument()
      const ipc = frame.ipc
      const cleanup = (): void => {
        ipc.off('document-pip-painted', painted)
        win.off('closed', cleanup)
      }
      const painted = (event: Electron.IpcMainEvent): void => {
        if (event.sender !== content || event.senderFrame !== frame) return
        cleanup()
        if (this.doc !== session || win.isDestroyed()) return
        if (!current()) return this.closeDocument()
        reveal()
      }
      ipc.on('document-pip-painted', painted)
      win.once('closed', cleanup)
      try {
        frame.send('document-pip-observe')
        source.send('document-pip-ready', initialUrl)
      } catch {
        this.closeDocument()
      }
    })
    const empty = (): boolean => this.doc === session && !win.isDestroyed() && !win.isVisible()
    const recover = auto && host === 'meet.google.com' ? setTimeout(() => {
      if (!empty()) return
      if (cancelled()) return this.closeDocument()
      tabs.view(tabId)?.webContents.send('meet-pip-check')
    }, 4000) : null
    const timeout = setTimeout(() => {
      if (empty()) this.closeDocument()
    }, 5000)
    win.once('closed', () => {
      if (recover) clearTimeout(recover)
      clearTimeout(timeout)
    })
    return page.webContents
  }

  /** Arc's call pop-out comes in from the side of the screen it rests nearest to. */
  private slideIn(session: DocumentSession, area: Rectangle, rect: Rectangle): void {
    const { win } = session
    const fromLeft = rect.x + rect.width / 2 < area.x + area.width / 2
    // Arc's first frame has 4 pt of the pop-out on screen already (x -296 for one 300 wide).
    const start = fromLeft ? area.x - rect.width + 4 : area.x + area.width - 4
    win.setPosition(start, rect.y)
    win.showInactive()
    const started = Date.now()
    session.timer = setInterval(() => {
      if (win.isDestroyed()) return
      const t = Math.min(1, (Date.now() - started) / CALL_SLIDE_MS)
      win.setPosition(round(start + (rect.x - start) * (1 - Math.pow(1 - t, 3))), rect.y)
      if (t < 1 || !session.timer) return
      clearInterval(session.timer)
      session.timer = null
    }, 8)
  }

  private closeDocument(): void {
    const session = this.doc
    if (!session) return
    this.doc = null
    if (!session.win.isDestroyed()) session.win.close()
  }
}

function hostName(tab?: Tab): string {
  try {
    return new URL(tab ? shownUrl(tab) : '').hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

export const pip = new PictureInPicture()
