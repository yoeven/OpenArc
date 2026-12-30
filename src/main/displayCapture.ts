import { desktopCapturer, shell, systemPreferences, webContents, type WebContents, type WebFrameMain } from 'electron'
import type { ActionMap, ScreenAccessIssue } from '@shared/actions'
import type { OverlayState, ScreenCaptureStart } from '@shared/types'
import { requestScreenAccess } from './nativeWindows'
import { livePermissionFrame, watchPermissionSource } from './permissionSource'
import { pip } from './pip'
import { store, uid } from './store'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

type DesktopType = 'screen' | 'window'
type Choice = Electron.Video & { shareAudio: boolean; frame?: WebFrameMain }
type Sources = ActionMap['screenShare.sources']
type Candidate = { tabId: string; frame: WebFrameMain; url: string }
interface Pending {
  win: BrowserWindowController
  types: DesktopType[]
  requester?: WebContents
  requestFrame?: WebFrameMain
  candidates: Map<string, Candidate>
  desktop: Map<string, Electron.Video>
  revoked?: ScreenAccessIssue
  generation: number
  systemAudio: boolean
  tabAudio: boolean
  resolve: (choice: Choice | null) => void
}

const pending = new Map<string, Pending>()
const desktopStarts = new WeakMap<WebFrameMain, { origin: string; owner: string; windowId: number; audio: boolean }>()

export function screenCaptureStarted(wc: WebContents, frame: WebFrameMain, result: ScreenCaptureStart): void {
  const start = desktopStarts.get(frame)
  if (!start) return
  desktopStarts.delete(frame)
  if (result === 'started' || (result === 'audio-unavailable' && !start.audio) || !livePermissionFrame(wc, frame) || frame.origin !== start.origin) return
  const opener = frame === wc.mainFrame ? pip.documentOpenerId(wc) : undefined
  const owner = opener ?? tabs.tabForWebContents(wc)?.id
  if (owner !== start.owner) return
  const win = windows.pageOwner(owner) ?? windows.forTab(owner)
  if (!win || win.id !== start.windowId || (!opener && !win.canPromptFor(owner))) return
  win.toast(result === 'audio-unavailable' ? 'Sharing without system audio' : 'Screen sharing couldn’t start', undefined, { screenSettings: true })
}

function liveRequest(entry: Pending): boolean {
  return !entry.requester || !entry.requestFrame || livePermissionFrame(entry.requester, entry.requestFrame)
}

function active(id: string, sender: WebContents): Pending | undefined {
  const entry = pending.get(id)
  if (entry && liveRequest(entry) && !entry.win.win.isDestroyed() && entry.win.showingRequest('screenShare', id, sender)) return entry
}

function access(): string {
  if (process.platform !== 'darwin') return 'granted'
  try {
    return systemPreferences.getMediaAccessStatus('screen')
  } catch {
    return 'unknown'
  }
}

function blockedAccess(status = access()): ScreenAccessIssue | undefined {
  if (status === 'granted') return
  return status === 'restricted' || status === 'denied' ? status : 'unknown'
}

export async function openScreenSettings(id: string, sender: WebContents): Promise<boolean> {
  if (process.platform !== 'darwin' || !active(id, sender)) return false
  const status = access()
  if (status === 'restricted') return false
  // macOS can report a first request as denied. Register this bundle before opening its privacy pane.
  if (status === 'denied' || status === 'not-determined') requestScreenAccess()
  if (!active(id, sender)) return false
  try {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    return true
  } catch {
    return false
  }
}

// Electron coalesces calls with the same options until native discovery finishes, even after a timeout or Cancel.
// Keep one alternate preview size for retries. If both are busy, show Retry without starting more captures.
const previewSizes = [{ width: 512, height: 320 }, { width: 448, height: 280 }]
const enumerating = { screen: new Set<Electron.Size>(), window: new Set<Electron.Size>() }

async function enumerateDesktop(type: DesktopType): Promise<Electron.DesktopCapturerSource[]> {
  const busy = enumerating[type]
  const thumbnailSize = previewSizes.find(size => !busy.has(size))
  if (!thumbnailSize) return []
  busy.add(thumbnailSize)
  try {
    return await desktopCapturer.getSources({ types: [type], thumbnailSize, fetchWindowIcons: type === 'window' })
  } finally {
    busy.delete(thumbnailSize)
  }
}

