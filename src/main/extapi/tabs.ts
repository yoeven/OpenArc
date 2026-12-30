import { ipcMain, type WebContents, type WebFrameMain } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { Tab } from '@shared/types'
import { chromeUrlFor, internalUrlFor } from '@shared/urls'
import { declaredPermissions } from '../extensionAccess'
import { isDeferredRecoveryTab } from '../startupRecovery'
import { favoriteSpaceId, newTab, restrictSplitSelections, store } from '../store'
import { tabs, type ClosedTab } from '../tabs'
import { windows, type BrowserWindowController } from '../windows'
import { frameAddress, matchesAny, patternTest, sawLeaving, wasInvoked, type ApiEvent, type ExtApi } from './core'

/**
 * chrome.tabs, chrome.windows, chrome.tabGroups and chrome.sessions over OpenArc's own tabs.
 *
 * Chrome's model is a strip of tabs per window. OpenArc's is a sidebar: Favorites, then each Space's pinned tabs and
 * folders, then its Today tabs, shared by every main window. What an extension is shown:
 *
 * - A tab is every Today tab, and every pinned tab or Favorite that is loaded or asleep. One that was never opened is a
 *   bookmark, as in Arc, and no tab. Closing a pinned tab unloads it, so to the extension it is removed.
 * - Its id is the id of its page (`webContents.id`), because Electron's own extension code (messaging, scripting, the
 *   `sender.tab` of a message) uses that. A sleeping tab keeps the id of the page it had; when it wakes, the page is a
 *   new one and `tabs.onReplaced` says so. The old id still finds the tab.
 * - Each independent document of a shared Today row has its own id and window. Its pin and position belong to the row.
 *   A single document belongs to the window showing it, else the one it was last put in.
 * - Its index counts the extension's own profile only, in sidebar order. A Little OpenArc window is a `popup` window.
 * - Events come from comparing two such pictures whenever the store changes, so the user's own clicks and drags reach
 *   extensions exactly as an extension's calls do.
 */

type Win = BrowserWindowController
type Json = Record<string, unknown>

interface Row extends Pick<Tab, 'location' | 'spaceId' | 'folderId' | 'order' | 'windowScope' | 'splitId'> {
  key: string
  id: number
  windowId: number
  index: number
  active: boolean
  highlighted: boolean
  pinned: boolean
  url: string
  pendingUrl?: string
  title: string
  titled: boolean
  /** How many navigations the tab has committed. */
  commits: number
  favIconUrl?: string
  status: 'unloaded' | 'loading' | 'complete'
  discarded: boolean
  autoDiscardable: boolean
  audible: boolean
  muted: boolean
  mutedBy?: string
  mutedByUser: boolean
  openerTabId?: number
  lastAccessed: number
  zoom: number
  width: number
  height: number
}
interface WinRow {
  id: number
  focused: boolean
  top: number
  left: number
  width: number
  height: number
  incognito: boolean
  type: 'normal' | 'popup'
  state: 'normal' | 'minimized' | 'maximized' | 'fullscreen'
  alwaysOnTop: boolean
}
interface Shot {
  rows: Map<string, Row>
  order: Map<number, string[]>
  windows: Map<number, WinRow>
  focus: Map<number, string | null>
}

function emptyShot(): Shot {
  return { rows: new Map(), order: new Map(), windows: new Map(), focus: new Map() }
}

// Shared by every profile: a tab or window id means one thing in the whole app.
const idsByKey = new Map<string, number[]>()
const keyById = new Map<number, string>()
let unloadedIds = 1_000_000_000
/** The main window a shared tab counts as being in. */
const home = new Map<string, number>()
/** Windows made with chrome.windows.create: removing one closes the tabs in it, as the extension expects. */
const extensionWindows = new Set<number>()
const closingWindows = new Set<number>()
const highlights = new Map<number, Set<string>>()
const openers = new Map<string, string>()
/** Who muted or unmuted a tab last: an extension (with what it set), or the user once the tab's state no longer agrees. */
const mutedBy = new Map<string, { extensionId: string; muted: boolean }>()
const mutedByUser = new Set<string>()
const zoomSettings = new Map<string, { mode: string; scope: string }>()
/** Stylesheets put into frames with tabs.insertCSS: what was inserted where, to the name the frame knows it by. */
const sheetsByPage = new WeakMap<WebContents, Map<string, string>>()
const cssWaits = new Map<string, () => void>()
let cssCount = 0
ipcMain.on('openarc-extension-css-done', (_event, token: string) => {
  cssWaits.get(token)?.()
  cssWaits.delete(token)
})

/** Pages seen loading, to tell a new page that hasn't started from one that failed. */
const started = new WeakSet<WebContents>()

const STATE_WITH_BOUNDS = "Invalid value for state. Minimized, maximized, and fullscreen states cannot be combined with 'left', 'top', 'width', or 'height'."
// OpenArc, as Arc, has Spaces and folders and no tab groups. This is Chromium's own error for a window whose tabs can't be grouped.
const NO_GROUPS = 'Grouping is not supported by tabs in this window.'

const isTab = (tab: Tab): boolean => tab.windowScope !== null || (!isDeferredRecoveryTab(tab) && (tab.location === 'today' || tab.live || tab.crashed || !!tab.asleep))

// A tab opened and closed between broadcasts can be absent from both store snapshots.
const newKeys = new Set<string>()
function idFor(tab: Tab): number {
  const ids = idsByKey.get(tab.id)
  const had = ids?.at(-1)
  const id = tab.webContentsId ?? had ?? unloadedIds++
  if (id !== had) {
    if (ids) ids.push(id)
    else {
      idsByKey.set(tab.id, [id])
      newKeys.add(tab.id)
    }
    keyById.set(id, tab.id)
  }
  return id
}

function forgetClosedTab(key: string): void {
  const tab = store.state.tabs[key]
  if (tab && isTab(tab)) return
  for (const id of idsByKey.get(key) ?? []) keyById.delete(id)
  for (const map of [idsByKey, home, openers, mutedBy, zoomSettings]) map.delete(key)
  for (const lit of highlights.values()) lit.delete(key)
  mutedByUser.delete(key)
  if (!tab) tabs.keepAwake.delete(key)
}

type WindowEvent = 'focus' | 'blur' | 'bounds'
type Observer = (w: Win, event: WindowEvent) => void
const watched = new Map<Win, { observers: Set<Observer>; stop: () => void }>()

function watch(w: Win, observer: Observer): void {
  const existing = watched.get(w)
  if (existing) {
    existing.observers.add(observer)
    return
  }
  const observers = new Set([observer])
  let timer: NodeJS.Timeout | undefined
  const emit = (event: WindowEvent): void => {
    for (const notify of observers) notify(w, event)
  }
  const focus = (): void => emit('focus')
  const blur = (): void => emit('blur')
  const bounds = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => emit('bounds'), 120)
  }
  const stop = (): void => {
    clearTimeout(timer)
    observers.clear()
    w.win.off('resize', bounds)
    w.win.off('move', bounds)
    w.win.off('focus', focus)
    w.win.off('blur', blur)
    w.win.off('closed', stop)
    watched.delete(w)
    highlights.delete(w.id)
    extensionWindows.delete(w.id)
    closingWindows.delete(w.id)
  }
  watched.set(w, { observers, stop })
  w.win.on('resize', bounds)
  w.win.on('move', bounds)
  w.win.on('focus', focus)
  w.win.on('blur', blur)
  w.win.once('closed', stop)
}

let trackingTabs = false
function trackTabs(): void {
  if (trackingTabs) return
  trackingTabs = true
  tabs.onOpenedFrom.add((sourceTabId, tabId) => {
    openers.set(tabId, sourceTabId)
    newKeys.add(tabId)
  })
  store.onChange((patch) => {
    for (const key of newKeys) forgetClosedTab(key)
    newKeys.clear()
    for (const key in patch?.entries.tabs) forgetClosedTab(key)
  })
}

export interface TabsApi {
  /** The Tab object an extension gets for a page, or undefined when the page is no tab of its profile. */
  detailsFor(wc: WebContents, extension: Electron.Extension): Json | undefined
  detailsById(id: number, extension: Electron.Extension): Json | undefined
  /** The page of a tab id, waking nothing: undefined for a tab that is not loaded. */
  contents(id: number): WebContents | undefined
  /** Throws Chrome's error for an id that is no tab. */
  tab(id: number): Tab
  activeIn(event: ApiEvent, windowId?: number): Tab | undefined
  /** The ids of all the profile's tabs. */
  ids(): number[]
}

