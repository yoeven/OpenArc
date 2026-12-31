import { app, type BaseWindow, type Rectangle } from 'electron'
import { join } from 'node:path'

interface NativeWindowInfo extends Rectangle {
  id: number
  className: string
  title: string
  level: number
  visible: boolean
  key: boolean
  /** False while the window sits on a desktop that is not the one showing. */
  onActiveSpace: boolean
}

export type ScrollPhase = 'begin' | 'end' | 'cancel' | 'momentum-begin' | 'momentum-end'

/** native/windows.m: access to this app's NSWindows, including Chromium's own that Electron has no API for. */
interface NativeWindows {
  authenticateOwner?(reason: string, done: (verified: boolean) => void): boolean
  readKeychainPassword?(service: string, account: string, done: (result: { status: 'ok' | 'denied' | 'not-found' | 'error'; value?: string }) => void): boolean
  linkSourceApp?(): string
  appBundleId?(path: string): string
  isAppRunning?(bundleId: string): boolean
  quitApp?(bundleId: string): boolean
  downloadQuarantine?(path: string, install: boolean, done: (marked: boolean) => void): boolean
  shareExtensionResources?(source: string, target: string): boolean
  showPrompt?(id: number, title: string, message: string, initial: string, done: (value: string | null) => void): boolean
  showPasswordEditor?(id: number, title: string, message: string, username: string, password: string, button: string, done: (username: string | null, password?: string) => void): boolean
  showLogin?(id: number, title: string, message: string, done: (username: string | null, password?: string) => void): boolean
  showClientCertificate?(id: number, host: string, labels: string[], done: (index: string | null) => void): boolean
  cancelPrompt?(id: number): void
  registerAutomation?(run: (command: string) => string): boolean
  setScriptWindow?(id: number, snapshot: string): void
  requestDefaultBrowser?(done: (accepted: boolean) => void): boolean
  requestScreenAccess?(): boolean
  notificationAccess?(request: boolean, done: (state: 'granted' | 'denied' | 'not-determined' | 'unavailable') => void): boolean
  locationAccess(request: boolean): 'not-determined' | 'granted' | 'denied' | 'restricted' | 'disabled'
  handlingEscape?(id: number): boolean
  list(): NativeWindowInfo[]
  findPip?(excludeId?: number): number | null
  frame(id: number): (Rectangle & { onActiveSpace?: boolean }) | null
  setFrame(id: number, x: number, y: number, width: number, height: number): boolean
  /**
   * `noActivate`: clicks reach the window without bringing the app to the front. `inert`: the window hears neither the pointer nor the keyboard, for good.
   * `below`: orders the window directly beneath another window number (or front regardless when 0), bringing it onto the active Space.
   * `rimCursors`: [side, corner] in points, then optionally the insets (left, top, right, bottom) of a view that covers the middle; shows the resize
   * cursors over that rim while the window is not key (a page's CSS cursors only show in a key window).
   */
  tune(id: number, options: { ignoresMouse?: boolean; level?: number; alpha?: number; shadow?: boolean; radius?: number; allSpaces?: boolean; noActivate?: boolean; noAnimation?: boolean; inert?: boolean; below?: number; rimCursors?: number[] }): boolean
  /** True when no part of the window is on screen: covered, minimised, hidden or on another desktop. */
  occluded(id: number): boolean
  /** The language a text is written in (NLLanguageRecognizer, on this Mac), as a BCP 47 code; null when it can't say. */
  language(text: string): { language: string; confidence: number } | null
  /** macOS trackpad scroll-gesture lifecycle boundaries (`begin`, `end`, `cancel`, `momentum-begin`, `momentum-end`). */
  watchScrollPhase?(cb: (windowId: number, phase: ScrollPhase) => void): boolean
}

let loaded: NativeWindows | null | undefined

/** Null off macOS, or if the addon can't be loaded; callers then fall back to Chromium's stock window. */
export function nativeWindows(): NativeWindows | null {
  if (loaded !== undefined) return loaded
  loaded = null
  if (process.platform !== 'darwin') return null
  // Unpackaged, the main bundle runs from out/main.
  const file = app.isPackaged ? join(process.resourcesPath, 'native', 'openarc-windows.node') : join(__dirname, '../../resources/native/openarc-windows.node')
  try {
    const mod = { exports: {} as NativeWindows }
    process.dlopen(mod, file)
    loaded = mod.exports
  } catch (err) {
    console.error('native window helper unavailable', err)
  }
  return loaded
}

export function requestScreenAccess(): boolean {
  try {
    return nativeWindows()?.requestScreenAccess?.() ?? false
  } catch {
    return false
  }
}

/** The NSWindow number of an Electron window, as the addon's ids. */
export function nativeWindowId(win: BaseWindow): number {
  return Number(win.getMediaSourceId().split(':')[1])
}