function retireDesktop(entry: Pending): number {
  entry.desktop.clear()
  return ++entry.generation
}

export function clearDesktopSources(requestId: string, sender: WebContents): void {
  const entry = active(requestId, sender)
  if (entry) retireDesktop(entry)
}

export async function screenSources({ requestId, type, request }: Sources[0], sender: WebContents): Promise<Sources[1]> {
  const entry = active(requestId, sender)
  const empty = (status: Sources[1]['status']): Sources[1] => ({ status, sources: [] })
  if (!entry?.types.includes(type)) return empty('cancelled')
  const generation = retireDesktop(entry)
  const valid = () => active(requestId, sender) === entry && entry.generation === generation
  let timer: NodeJS.Timeout | undefined
  try {
    let status = access()
    if (request && status === 'not-determined') {
      requestScreenAccess()
      status = access()
    }
    const blocked = blockedAccess(status)
    if (blocked) return empty(blocked)
    if (!valid()) return empty('cancelled')
    // Bound only source enumeration, never the user's permission decision. Electron has no abort API.
    const results = await Promise.race([
      enumerateDesktop(type),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10_000) })
    ])
    if (!valid()) return empty('cancelled')
    const revoked = blockedAccess()
    if (revoked) return empty(revoked)
    if (!results) return empty('timeout')
    const sources = results.filter(s => s.id.startsWith(type + ':')).map(s => ({
      id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL(), isScreen: type === 'screen', icon: s.appIcon?.toDataURL()
    }))
    for (const source of sources) {
      // A retry can enumerate the same native source. Never reuse its previous consent token.
      const { id, name } = source
      source.id = 'desktop:' + uid()
      entry.desktop.set(source.id, { id, name })
    }
    return { status: sources.length ? 'ready' : 'unavailable', sources }
  } catch {
    return empty(valid() ? blockedAccess() ?? 'unavailable' : 'cancelled')
  } finally {
    clearTimeout(timer)
  }
}

function liveTab(entry: Pending, sourceId: string): WebContents | undefined {
  const ref = entry.candidates.get(sourceId)
  if (!ref || !entry.requester || entry.requester.isDestroyed() || ref.frame.isDestroyed() || ref.frame.detached) return
  const wc = tabs.view(ref.tabId)?.webContents
  if (wc && livePermissionFrame(wc, ref.frame) && wc.session === entry.requester.session && wc.mainFrame === ref.frame && wc.getURL() === ref.url) return wc
}

export async function previewTab(id: string, sourceId: string, sender: WebContents): Promise<string | null> {
  const entry = active(id, sender)
  if (!entry) return null
  const wc = liveTab(entry, sourceId)
  if (!wc) return null
  try {
    const image = await wc.capturePage()
    if (image.isEmpty() || entry !== active(id, sender) || liveTab(entry, sourceId) !== wc) return null
    return image.resize({ width: 448 }).toDataURL()
  } catch {
    return null
  }
}

export function pickScreenSource(
  origin: string,
  types: DesktopType[] = ['screen', 'window'],
  win: BrowserWindowController | null = windows.focused(),
  systemAudio = false,
  requester?: WebContents,
  tabAudio = false,
  requestFrame?: WebFrameMain
): { cancel(): void; picked: Promise<Choice | null> } {
  const requestId = uid()
  const picked = new Promise<Choice | null>(resolve => {
    if (!win || win.win.isDestroyed()) return resolve(null)
    const candidates = new Map<string, Candidate>()
    const screenSources: NonNullable<OverlayState['screenSources']> = []
    const opener = requester && pip.documentOpenerId(requester)
    const owner = requester && (opener ?? tabs.tabForWebContents(requester)?.id)
    const current = owner && tabs.get(owner)
    if (requester && current) {
      // Peek and window-local Today pages share the regular sidebar. Resolve each row to this window's document.
      const scope = win.kind === 'main' ? null : win.id
      const ownerRow = current.sharedTabId ?? current.id
      for (const row of Object.values(store.state.tabs).sort((a, b) => b.lastActiveAt - a.lastActiveAt)) {
        if (row.id === ownerRow || row.windowScope !== scope || row.profileId !== current.profileId) continue
        const tab = tabs.get(win.pageId(row.id))
        if (!tab?.live) continue
        const wc = tabs.view(tab.id)?.webContents
        if (!wc || wc.isDestroyed() || wc.isCrashed() || wc.session !== requester.session || !/^https?:/.test(wc.getURL())) continue
        const id = 'tab:' + uid()
        candidates.set(id, { tabId: tab.id, frame: wc.mainFrame, url: wc.getURL() })
        screenSources.push({ id, name: wc.getTitle() || wc.mainFrame.origin, isTab: true, isScreen: false, thumbnail: '', icon: tab.favicon ?? undefined })
      }
    }
    pending.set(requestId, { win, types, requester, requestFrame, candidates, desktop: new Map(), generation: 0, tabAudio, systemAudio, resolve })
    win.openOverlay({
      kind: 'screenShare', tabId: owner, canShareSystemAudio: systemAudio, canShareTabAudio: tabAudio,
      permission: { requestId, origin, permission: 'display-capture', fromDocumentPip: !!opener },
      screenTypes: requester ? ['tab', 'window', 'screen'] : types,
      screenSources
    })
  })
  return { picked, cancel: () => {
    respondToScreenShare(requestId, null)
    if (win && !win.win.isDestroyed()) win.dismissRequest(requestId)
  } }
}