export function setupTabs(api: ExtApi): TabsApi {
  const { profileId } = api
  // Not at import time: this module and src/main/tabs.ts import each other.
  trackTabs()

  // -------------------------------------------------------------------------
  // The picture
  // -------------------------------------------------------------------------

  // The controller keeps its window state until the native close is accepted. A pending or vetoed close is still visible.
  const usable = (w: Win | null | undefined): w is Win =>
    !!w && w.kind !== 'incognito' && !w.win.isDestroyed() && !!store.state.windows[w.id] && (w.kind === 'main' || w.state.profileId === profileId)
  const allWindows = (): Win[] => windows.all().filter(usable)
  const mains = (): Win[] => allWindows().filter((w) => w.kind === 'main')

  const winRow = (w: Win): WinRow => {
    const b = w.win.getBounds()
    return {
      id: w.id,
      focused: w.win.isFocused(),
      top: b.y,
      left: b.x,
      width: b.width,
      height: b.height,
      incognito: false,
      type: w.kind === 'main' ? 'normal' : 'popup',
      state: w.win.isFullScreen() ? 'fullscreen' : w.win.isMinimized() ? 'minimized' : w.win.isMaximized() ? 'maximized' : 'normal',
      alwaysOnTop: w.win.isAlwaysOnTop()
    }
  }

  const placement = (tab: Tab | undefined): Tab | undefined => {
    if (!tab?.sharedTabId) return tab
    const row = store.state.tabs[tab.sharedTabId]
    return row?.windowScope === null && row.profileId === tab.profileId ? row : undefined
  }

  /** Order documents with their shared row. Peek and Little OpenArc have no shared placement. */
  const sidebarOrder = (): Tab[] => {
    const lists = new Map<string, Tab[]>()
    const documents = new Map<string, Tab[]>()
    const scoped: Tab[] = []
    for (const tab of Object.values(store.state.tabs)) {
      if (tab.profileId !== profileId) continue
      if (tab.sharedTabId) {
        const pages = documents.get(tab.sharedTabId)
        if (pages) pages.push(tab)
        else documents.set(tab.sharedTabId, [tab])
        continue
      }
      if (tab.windowScope !== null) {
        scoped.push(tab)
        continue
      }
      const list = tab.location === 'favorite' ? 'favorite' : tab.location === 'pinned' ? `pinned:${tab.spaceId}:${tab.folderId ?? ''}` : `today:${tab.spaceId}`
      const bucket = lists.get(list)
      if (bucket) bucket.push(tab)
      else lists.set(list, [tab])
    }
    const sorted = (list: string): Tab[] => (lists.get(list) ?? []).sort((a, b) => a.order - b.order)
    const out = [...sorted('favorite')]
    const foldersByParent = new Map<string, { id: string; order: number }[]>()
    for (const f of Object.values(store.state.folders)) {
      const key = `${f.spaceId}:${f.parentId ?? ''}`
      const bucket = foldersByParent.get(key)
      if (bucket) bucket.push(f)
      else foldersByParent.set(key, [f])
    }
    for (const space of store.state.spaces) {
      if (space.profileId !== profileId) continue
      const walk = (parentId: string | null, depth: number): void => {
        const key = `${space.id}:${parentId ?? ''}`
        const items = [
          ...(foldersByParent.get(key) ?? []).map((f) => ({ order: f.order, folderId: f.id as string | null, tab: null as Tab | null })),
          ...sorted(`pinned:${key}`).map((tab) => ({ order: tab.order, folderId: null, tab }))
        ].sort((a, b) => a.order - b.order)
        for (const item of items) {
          if (item.tab) out.push(item.tab)
          else if (item.folderId && depth < 20) walk(item.folderId, depth + 1)
        }
      }
      walk(null, 0)
      out.push(...sorted(`today:${space.id}`))
    }
    scoped.sort((a, b) => a.order - b.order)
    if (!documents.size) return out.concat(scoped)
    const ordered: Tab[] = []
    for (const row of out) {
      ordered.push(row)
      const pages = documents.get(row.id)
      if (pages) ordered.push(...pages)
    }
    return ordered.concat(scoped)
  }

  let disposed = false
  const project = (single?: Tab, owners?: Win[]): Shot => {
    if (disposed) return emptyShot()
    const all = owners ?? allWindows()
    const main = all.filter((w) => w.kind === 'main')
    const shot = emptyShot()
    for (const w of all) {
      shot.windows.set(w.id, winRow(w))
      shot.focus.set(w.id, w.focusedTabId())
      shot.order.set(w.id, [])
      watch(w, observe)
    }
    for (const tab of single ? [single] : sidebarOrder()) {
      const position = placement(tab)
      if (!position || !isTab(tab)) continue
      let win: Win | undefined
      if (tab.windowScope !== null) win = all.find((w) => w.id === tab.windowScope)
      else {
        const at = home.get(tab.id)
        const showing = main.find((w) => w.isShowing(tab.id))
        // A window with its own document cannot select the original page of this row.
        win = main.find((w) => w.id === at && w.pageId(tab.id) === tab.id)
        if (showing && showing !== win && !win?.isShowing(tab.id)) win = showing
        win ??= main.find((w) => w.pageId(tab.id) === tab.id)
        if (win) home.set(tab.id, win.id)
      }
      if (!win) continue
      const list = shot.order.get(win.id)!
      const view = tabs.view(tab.id)
      const wc = view?.webContents as WebContents | undefined
      const live = !!wc && !wc.isDestroyed()
      if (live && wc.session !== api.ses) continue
      if (live && tab.loading) started.add(wc)
      const committed = live ? wc.getURL() : ''
      const pending = live && committed === '' && (tab.loading || !started.has(wc))
      const bounds = view?.getBounds()
      const fallback = shot.windows.get(win.id)!
      const active = shot.focus.get(win.id) === tab.id
      const mute = mutedBy.get(tab.id)
      if (mute && mute.muted !== tab.muted) {
        mutedBy.delete(tab.id)
        mutedByUser.add(tab.id)
      }
      const opener = openers.get(tab.id)
      const openerTab = opener ? store.state.tabs[opener] : undefined
      list.push(tab.id)
      shot.rows.set(tab.id, {
        key: tab.id,
        location: tab.location,
        spaceId: tab.spaceId,
        folderId: tab.folderId,
        order: tab.order,
        windowScope: tab.windowScope,
        splitId: tab.splitId,
        id: idFor(tab),
        windowId: win.id,
        index: list.length - 1,
        active,
        highlighted: active || !!highlights.get(win.id)?.has(tab.id),
        pinned: position.windowScope === null && position.location !== 'today',
        url: pending ? '' : tab.uncommitted ? 'about:blank' : chromeUrlFor(tab.url),
        ...(pending ? { pendingUrl: chromeUrlFor(tab.url) } : {}),
        // A page without a title is named by its address without the scheme, as in Chrome, and that is no title change.
        title: tab.title || (pending ? '' : tab.uncommitted ? 'about:blank' : chromeUrlFor(tab.url).replace(/^https?:\/\//, '')),
        titled: !!tab.title,
        commits: tabs.commits.get(tab.id) ?? 0,
        ...(tab.favicon ? { favIconUrl: tab.favicon } : {}),
        status: !live ? 'unloaded' : tab.loading || pending ? 'loading' : 'complete',
        discarded: !live && !!tab.asleep,
        autoDiscardable: !tabs.keepAwake.has(tab.id),
        audible: tab.audible,
        muted: tab.muted,
        mutedBy: mutedBy.get(tab.id)?.extensionId,
        mutedByUser: mutedByUser.has(tab.id),
        ...(openerTab && openerTab.profileId === profileId && isTab(openerTab) ? { openerTabId: idFor(openerTab) } : {}),
        lastAccessed: tab.lastActiveAt,
        zoom: live ? Math.round(wc.getZoomFactor() * 1000) / 1000 : tab.zoom,
        width: bounds?.width || fallback.width,
        height: bounds?.height || fallback.height
      })
    }
    return shot
  }

  // -------------------------------------------------------------------------
  // What an extension may see
  // -------------------------------------------------------------------------

  /**
   * Chrome shows a tab's address, title and icon to an extension with the `tabs` permission, with host access to the
   * address, or with `activeTab` once the user has used it on that tab. Its own pages are no exception.
   */
  const sees = (extension: Electron.Extension, url: string, key?: string): boolean => {
    if (api.has(extension, 'tabs') || (!url.startsWith(extension.url) && api.canAccess(extension, url))) return true
    if (!key) return false
    const explicit = declaredPermissions(extension).activeTab
    if (!explicit && (url.startsWith(extension.url) || (api.siteAccess(extension)?.mode ?? 'all') === 'all')) return false
    const wc = tabs.view(key)?.webContents as WebContents | undefined
    return !!wc && !wc.isDestroyed() && (explicit ? wasInvoked(extension.id, wc) : api.canAccessIn(extension, wc, url))
  }
  const mutedInfo = (row: Row): Json => (row.mutedBy ? { muted: row.muted, reason: 'extension', extensionId: row.mutedBy } : row.muted || row.mutedByUser ? { muted: row.muted, reason: 'user' } : { muted: false })
  const present = (row: Row, extension: Electron.Extension, open = sees(extension, row.url || row.pendingUrl || '', row.key)): Json => ({
    id: row.id,
    index: row.index,
    windowId: row.windowId,
    groupId: -1,
    splitViewId: -1,
    active: row.active,
    highlighted: row.highlighted,
    selected: row.highlighted,
    pinned: row.pinned,
    incognito: false,
    audible: row.audible,
    discarded: row.discarded,
    autoDiscardable: row.autoDiscardable,
    frozen: false,
    mutedInfo: mutedInfo(row),
    status: row.status,
    width: row.width,
    height: row.height,
    lastAccessed: row.lastAccessed,
    ...(row.openerTabId !== undefined ? { openerTabId: row.openerTabId } : {}),
    ...(open ? { url: row.url, title: row.title, ...(row.pendingUrl ? { pendingUrl: row.pendingUrl } : {}), ...(row.favIconUrl ? { favIconUrl: row.favIconUrl } : {}) } : {})
  })
  const presentWindow = (w: WinRow, extension: Electron.Extension, populate = false): Json => ({
    ...w,
    ...(populate ? { tabs: (shot.order.get(w.id) ?? []).map((key) => present(shot.rows.get(key)!, extension)) } : {})
  })

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /** Keys that keep their relative order in both lists; the others are the ones that moved. */
  const steady = (before: string[], after: string[]): Set<string> => {
    const at = new Map(after.map((key, i) => [key, i]))
    const seq = before.map((key) => at.get(key)!)
    // Longest increasing run of positions.
    const tails: number[] = []
    const prev: number[] = new Array(seq.length).fill(-1)
    const tailAt: number[] = []
    seq.forEach((value, i) => {
      let lo = 0
      let hi = tails.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (tails[mid] < value) lo = mid + 1
        else hi = mid
      }
      tails[lo] = value
      tailAt[lo] = i
      prev[i] = lo > 0 ? tailAt[lo - 1] : -1
    })
    const keep = new Set<string>()
    for (let i = tails.length ? tailAt[tails.length - 1] : -1; i >= 0; i = prev[i]) keep.add(before[i])
    return keep
  }

  let shot = emptyShot()
  let shotDirty = false
  /** Tabs that committed a navigation and have not been reported complete since. */
  const completing = new Set<string>()
  let closedMark = ''
  const closedTabs = (): ClosedTab[] => tabs.recentlyClosed(profileId)

  // Title, progress and media changes must not sort and inspect every sleeping tab.
  // Keep a full comparison for structural edits, including wakeups that can change opener IDs.
  const singleUpdate = (tab: Tab): { before: Shot; after: Shot } | undefined => {
    const old = shot.rows.get(tab.id)
    if (!old || shotDirty || !isTab(tab) || tab.profileId !== profileId) return
    if (old.location !== tab.location || old.spaceId !== tab.spaceId || old.folderId !== tab.folderId ||
      old.order !== tab.order || old.windowScope !== tab.windowScope || old.splitId !== tab.splitId) return
    const all = allWindows()
    if (all.length !== shot.focus.size) return
    const after = project(tab, all)
    const now = after.rows.get(tab.id)
    if (!now || now.id !== old.id || now.windowId !== old.windowId || now.active !== old.active || now.highlighted !== old.highlighted) return
    for (const win of all) {
      if (shot.focus.get(win.id) !== after.focus.get(win.id)) return
      // A native view can move to a second window after the window's store patch.
      if (all.length === 1 || win.kind !== 'main') continue
      for (const key of win.shownTabIds()) {
        const row = shot.rows.get(key)
        if (row && row.windowId !== win.id && win.isShowing(key)) return
      }
    }
    now.index = old.index
    const before = { ...after, rows: new Map([[tab.id, old]]), windows: shot.windows }
    shot.rows.set(tab.id, now)
    shot.windows = after.windows
    return { before, after }
  }

  const sync = (tab?: Tab): void => {
    const partial = tab && singleUpdate(tab)
    const before = partial?.before ?? shot
    const after = partial?.after ?? project()
    if (!partial) {
      shot = after
      shotDirty = false
      for (const key of completing) if (!after.rows.has(key)) completing.delete(key)
      const mark = closedTabs()
        .map((entry) => entry.tab.id)
        .join()
      if (mark !== closedMark) {
        closedMark = mark
        api.send(undefined, 'sessions.onChanged')
      }
    }
    if (!api.listened('tabs.') && !api.listened('windows.')) return
    const tabEvent = (name: string, args: (extension: Electron.Extension) => unknown[] | null): void => api.sendEach(`tabs.${name}`, args)

    for (const [id, w] of after.windows) if (!before.windows.has(id)) api.sendEach('windows.onCreated', (extension) => [presentWindow(w, extension)])

    const moved: [Row, Row][] = []
    const updated: [Row, Json][] = []
    for (const [key, now] of after.rows) {
      const was = before.rows.get(key)
      if (!was) {
        tabEvent('onCreated', (extension) => [present(now, extension)])
        continue
      }
      if (was.id !== now.id) {
        tabEvent('onReplaced', () => [now.id, was.id])
        api.send(undefined, 'webNavigation.onTabReplaced', { replacedTabId: was.id, tabId: now.id, timeStamp: Date.now() })
      }
      if (was.windowId !== now.windowId) {
        tabEvent('onDetached', () => [now.id, { oldWindowId: was.windowId, oldPosition: was.index }])
        tabEvent('onAttached', () => [now.id, { newWindowId: now.windowId, newPosition: now.index }])
      } else if (was.index !== now.index) moved.push([was, now])
      const change: Json = {}
      // As Chrome 152 reports a tab's status: nothing when a navigation starts; { status: 'loading' } with the new url
      // when it commits (a pushState, a fragment and a reload are commits too); { status: 'complete' } once the page is
      // no longer loading after that. tabs.get says 'loading' from the start all the same.
      const committed = was.commits !== now.commits && now.status !== 'unloaded'
      if (committed) {
        updated.push([{ ...now, status: 'loading' }, { status: 'loading', ...(was.url !== now.url && now.url ? { url: now.url } : {}) }])
        completing.add(key)
      } else if (was.status !== now.status && (was.status === 'unloaded' || now.status === 'unloaded')) change.status = now.status
      if (!committed && was.url !== now.url && now.url) change.url = now.url
      if (was.pinned !== now.pinned) change.pinned = now.pinned
      if (was.audible !== now.audible) change.audible = now.audible
      if (was.discarded !== now.discarded) change.discarded = now.discarded
      if (was.autoDiscardable !== now.autoDiscardable) change.autoDiscardable = now.autoDiscardable
      if (was.muted !== now.muted || was.mutedBy !== now.mutedBy) change.mutedInfo = mutedInfo(now)
      if (was.favIconUrl !== now.favIconUrl && now.favIconUrl) change.favIconUrl = now.favIconUrl
      if (was.title !== now.title && now.titled) change.title = now.title
      if (Object.keys(change).length) updated.push([committed ? { ...now, status: 'loading' } : now, change])
      if (completing.has(key) && now.status !== 'loading') {
        completing.delete(key)
        if (now.status === 'complete') updated.push([now, { status: 'complete' }])
      }
    }
    // A tab pushed along by another's arrival or departure has not moved; only those whose order among the others changed have.
    for (const [windowId, list] of after.order) {
      const candidates = moved.filter(([, now]) => now.windowId === windowId)
      if (!candidates.length) continue
      const old = (before.order.get(windowId) ?? []).filter((key) => after.rows.get(key)?.windowId === windowId)
      const stayed = list.filter((key) => before.rows.get(key)?.windowId === windowId)
      if (old.join() === stayed.join()) continue
      const keep = steady(old, stayed)
      for (const [was, now] of candidates) if (!keep.has(now.key)) tabEvent('onMoved', () => [now.id, { windowId, fromIndex: was.index, toIndex: now.index }])
    }
    for (const [key, now] of after.rows) {
      if (now.active && !before.rows.get(key)?.active) tabEvent('onActivated', () => [{ tabId: now.id, windowId: now.windowId }])
    }
    for (const [windowId, list] of after.order) {
      const lit = list.filter((key) => after.rows.get(key)!.highlighted).map((key) => after.rows.get(key)!.id)
      const wasLit = (before.order.get(windowId) ?? []).filter((key) => before.rows.get(key)?.highlighted).map((key) => before.rows.get(key)!.id)
      if (lit.length && lit.join() !== wasLit.join()) api.send(undefined, 'tabs.onHighlighted', { windowId, tabIds: lit })
    }
    for (const [now, change] of updated) {
      tabEvent('onUpdated', (extension) => {
        const wc = 'url' in change ? (tabs.view(now.key)?.webContents as WebContents | undefined) : undefined
        const open = sees(extension, now.url || now.pendingUrl || '', now.key) || (!!wc && !wc.isDestroyed() && declaredPermissions(extension).activeTab && sawLeaving(extension.id, wc, now.url))
        const info = open ? change : Object.fromEntries(Object.entries(change).filter(([k]) => !['url', 'title', 'favIconUrl'].includes(k)))
        return Object.keys(info).length ? [now.id, info, present(now, extension, open)] : null
      })
    }
    for (const [key, now] of after.rows) {
      const was = before.rows.get(key)
      if (was && was.zoom !== now.zoom && was.id === now.id) tabEvent('onZoomChange', () => [{ tabId: now.id, oldZoomFactor: was.zoom, newZoomFactor: now.zoom, zoomSettings: zoomSettingsOf(key) }])
    }
    for (const [key, was] of before.rows) {
      if (after.rows.has(key)) continue
      tabEvent('onRemoved', () => [was.id, { windowId: was.windowId, isWindowClosing: closingWindows.has(was.windowId) || !after.windows.has(was.windowId) }])
    }
    for (const id of before.windows.keys()) {
      if (!after.windows.has(id)) api.send(undefined, 'windows.onRemoved', id)
    }
  }

  let blurTimer: NodeJS.Timeout | undefined
  const observe: Observer = (w, event) => {
    if (event === 'blur') {
      clearTimeout(blurTimer)
      blurTimer = setTimeout(() => {
        if (!allWindows().some((other) => other.win.isFocused())) api.send(undefined, 'windows.onFocusChanged', -1)
      }, 60)
      return
    }
    if (event === 'focus') clearTimeout(blurTimer)
    if (!usable(w)) return
    sync()
    if (event === 'focus') api.send(undefined, 'windows.onFocusChanged', w.id)
    else api.sendEach('windows.onBoundsChanged', (extension) => [presentWindow(winRow(w), extension)])
  }

  api.own('tabs.')
  api.own('windows.')
  const hasListeners = (): boolean => api.listened('tabs.') || api.listened('windows.') || api.listened('sessions.') || api.listened('webNavigation.onTabReplaced')
  const unsubscribe = store.onChange((patch) => {
    if (!hasListeners()) {
      let removed = false
      for (const key in patch?.entries.tabs) {
        const tab = store.state.tabs[key]
        if (!tab || !isTab(tab)) {
          completing.delete(key)
          if (shot.rows.delete(key)) removed = true
        }
      }
      if (removed) {
        for (const [id, list] of shot.order) shot.order.set(id, list.filter((key) => shot.rows.has(key)))
      }
      shotDirty = true
      return
    }
    // Skip re-projecting 700+ tabs when only tabs of another profile changed.
    if (patch && !Object.keys(patch.set).length && Object.keys(patch.entries).every((k) => k === 'tabs')) {
      const changed = Object.values(patch.entries.tabs ?? {})
      if (changed.length && changed.every((t) => t && t.profileId !== profileId && !shot.rows.has(t.id))) return
      if (changed.length === 1 && changed[0]) return sync(changed[0])
    }
    sync()
  })
  api.onDispose(() => {
    disposed = true
    unsubscribe()
    clearTimeout(blurTimer)
    completing.clear()
    shot = project()
    for (const { observers, stop } of watched.values()) {
      observers.delete(observe)
      if (!observers.size) stop()
    }
  })
  shot = project()
  closedMark = closedTabs()
    .map((entry) => entry.tab.id)
    .join()

  // -------------------------------------------------------------------------
  // Finding things
  // -------------------------------------------------------------------------

  /** The row for an id; the picture is brought up to date first, so a call made right after another sees its result. */
  const rowById = (id: unknown): Row => {
    const key = typeof id === 'number' ? keyById.get(id) : undefined
    const row = key ? shot.rows.get(key) : undefined
    if (!row) throw new Error(`No tab with id: ${id}.`)
    return row
  }
  const tabOf = (row: Row): Tab => store.state.tabs[row.key]
  const windowOf = (row: Row): Win => windows.byId(row.windowId)!
  const liveContents = (row: Row): WebContents | undefined => {
    const wc = tabs.view(row.key)?.webContents as WebContents | undefined
    return wc && !wc.isDestroyed() && wc.session === api.ses ? wc : undefined
  }
  const senderRow = (event: ApiEvent): Row | undefined => {
    if (event.type !== 'frame') return undefined
    const tab = tabs.tabForWebContents(event.sender as WebContents)
    return tab ? shot.rows.get(tab.id) : undefined
  }
  const lastFocused = (): Win | undefined => {
    const focused = windows.focused()
    return usable(focused) ? focused : allWindows()[0]
  }
  const currentWindow = (event: ApiEvent): Win | undefined => {
    const row = senderRow(event)
    return (row && windows.byId(row.windowId)) || lastFocused()
  }
  const windowById = (event: ApiEvent, id: unknown): Win => {
    const win = id === -2 ? currentWindow(event) : typeof id === 'number' ? windows.byId(id) : undefined
    if (!usable(win)) throw new Error(id === -2 ? 'No current window' : `No window with id: ${id}.`)
    return win
  }
  const activeRow = (win: Win | undefined): Row | undefined => (win ? (shot.order.get(win.id) ?? []).map((key) => shot.rows.get(key)!).find((row) => row.active) : undefined)
  /** The tab a call without a tab id is about: the selected tab of the current window. */
  const target = (event: ApiEvent, id: unknown): Row => {
    sync()
    if (typeof id === 'number') return rowById(id)
    const row = activeRow(currentWindow(event)) ?? activeRow(lastFocused())
    if (!row) throw new Error('No active tab.')
    return row
  }
  const resolveUrl = (extension: Electron.Extension, url: string): string => {
    let full = url
    try {
      full = /^[a-z][a-z0-9+.-]*:/i.test(url) ? new URL(url).href : new URL(url, extension.url).href
    } catch {
      throw new Error(`Invalid url: "${url}".`)
    }
    if (/^javascript:/i.test(full)) throw new Error('JavaScript URLs are not allowed in API based extension navigations. Use chrome.scripting.executeScript instead.')
    if (/^chrome:\/\/(crash|kill|hang|quit|restart|inducebrowsercrashforrealz|gpucrash|gpuhang|gpuclean|memory-exhaust)/i.test(full) || /^chrome-untrusted:/i.test(full)) throw new Error('Illegal URL.')
    return /^chrome:\/\/newtab\/?$/i.test(full) ? 'about:blank' : full
  }
  const spaceIn = (win: Win): string => {
    const active = store.state.spaces.find((space) => space.id === win.state.activeSpaceId)
    const space = active?.profileId === profileId ? active : store.state.spaces.find(space => space.profileId === profileId)
    if (!space) throw new Error('No Space for this extension profile.')
    return space.id
  }

  // -------------------------------------------------------------------------
  // Changing things
  // -------------------------------------------------------------------------

  /** Opens a tab in a main window, in a Space of the extension's own profile. */
  const open = (win: Win, url: string | undefined, active: boolean): string => {
    const spaceId = spaceIn(win)
    if (win.state.activeSpaceId === spaceId && win.state.profileId === profileId) return win.newTab({ url, background: !active, spaceId })
    if (active) {
      win.activateSpace(spaceId)
      return win.newTab({ url, spaceId })
    }
    const first = Object.values(store.state.tabs)
      .filter((t) => t.windowScope === null && t.location === 'today' && t.spaceId === spaceId)
      .sort((a, b) => a.order - b.order)[0]
    const target = internalUrlFor(url ?? 'about:blank')
    const tab = newTab({ profileId, spaceId, url: target, title: target === 'about:blank' ? 'New Tab' : '', order: (first?.order ?? Date.now()) - 1 })
    store.update((s) => (s.tabs[tab.id] = tab))
    tabs.ensureView(tab.id)
    return tab.id
  }

  const setPinned = (key: string, pinned: boolean, windowId: number): void => {
    const page = store.state.tabs[key]
    const tab = placement(page)
    if (!tab || tab.windowScope !== null || pinned === (tab.location !== 'today')) return
    const spaceId = tab.spaceId ?? favoriteSpaceId(tab, store.state.windows[windowId])
    if (!spaceId) throw new Error('No Space for this extension profile.')
    const peers = Object.values(store.state.tabs).filter((t) => t.windowScope === null && t.spaceId === spaceId && t.location === (pinned ? 'pinned' : 'today') && (!pinned || t.folderId === null))
    store.action(() => store.update((s) => {
      const t = s.tabs[tab.id]
      t.location = pinned ? 'pinned' : 'today'
      t.spaceId = spaceId
      t.folderId = null
      t.savedUrl = pinned ? page.url : null
      t.savedTitle = pinned ? t.customTitle ?? page.title : null
      t.order = pinned ? Math.max(0, ...peers.map((x) => x.order)) + 1 : Math.min(Date.now(), ...peers.map((x) => x.order)) - 1
      restrictSplitSelections(s, t)
    }))
  }

  /** Puts a tab at a window index, within the sidebar list it is in (a Today tab stays among its Space's Today tabs, as an unpinned tab stays right of the pinned ones in Chrome). */
  const place = (key: string, index: number): void => {
    sync()
    const row = shot.rows.get(key)
    const tab = placement(store.state.tabs[key])
    if (!row || !tab) return
    const others = (shot.order.get(row.windowId) ?? []).filter((k) => k !== key).map((k) => store.state.tabs[k].sharedTabId ?? k)
    const peers = Object.values(store.state.tabs)
      .filter(
        (t) =>
          t.id !== tab.id &&
          !t.sharedTabId &&
          t.windowScope === tab.windowScope &&
          t.location === tab.location &&
          (tab.windowScope !== null || (tab.location === 'favorite' ? t.profileId === profileId : t.spaceId === tab.spaceId && (tab.location !== 'pinned' || t.folderId === tab.folderId)))
      )
      .sort((a, b) => a.order - b.order)
    if (!peers.length) return
    const at = index < 0 || index >= others.length ? others.length : index
    const peerIds = new Set(peers.map((t) => t.id))
    // It lands in front of the first tab of its own list at or after the wanted index, or at the end of that list.
    const nextKey = others.slice(at).find((k) => peerIds.has(k))
    const i = peers.findIndex((t) => t.id === nextKey)
    const order = i < 0 ? peers[peers.length - 1].order + 1 : i === 0 ? peers[0].order - 1 : (peers[i - 1].order + peers[i].order) / 2
    if (order !== tab.order) store.update((s) => s.tabs[tab.id] && (s.tabs[tab.id].order = order))
  }

  const setMuted = (row: Row, muted: boolean, extension: Electron.Extension): void => {
    mutedBy.set(row.key, { extensionId: extension.id, muted })
    mutedByUser.delete(row.key)
    tabs.setMuted(row.key, muted)
  }

  const closeRows = async (rows: Row[], closing?: Win): Promise<boolean> => {
    const requested = new Set<string>()
    for (const row of rows) {
      const win = windows.byId(row.windowId)
      const tab = tabOf(row)
      if (!usable(win) || !tab || tab.profileId !== profileId) continue
      if (closing && (tab.windowScope !== null || tab.location !== 'today' || home.get(row.key) !== closing.id)) continue
      if (win.state.peekTabId === row.key) {
        win.closePeek()
        continue
      }
      // A single request covers every document of a shared row, including when the user cancels.
      const key = tab.sharedTabId ?? tab.id
      if (requested.has(key)) continue
      requested.add(key)
      let accepted = false
      await tabs.requestClose(row.key, 'closed', { owner: win, beforeClose: () => { accepted = true } })
      if (closing && !accepted) return false
    }
    return true
  }

  const checkTransfer = (row: Row, dest?: Win): void => {
    if ((dest && dest.kind !== 'main') || tabOf(row).windowScope !== null) throw new Error('Tabs can only be moved to and from normal windows.')
    if (dest && dest.pageId(row.key) !== row.key) throw new Error('The destination already has its own copy of this tab.')
  }

  /** Explicit moves must keep the page and its extension id. A normal selection can create an independent document. */
  const transfer = (row: Row, dest: Win, activate: boolean): void => {
    const source = windowOf(row)
    source.beforeTabRemoved(row.key)
    const view = tabs.view(row.key)
    if (view && !view.webContents.isDestroyed()) windows.claimView(dest, row.key, view)
    home.set(row.key, dest.id)
    if (activate) dest.activateTab(row.key)
  }

  // -------------------------------------------------------------------------
  // chrome.tabs
  // -------------------------------------------------------------------------

  api.handle('tabs.get', ({ extension }, id: number) => {
    sync()
    return present(rowById(id), extension)
  })
  api.handle('tabs.getCurrent', (event) => {
    sync()
    const row = senderRow(event)
    return row ? present(row, event.extension) : undefined
  })
  api.handle('tabs.getSelected', (event, windowId?: number) => {
    sync()
    const row = activeRow(typeof windowId === 'number' ? windowById(event, windowId) : currentWindow(event))
    return row ? present(row, event.extension) : undefined
  })
  api.handle('tabs.getAllInWindow', (event, windowId?: number) => {
    sync()
    const win = typeof windowId === 'number' ? windowById(event, windowId) : currentWindow(event)
    return win ? (shot.order.get(win.id) ?? []).map((key) => present(shot.rows.get(key)!, event.extension)) : []
  })

  const wildcard = (pattern: string): RegExp => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  api.handle('tabs.query', (event, q: Json = {}) => {
    sync()
    const { extension } = event
    const patterns = q.url === undefined ? null : ((Array.isArray(q.url) ? q.url : [q.url]) as string[])
    for (const pattern of patterns ?? []) if (!patternTest(pattern)) throw new Error(`Invalid url pattern '${pattern}'`)
    const title = typeof q.title === 'string' ? wildcard(q.title) : null
    const current = currentWindow(event)?.id
    const focused = lastFocused()?.id
    const windowId = q.windowId === -2 ? current : q.windowId
    const flags: [string, (row: Row) => unknown][] = [
      ['active', (row) => row.active],
      ['audible', (row) => row.audible],
      ['autoDiscardable', (row) => row.autoDiscardable],
      ['discarded', (row) => row.discarded],
      ['frozen', () => false],
      ['highlighted', (row) => row.highlighted],
      ['muted', (row) => row.muted],
      ['pinned', (row) => row.pinned],
      ['index', (row) => row.index],
      ['status', (row) => row.status],
      ['groupId', () => -1],
      ['splitViewId', () => -1]
    ]
    const out: Json[] = []
    for (const list of shot.order.values()) {
      for (const key of list) {
        const row = shot.rows.get(key)!
        if (typeof windowId === 'number' && row.windowId !== windowId) continue
        if (typeof q.currentWindow === 'boolean' && (row.windowId === current) !== q.currentWindow) continue
        if (typeof q.lastFocusedWindow === 'boolean' && (row.windowId === focused) !== q.lastFocusedWindow) continue
        if (typeof q.windowType === 'string' && shot.windows.get(row.windowId)?.type !== q.windowType) continue
        if (flags.some(([name, read]) => q[name] !== undefined && q[name] !== null && read(row) !== q[name])) continue
        // Without the right to read a tab's address, a query on address or title finds nothing in it.
        const open = sees(extension, row.url || row.pendingUrl || '', row.key)
        if (patterns && !(open && matchesAny(patterns, (row.url || row.pendingUrl || '').split('#')[0]))) continue
        if (title && !(open && title.test(row.title))) continue
        out.push(present(row, extension))
      }
    }
    return out
  })

  api.handle('tabs.create', (event, props: Json = {}) => {
    sync()
    const { extension } = event
    const url = typeof props.url === 'string' ? resolveUrl(extension, props.url) : undefined
    const opener = typeof props.openerTabId === 'number' ? rowById(props.openerTabId) : undefined
    let win = typeof props.windowId === 'number' ? windowById(event, props.windowId) : currentWindow(event)
    // A tab is never added to a popup window: it opens in a normal one, as in Chrome.
    if (!win || win.kind !== 'main') win = mains()[0] ?? windows.createMain({ blank: true })
    const active = props.active !== false && props.selected !== false
    const key = open(win, url, active)
    home.set(key, win.id)
    if (opener) openers.set(key, opener.key)
    if (props.pinned === true) setPinned(key, true, win.id)
    if (typeof props.index === 'number') place(key, props.index)
    sync()
    return present(shot.rows.get(key)!, extension)
  })

  api.handle('tabs.duplicate', ({ extension }, id: number) => {
    sync()
    const row = rowById(id)
    const copy = tabs.duplicate(row.key)
    if (!copy) throw new Error(`No tab with id: ${id}.`)
    if (copy.windowScope === null) home.set(copy.id, row.windowId)
    tabs.ensureView(copy.id)
    windowOf(row).activateTab(copy.id)
    sync()
    if (shot.rows.get(copy.id) && shot.rows.get(copy.id)!.index !== shot.rows.get(row.key)!.index + 1) place(copy.id, shot.rows.get(row.key)!.index + 1)
    sync()
    return present(shot.rows.get(copy.id)!, extension)
  })

  api.handle('tabs.update', (event, a?: unknown, b?: unknown) => {
    const props = ((typeof a === 'object' && a !== null ? a : b) ?? {}) as Json
    const row = target(event, typeof a === 'number' ? a : undefined)
    const { extension } = event
    const key = row.key
    const url = typeof props.url === 'string' ? resolveUrl(extension, props.url) : undefined
    if (typeof props.openerTabId === 'number') {
      if (props.openerTabId === row.id) throw new Error('Cannot set a tab\'s opener to itself.')
      openers.set(key, rowById(props.openerTabId).key)
    }
    if (url !== undefined) tabs.navigateUrl(key, internalUrlFor(url))
    if (props.active === true || props.selected === true) {
      highlights.delete(row.windowId)
      windowOf(row).activateTab(key)
    }
    if (typeof props.highlighted === 'boolean' && !row.active) {
      const lit = highlights.get(row.windowId) ?? new Set<string>()
      if (props.highlighted) lit.add(key)
      else lit.delete(key)
      highlights.set(row.windowId, lit)
    }
    if (typeof props.pinned === 'boolean') setPinned(key, props.pinned, row.windowId)
    if (typeof props.muted === 'boolean') setMuted(row, props.muted, extension)
    if (typeof props.autoDiscardable === 'boolean') {
      if (props.autoDiscardable) tabs.keepAwake.delete(key)
      else tabs.keepAwake.add(key)
    }
    sync()
    return present(shot.rows.get(key) ?? row, extension)
  })

  api.handle('tabs.move', (event, ids: number | number[], props: Json = {}) => {
    sync()
    const rows = (Array.isArray(ids) ? ids : [ids]).map(rowById)
    const dest = typeof props.windowId === 'number' ? windowById(event, props.windowId) : undefined
    const index = typeof props.index === 'number' ? props.index : -1
    if (dest) for (const row of rows) if (dest.id !== row.windowId) checkTransfer(row, dest)
    rows.forEach((row, offset) => {
      if (dest && dest.id !== row.windowId) transfer(row, dest, row.active || windowOf(row).isShowing(row.key))
      place(row.key, index < 0 ? -1 : index + offset)
    })
    sync()
    const moved = rows.map((row) => present(shot.rows.get(row.key) ?? row, event.extension))
    return moved.length === 1 ? moved[0] : moved
  })

  api.handle('tabs.remove', async (_event, ids: number | number[]) => {
    sync()
    const rows = (Array.isArray(ids) ? ids : [ids]).map(rowById)
    await closeRows(rows)
    sync()
  })

  api.handle('tabs.reload', (event, a?: unknown, b?: unknown) => {
    const props = ((typeof a === 'object' && a !== null ? a : b) ?? {}) as { bypassCache?: boolean }
    const row = target(event, typeof a === 'number' ? a : undefined)
    tabs.reload(row.key, !!props.bypassCache)
    sync()
  })
  for (const [method, can, go] of [
    ['goBack', 'canGoBack', 'goBack'],
    ['goForward', 'canGoForward', 'goForward']
  ] as const) {
    api.handle(`tabs.${method}`, (event, id?: number) => {
      const nav = liveContents(target(event, id))?.navigationHistory
      if (!nav?.[can]()) throw new Error('Cannot find a next page in history.')
      nav[go]()
    })
  }

  api.handle('tabs.discard', async (event, id?: number) => {
    sync()
    let row: Row | undefined
    if (typeof id === 'number') row = rowById(id)
    else {
      // Without an id Chrome picks the least important tab: here, the one left alone the longest.
      row = [...shot.rows.values()].filter((r) => r.status !== 'unloaded' && !r.active && !tabs.sleepBlocker(r.key)).sort((x, y) => x.lastAccessed - y.lastAccessed)[0]
    }
    if (!row || row.status === 'unloaded' || allWindows().some((w) => w.shownTabIds().includes(row.key) || w.isShowing(row.key))) return undefined
    if (!await tabs.sleep(row.key, typeof id === 'number')) return undefined
    sync()
    const now = shot.rows.get(row.key)
    return now ? present(now, event.extension) : undefined
  })

  api.handle('tabs.highlight', (event, info: { windowId?: number; tabs?: number | number[] } = {}) => {
    sync()
    const win = typeof info.windowId === 'number' ? windowById(event, info.windowId) : currentWindow(event)
    if (!win) throw new Error('No current window')
    const order = shot.order.get(win.id) ?? []
    const keys = (Array.isArray(info.tabs) ? info.tabs : [info.tabs]).map((index) => {
      const key = typeof index === 'number' ? order[index] : undefined
      if (!key) throw new Error(`No tab at index: ${index}.`)
      return key
    })
    if (!keys.length) throw new Error('No highlighted tab')
    highlights.set(win.id, new Set(keys))
    // The first one is shown, unless one of them already is.
    if (!keys.includes(win.focusedTabId() ?? '')) win.activateTab(keys[0])
    highlights.set(win.id, new Set(keys))
    sync()
    return presentWindow(shot.windows.get(win.id)!, event.extension, true)
  })

  const zoomSettingsOf = (key: string): Json => ({ mode: 'automatic', scope: 'per-origin', defaultZoomFactor: store.state.settings.defaultZoom || 1, ...zoomSettings.get(key) })
  api.handle('tabs.getZoom', (event, id?: number) => target(event, id).zoom)
  api.handle('tabs.setZoom', (event, a?: number, b?: number) => {
    const factor = b === undefined ? a : b
    const row = target(event, b === undefined ? undefined : a)
    if (typeof factor !== 'number' || factor < 0) throw new Error('Zoom factor must be a number, 0 or greater.')
    const wc = liveContents(row)
    if (!wc) throw new Error('Cannot zoom a tab that is not loaded.')
    const settings = zoomSettingsOf(row.key)
    if (settings.mode === 'disabled') throw new Error('Cannot set zoom: the zoom mode of this tab is "disabled".')
    const to = factor === 0 ? (settings.defaultZoomFactor as number) : Math.min(5, Math.max(0.25, factor))
    if (settings.scope === 'per-tab') {
      wc.setZoomFactor(to)
      tabs.patch(row.key, { zoom: to })
    } else tabs.zoom(row.key, { to }, true)
    sync()
  })
  api.handle('tabs.getZoomSettings', (event, id?: number) => zoomSettingsOf(target(event, id).key))
  api.handle('tabs.setZoomSettings', (event, a?: unknown, b?: unknown) => {
    const settings = ((typeof a === 'object' && a !== null ? a : b) ?? {}) as { mode?: string; scope?: string }
    const row = target(event, typeof a === 'number' ? a : undefined)
    const mode = settings.mode ?? 'automatic'
    // Outside "automatic" the page or the extension does the zooming, which only makes sense for this one tab.
    const scope = mode === 'automatic' ? settings.scope ?? 'per-origin' : 'per-tab'
    if (mode !== 'automatic' && settings.scope === 'per-origin') throw new Error(`Cannot set zoom settings: the "${mode}" mode only works with the "per-tab" scope.`)
    zoomSettings.set(row.key, { mode, scope })
    if (mode === 'disabled') liveContents(row)?.setZoomFactor(1)
  })

  const refusal = (extension: Electron.Extension, frame: WebFrameMain): string =>
    api.has(extension, 'tabs') ? `Cannot access contents of url "${frame.url}". Extension manifest must request permission to access this host.` : 'Cannot access contents of the page. Extension manifest must request permission to access the respective host.'
  // Manifest V2's tabs.insertCSS and tabs.removeCSS. Electron has the Manifest V3 ones (chrome.scripting) and not these.
  const styleSheet =
    (insert: boolean) =>
    async (event: ApiEvent, a?: unknown, b?: unknown): Promise<void> => {
      const details = ((typeof a === 'object' && a !== null ? a : b) ?? {}) as { code?: string; file?: string; allFrames?: boolean; frameId?: number; cssOrigin?: string }
      const row = target(event, typeof a === 'number' ? a : undefined)
      if (typeof details.code === 'string' && typeof details.file === 'string') throw new Error('Code and file should not be specified at the same time in the second argument.')
      if (typeof details.code !== 'string' && typeof details.file !== 'string') throw new Error('No source code or file specified.')
      if (details.allFrames && typeof details.frameId === 'number' && details.frameId !== 0) throw new Error("Can't specify both allFrames and frameId.")
      const wc = liveContents(row)
      if (!wc) throw new Error(`No tab with id: ${row.id}.`)
      let css = details.code
      if (css === undefined) {
        const root = resolve(event.extension.path)
        const file = resolve(root, `.${sep}${details.file!.split(/[?#]/)[0]}`)
        if (!file.startsWith(root + sep) || !existsSync(file)) throw new Error(`Failed to load file: "${details.file}". `)
        css = readFileSync(file, 'utf8')
      }
      const idOf = (frame: WebFrameMain): number => (frame.parent ? frame.frameTreeNodeId : 0)
      const all = wc.mainFrame.framesInSubtree
      const frames = details.allFrames ? all : all.filter((frame) => idOf(frame) === (details.frameId ?? 0))
      if (!frames.length) throw new Error(`No frame with id ${details.frameId} in tab ${row.id}.`)
      const open = frames.filter((frame) => api.canAccessIn(event.extension, wc, frameAddress(frame)))
      // As in Chrome: the frame asked for has to be one the extension may touch; with allFrames the others are passed over.
      if (!open.includes(frames[0])) throw new Error(refusal(event.extension, frames[0]))
      const insertedCss = sheetsByPage.get(wc) ?? new Map<string, string>()
      if (insert) sheetsByPage.set(wc, insertedCss)
      const origin = details.cssOrigin === 'user' ? 'user' : 'author'
      await Promise.all(
        open.map((frame) => {
          const key = [event.extension.id, frame.processId, frame.routingId, origin, css].join('\n')
          // A frame's next document starts without the sheet, so inserting never counts on an earlier time.
          let token = insertedCss.get(key)
          if (!insert && !token) return undefined
          if (insert) {
            if (insertedCss.size > 5000) insertedCss.clear()
            insertedCss.set(key, (token = `${++cssCount}`))
          } else insertedCss.delete(key)
          return new Promise<void>((done) => {
            // A frame that is going away never answers.
            const timer = setTimeout(() => cssWaits.delete(token!) && done(), 1500)
            cssWaits.set(token!, () => {
              clearTimeout(timer)
              done()
            })
            frame.send('openarc-extension-css', token, insert ? css : null, origin)
          })
        })
      )
    }
  api.handle('tabs.insertCSS', styleSheet(true))
  api.handle('tabs.removeCSS', styleSheet(false))

  api.handle('tabs.detectLanguage', async (event, id?: number) => {
    const wc = liveContents(target(event, id))
    const lang = await wc?.executeJavaScript('document.documentElement.lang || document.querySelector(\'meta[http-equiv="content-language" i]\')?.content || ""', true).catch(() => '')
    return typeof lang === 'string' && /^[a-z]{2,3}(-|$)/i.test(lang) ? lang.split('-')[0].toLowerCase() : 'und'
  })

  api.handle('tabs.captureVisibleTab', async (event, a?: unknown, b?: unknown) => {
    sync()
    const options = ((typeof a === 'object' && a !== null ? a : b) ?? {}) as { format?: string; quality?: number }
    const win = typeof a === 'number' ? windowById(event, a) : currentWindow(event)
    const row = activeRow(win)
    const wc = row && liveContents(row)
    if (!wc) throw new Error('No active tab to capture.')
    // Chrome 152: access to the page's own site is not enough, nor is `*://*/*`.
    if (!api.origins(event.extension).includes('<all_urls>') && !(declaredPermissions(event.extension).activeTab && wasInvoked(event.extension.id, wc))) throw new Error("Either the '<all_urls>' or 'activeTab' permission is required.")
    // A tab shown a moment ago may not have painted yet.
    let image = await wc.capturePage().catch(() => null)
    for (let i = 0; i < 10 && (!image || image.isEmpty()) && !wc.isDestroyed(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      image = await wc.capturePage().catch(() => null)
    }
    if (!image || image.isEmpty()) throw new Error('Failed to capture tab: image readback failed')
    return options.format === 'png' ? image.toDataURL() : `data:image/jpeg;base64,${image.toJPEG(Math.min(100, Math.max(0, options.quality ?? 92))).toString('base64')}`
  })

  // There are no tab groups to report or to make.
  api.handle('tabs.group', () => {
    throw new Error(NO_GROUPS)
  })
  api.handle('tabs.ungroup', (_event, ids: number | number[]) => {
    sync()
    for (const id of Array.isArray(ids) ? ids : [ids]) rowById(id)
  })
  api.handle('tabGroups.query', () => [])
  for (const method of ['get', 'update', 'move']) {
    api.handle(`tabGroups.${method}`, (_event, id: number) => {
      throw new Error(`No group with id: ${id}.`)
    })
  }

  // -------------------------------------------------------------------------
  // chrome.windows
  // -------------------------------------------------------------------------

  const typed = (options: unknown): ((w: WinRow) => boolean) => {
    const types = (options as { windowTypes?: string[] } | undefined)?.windowTypes
    return (w) => !Array.isArray(types) || types.includes(w.type)
  }
  const populated = (options: unknown): boolean => !!(options as { populate?: boolean } | undefined)?.populate
  api.handle('windows.get', (event, id: number, options?: unknown) => {
    sync()
    return presentWindow(shot.windows.get(windowById(event, id).id)!, event.extension, populated(options))
  })
  api.handle('windows.getCurrent', (event, options?: unknown) => {
    sync()
    const win = currentWindow(event)
    if (!win) throw new Error('No current window')
    return presentWindow(shot.windows.get(win.id)!, event.extension, populated(options))
  })
  api.handle('windows.getLastFocused', (event, options?: unknown) => {
    sync()
    const win = lastFocused()
    if (!win) throw new Error('No last-focused window')
    return presentWindow(shot.windows.get(win.id)!, event.extension, populated(options))
  })
  api.handle('windows.getAll', (event, options?: unknown) => {
    sync()
    return [...shot.windows.values()].filter(typed(options)).map((w) => presentWindow(w, event.extension, populated(options)))
  })

  const positive = (value: unknown): number | undefined => typeof value === 'number' && value > 0 ? Math.round(value) : undefined
  const applyBounds = (win: Win, d: Json): void => {
    const next: Partial<Electron.Rectangle> = {}
    if (typeof d.left === 'number') next.x = Math.round(d.left)
    if (typeof d.top === 'number') next.y = Math.round(d.top)
    if (typeof d.width === 'number') next.width = Math.round(d.width)
    if (typeof d.height === 'number') next.height = Math.round(d.height)
    if (Object.keys(next).length) win.win.setBounds(next)
  }
  const applyState = (win: Win, state: unknown): void => {
    if (typeof state !== 'string') return
    if (state !== 'fullscreen' && win.win.isFullScreen()) win.win.setFullScreen(false)
    if (state === 'minimized') win.win.minimize()
    else if (state === 'maximized') win.win.maximize()
    else if (state === 'fullscreen' || state === 'locked-fullscreen') win.win.setFullScreen(true)
    else if (state === 'normal') {
      if (win.win.isMinimized()) win.win.restore()
      if (win.win.isMaximized()) win.win.unmaximize()
    }
  }
  const checkState = (d: Json): void => {
    if (typeof d.state === 'string' && d.state !== 'normal' && ['left', 'top', 'width', 'height'].some((k) => d[k] !== undefined && d[k] !== null)) throw new Error(STATE_WITH_BOUNDS)
    if (d.state === 'minimized' && d.focused === true) throw new Error("Invalid value for state. Minimized state cannot be combined with 'focused'.")
  }

  api.handle('windows.create', (event, d: Json = {}) => {
    sync()
    const { extension } = event
    // An incognito window has a profile of its own, without the user's extensions in it.
    if (d.incognito === true) throw new Error('Incognito mode is disabled.')
    checkState(d)
    const urls = (d.url === undefined || d.url === null ? [] : Array.isArray(d.url) ? d.url : [d.url]).map((url) => resolveUrl(extension, String(url)))
    const adopt = typeof d.tabId === 'number' ? rowById(d.tabId) : undefined
    const inactive = d.focused === false || d.state === 'minimized'
    const from = currentWindow(event)
    let win: Win
    if (d.type === 'popup' || d.type === 'panel') {
      if (adopt) throw new Error('Tabs can only be moved to and from normal windows.')
      win = windows.createLittle({ url: urls[0] ?? 'about:blank', profileId, inactive, popup: true, size: { width: positive(d.width), height: positive(d.height) } })
    } else {
      if (adopt) checkTransfer(adopt)
      const spaceId = from?.kind === 'main' ? spaceIn(from) : store.state.spaces.find((space) => space.profileId === profileId)?.id
      win = windows.createMain({ blank: true, inactive, spaceId })
      extensionWindows.add(win.id)
      if (adopt) transfer(adopt, win, true)
      urls.forEach((url, i) => home.set(open(win, url, i === 0 && !adopt), win.id))
      if (!adopt && !urls.length) home.set(open(win, undefined, true), win.id)
    }
    applyBounds(win, d)
    applyState(win, d.state)
    sync()
    return presentWindow(shot.windows.get(win.id) ?? winRow(win), extension, true)
  })

  api.handle('windows.update', (event, id: number, d: Json = {}) => {
    sync()
    const win = windowById(event, id)
    checkState(d)
    applyBounds(win, d)
    applyState(win, d.state)
    if (d.focused === true) win.win.focus()
    else if (d.focused === false && win.win.isFocused()) win.win.blur()
    if (d.drawAttention === true) win.win.flashFrame?.(true)
    sync()
    return presentWindow(winRow(win), event.extension)
  })

  api.handle('windows.remove', async (event, id: number) => {
    sync()
    const win = windowById(event, id)
    if (closingWindows.has(win.id)) return
    closingWindows.add(win.id)
    try {
      // A user-created window only shows the shared sidebar. Only extension-created windows close their Today rows.
      if (extensionWindows.has(win.id)) {
        const own = (shot.order.get(win.id) ?? []).map((key) => shot.rows.get(key)!)
        if (!await closeRows(own, win)) return
      }
      if (usable(win)) win.win.close()
    } finally {
      closingWindows.delete(win.id)
      sync()
    }
  })

  // -------------------------------------------------------------------------
  // chrome.sessions
  // -------------------------------------------------------------------------

  const session = (entry: ClosedTab, extension: Electron.Extension): Json => ({
    lastModified: Math.floor(entry.at / 1000),
    tab: {
      sessionId: entry.tab.id,
      index: Math.max(0, entry.index),
      windowId: mains()[0]?.id ?? -1,
      groupId: -1,
      active: false,
      highlighted: false,
      selected: false,
      pinned: false,
      incognito: false,
      discarded: false,
      autoDiscardable: true,
      frozen: false,
      ...(sees(extension, entry.tab.url) ? { url: chromeUrlFor(entry.tab.url), title: entry.tab.title, ...(entry.tab.favicon ? { favIconUrl: entry.tab.favicon } : {}) } : {})
    }
  })
  api.handle('sessions.getRecentlyClosed', ({ extension }, filter: { maxResults?: number } = {}) => {
    const max = filter?.maxResults ?? 25
    if (max < 0 || max > 25) throw new Error('Invalid value for maxResults: it must be between 0 and 25.')
    return closedTabs()
      .slice(0, max)
      .map((entry) => session(entry, extension))
  })
  api.handle('sessions.getDevices', () => [])
  api.handle('sessions.restore', (event, sessionId?: string) => {
    sync()
    const entry = sessionId === undefined || sessionId === null ? closedTabs()[0] : closedTabs().find((c) => c.tab.id === sessionId)
    if (!entry) throw new Error(sessionId === undefined || sessionId === null ? 'There are no recently closed sessions.' : `Invalid session id: "${sessionId}".`)
    const tab = tabs.reopenClosed(profileId, entry.tab.id)
    if (!tab) throw new Error(`Invalid session id: "${sessionId}".`)
    const win = [currentWindow(event), ...mains()].find((w) => w?.kind === 'main') ?? windows.createMain({ blank: true })
    home.set(tab.id, win.id)
    win.activateTab(tab.id)
    sync()
    const restored = present(shot.rows.get(tab.id)!, event.extension)
    return { lastModified: Math.floor(Date.now() / 1000), tab: { ...restored, ...(restored.pendingUrl ? { url: restored.pendingUrl } : {}) } }
  })

  // -------------------------------------------------------------------------
  // The library's events that carry a Tab
  // -------------------------------------------------------------------------

  const withTab = (at: number) => (args: unknown[], extensionId: string | undefined): unknown[] => {
    const id = (args[at] as { id?: number } | undefined)?.id
    const extension = extensionId ? api.extension(extensionId) : undefined
    if (typeof id !== 'number' || !extension) return args
    sync()
    const key = keyById.get(id)
    const row = key ? shot.rows.get(key) : undefined
    return row ? args.map((arg, i) => (i === at ? present(row, extension) : arg)) : args
  }
  api.mapEvent('action.onClicked', withTab(0))
  api.mapEvent('contextMenus.onClicked', withTab(1))

  const projectedRow = (id: number): Row | undefined => {
    const key = keyById.get(id)
    if (shotDirty || (key && !shot.rows.has(key))) sync()
    return key ? shot.rows.get(key) : undefined
  }

  return {
    detailsFor: (wc, extension) => {
      const tab = tabs.tabForWebContents(wc)
      if (!tab) return undefined
      if (shotDirty || !shot.rows.has(tab.id)) sync()
      const row = shot.rows.get(tab.id)
      return row ? present(row, extension) : undefined
    },
    detailsById: (id, extension) => {
      const row = projectedRow(id)
      return row ? present(row, extension) : undefined
    },
    contents: (id) => {
      const row = projectedRow(id)
      return row ? liveContents(row) : undefined
    },
    tab: (id) => {
      sync()
      return tabOf(rowById(id))
    },
    activeIn: (event, windowId) => {
      sync()
      const row = activeRow(typeof windowId === 'number' ? windowById(event, windowId) : currentWindow(event))
      return row ? tabOf(row) : undefined
    },
    ids: () => {
      sync()
      return [...shot.rows.values()].map((row) => row.id)
    }
  }
}