export function respondToScreenShare(requestId: string, id: string | null, audio = false): ActionMap['screenShare.respond'][1] {
  const entry = pending.get(requestId)
  if (!entry) return
  if (typeof id !== 'string' || !id || !liveRequest(entry)) {
    pending.delete(requestId)
    return entry.resolve(null)
  }
  const source = entry.desktop.get(id)
  // A late click from a previous list cannot dismiss the current picker.
  if (!source && id.startsWith('desktop:')) return entry.revoked ?? 'unavailable'
  if (source) {
    const blocked = blockedAccess()
    if (blocked) {
      // Keep the picker open but invalidate all previews until the user retries.
      retireDesktop(entry)
      entry.revoked = blocked
      return blocked
    }
  }
  pending.delete(requestId)
  if (source) return entry.resolve({ ...source, shareAudio: entry.systemAudio && source.id.startsWith('screen:') && audio === true })
  const wc = liveTab(entry, id)
  entry.resolve(wc ? { id, name: wc.getTitle(), frame: wc.mainFrame, shareAudio: entry.tabAudio && audio === true } : null)
}

export async function chooseDisplay(request: Electron.DisplayMediaRequestHandlerHandlerRequest): Promise<Electron.Streams | null> {
  const frame = request.frame
  if (!request.videoRequested || !frame || frame.isDestroyed() || frame.detached) return null
  const wc = webContents.fromFrame(frame)
  if (!wc || !livePermissionFrame(wc, frame)) return null
  const origin = frame.origin
  if (!origin || origin === 'null' || (request.securityOrigin !== origin && request.securityOrigin !== origin + '/')) return null
  const openerId = frame === wc.mainFrame ? pip.documentOpenerId(wc) : undefined
  const owner = openerId ?? tabs.tabForWebContents(wc)?.id
  const win = owner ? windows.pageOwner(owner) ?? windows.forTab(owner) : windows.forContents(wc)
  const supportsAudio = process.platform === 'win32' || (process.platform === 'darwin' && parseInt(process.getSystemVersion(), 10) >= 13)
  const picker = pickScreenSource(origin, ['screen', 'window'], win, request.audioRequested && supportsAudio, wc, request.audioRequested, frame)
  let cancelled = false
  const stop = watchPermissionSource(wc, frame, () => {
    cancelled = true
    picker.cancel()
  })
  try {
    const source = await picker.picked
    desktopStarts.delete(frame)
    if (!source || cancelled || request.frame !== frame || !livePermissionFrame(wc, frame) || frame.origin !== origin) return null
    if (openerId && pip.documentOpenerId(wc) !== openerId) return null
    // Electron checks for the presence of the audio key. Even audio: undefined rejects a video-only choice.
    const streams: Electron.Streams = { video: source.frame ?? { id: source.id, name: source.name } }
    if (source.shareAudio) {
      streams.audio = source.frame ?? 'loopback'
      if (source.frame) streams.enableLocalEcho = true
    }
    // Native capture starts only after the picker closes. Match one result to this desktop choice.
    if (!source.frame && win && owner && process.platform === 'darwin') {
      desktopStarts.set(frame, { origin, owner, windowId: win.id, audio: source.shareAudio })
    }
    return streams
  } finally {
    stop()
  }
}
