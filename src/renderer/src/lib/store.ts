import { useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { AppState, Folder, OverlayState, Space, StatePatch, Tab, WindowState } from '@shared/types'
import { previewTabs } from '@shared/sidebar'
import { invoke, on } from './api'

interface UiStore {
  app: AppState | null
  windowId: number
  overlay: OverlayState | null
  newTabOpen: boolean
  themePreview?: { spaceId: string; theme: Space['theme'] | null }
  systemDark: boolean
  focused: boolean
  fullscreen: boolean
  /** Space chosen locally before main confirms, so switching feels instant. */
  spaceOverride: { spaceId: string; revision?: number } | null
}

export const useStore = create<UiStore>(() => ({
  app: null,
  windowId: Number(new URLSearchParams(location.search).get('windowId') ?? 0),
  overlay: null,
  newTabOpen: false,
  systemDark: matchMedia('(prefers-color-scheme: dark)').matches,
  focused: true,
  fullscreen: false,
  spaceOverride: null
}))

// The activation reply and window patch can arrive in either order. A matching
// Space ID alone may belong to an earlier visit during a quick reversal.
function pendingSpace(win: WindowState | undefined, request: UiStore['spaceOverride']): UiStore['spaceOverride'] {
  return win && request && (request.revision === undefined || (win.spaceRevision ?? 0) < request.revision) ? request : null
}

export function confirmSpace(request: NonNullable<UiStore['spaceOverride']>, revision: number | null): void {
  const s = useStore.getState()
  if (s.spaceOverride !== request) return
  useStore.setState({ spaceOverride: revision === null ? null : pendingSpace(winOf(s), { ...request, revision }) })
}

function receiveState(s: UiStore, app: AppState) {
  return { app, spaceOverride: pendingSpace(app.windows[s.windowId], s.spaceOverride) }
}

let booted = false
export function bootstrap(): void {
  if (booted || !window.openarc) return
  booted = true
  on('state', (app) => useStore.setState(s => receiveState(s, app)))
  on('statePatch', (patch) =>
    useStore.setState((s) => {
      if (!s.app) return {}
      return receiveState(s, applyPatch(s.app, patch))
    })
  )
  on('themePreview', (themePreview) => useStore.setState({ themePreview }))
  on('overlay', (overlay) => useStore.setState({ overlay }))
  on('newTabOpen', (newTabOpen) => useStore.setState({ newTabOpen }))
  on('windowFocus', (focused) => useStore.setState({ focused }))
  on('fullscreen', (fullscreen) => useStore.setState({ fullscreen }))
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => useStore.setState({ systemDark: e.matches }))
  window.openarc.subscribe()
  invoke('state.get').then((app) => {
    performance.mark('oa:state')
    useStore.setState((s) => ({ app: s.app ?? (app as AppState) }))
  })
}

/** Merges a patch so untouched slices and entries keep their identity (cheap re-render checks). */
function applyPatch(app: AppState, patch: StatePatch): AppState {
  const next = { ...app, ...patch.set } as AppState
  if (patch.download) {
    const downloads = [...next.downloads]
    const i = downloads.findIndex((d) => d.id === patch.download!.id)
    if (i < 0) downloads.unshift(patch.download)
    else downloads[i] = patch.download
    next.downloads = downloads
  }
  for (const [key, changes] of Object.entries(patch.entries) as [keyof StatePatch['entries'], Record<string, unknown> | undefined][]) {
    if (!changes) continue
    const map = { ...(next[key] as Record<string, unknown>) }
    for (const [id, value] of Object.entries(changes)) {
      if (value === null) delete map[id]
      else map[id] = value
    }
    if (key === 'tabs') reuseTabIndex(app.tabs, map as Record<string, Tab>, Object.keys(changes))
    ;(next as unknown as Record<string, unknown>)[key] = map
  }
  return next
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

type S = UiStore

const winOf = (s: S): WindowState | undefined => s.app?.windows[s.windowId]
export const activeSpaceIdOf = (s: S): string | undefined => s.spaceOverride?.spaceId ?? winOf(s)?.activeSpaceId

export function useWindowState(): WindowState | undefined {
  return useStore(winOf)
}

export function useWin<T>(select: (w: WindowState) => T): T | undefined {
  return useStore((s) => {
    const w = winOf(s)
    return w ? select(w) : undefined
  })
}

export function useActiveSpaceId(): string | undefined {
  return useStore(activeSpaceIdOf)
}

export const virtualSpace = (win: WindowState): Space => ({
  id: win.activeSpaceId,
  name: win.kind === 'incognito' ? 'Incognito' : 'Little OpenArc',
  icon: win.kind === 'incognito' ? '◐' : '◦',
  profileId: win.profileId,
  theme: { colors: ['#6E56CF'], mode: 'dark', grain: 0.08, intensity: 0.5 }
})

export function useActiveSpace(): Space | undefined {
  return useStore((s) => {
    const win = winOf(s)
    if (!s.app || !win) return s.app?.spaces[0]
    const id = activeSpaceIdOf(s)
    return s.app.spaces.find((sp) => sp.id === id) ?? (win.kind === 'main' ? s.app.spaces[0] : undefined)
  })
}

export function activeTabIdOf(s: S, spaceId?: string): string | null {
  const win = winOf(s)
  const id = spaceId ?? activeSpaceIdOf(s)
  return win && id ? win.activeTabBySpace[id] ?? null : null
}

function activeTabOf(app: AppState, win: WindowState, spaceId = win.activeSpaceId): Tab | null {
  const id = win.activeTabBySpace[spaceId]
  return id ? app.tabs[id] ?? null : null
}

export function focusedTabOf(app: AppState, win: WindowState, spaceId = win.activeSpaceId): Tab | null {
  const active = activeTabOf(app, win, spaceId)
  if (!active) return null
  if (active.splitId && win.focusedTabId) {
    const split = app.splits[active.splitId]
    if (split?.tabIds.includes(win.focusedTabId)) return app.tabs[win.focusedTabId] ?? active
  }
  return active
}

const focusedTabSelector = (s: S): Tab | null => {
  const win = winOf(s)
  return s.app && win ? focusedTabOf(s.app, win, activeSpaceIdOf(s)) : null
}

export function useFocusedTab(): Tab | null {
  return useStore(focusedTabSelector)
}

const byOrder = (a: { order: number }, b: { order: number }): number => a.order - b.order

interface TabIndex {
  favorites: Map<string, Tab[]>
  today: Map<string, Tab[]>
  pinned: Map<string, Tab[]>
  scoped: Map<number, Tab[]>
  mediaIds: string[]
}

const EMPTY_TABS: Tab[] = []
const EMPTY_FOLDERS: Folder[] = []
const tabIndexCache = new WeakMap<Record<string, Tab>, TabIndex>()
const folderIndexCache = new WeakMap<Record<string, Folder>, Map<string, Folder[]>>()

function reuseTabIndex(previous: Record<string, Tab>, next: Record<string, Tab>, ids: string[]): void {
  if (ids.length > 8) return // A batch is cheaper to reindex in one pass.
  const cached = tabIndexCache.get(previous)
  if (!cached) return
  const index = { ...cached }
  for (const id of ids) {
    const a = previous[id]
    const b = next[id]
    if (!a || !b || a.location !== b.location || a.spaceId !== b.spaceId || a.folderId !== b.folderId || a.order !== b.order || a.profileId !== b.profileId || a.windowScope !== b.windowScope) return
    if (!!a.media !== !!b.media) return
    const replace = <K,>(map: Map<K, Tab[]>, key: K): Map<K, Tab[]> => {
      const list = map.get(key)
      return list ? new Map(map).set(key, list.map((t) => t.id === id ? b : t)) : map
    }
    if (a.windowScope !== null) index.scoped = replace(index.scoped, a.windowScope)
    else if (a.location === 'favorite') index.favorites = replace(index.favorites, a.profileId)
    else if (a.location === 'today' && a.spaceId) index.today = replace(index.today, a.spaceId)
    else index.pinned = replace(index.pinned, a.spaceId + ':' + (a.folderId ?? ''))
  }
  tabIndexCache.set(next, index)
}

/** Single-pass bucket index per `app.tabs` identity so every Space and open folder does O(1) lookups. */
function indexTabs(tabs: Record<string, Tab>): TabIndex {
  let index = tabIndexCache.get(tabs)
  if (index) return index
  index = { favorites: new Map(), today: new Map(), pinned: new Map(), scoped: new Map(), mediaIds: [] }
  const push = <K,>(map: Map<K, Tab[]>, key: K, tab: Tab): void => {
    const list = map.get(key)
    if (list) list.push(tab)
    else map.set(key, [tab])
  }
  for (const t of Object.values(tabs)) {
    if (t.media) index.mediaIds.push(t.id)
    if (t.windowScope !== null) {
      push(index.scoped, t.windowScope, t)
    } else if (t.location === 'favorite') {
      push(index.favorites, t.profileId, t)
    } else if (t.location === 'today' && t.spaceId) {
      push(index.today, t.spaceId, t)
    } else if (t.location === 'pinned' && t.spaceId) {
      push(index.pinned, `${t.spaceId}:${t.folderId ?? ''}`, t)
    }
  }
  for (const map of [index.favorites, index.today, index.pinned, index.scoped] as Map<unknown, Tab[]>[]) {
    for (const list of map.values()) list.sort(byOrder)
  }
  tabIndexCache.set(tabs, index)
  return index
}

export function mediaTabIds(tabs: Record<string, Tab>): readonly string[] {
  return indexTabs(tabs).mediaIds
}

function indexFolders(folders: Record<string, Folder>): Map<string, Folder[]> {
  let index = folderIndexCache.get(folders)
  if (index) return index
  index = new Map()
  for (const f of Object.values(folders)) {
    const key = `${f.spaceId}:${f.parentId ?? ''}`
    const list = index.get(key)
    if (list) list.push(f)
    else index.set(key, [f])
  }
  folderIndexCache.set(folders, index)
  return index
}

/** Today tabs of a space (or the window's own tabs for Little OpenArc / incognito). */
export function useTodayTabs(spaceId: string): Tab[] {
  return useStore(
    useShallow((s) => {
      const win = winOf(s)
      if (!s.app || !win) return EMPTY_TABS
      const idx = indexTabs(s.app.tabs)
      if (win.kind !== 'main') {
        const list = idx.scoped.get(win.id) ?? EMPTY_TABS
        return win.peekTabId ? list.filter((t) => t.id !== win.peekTabId) : list
      }
      return idx.today.get(spaceId) ?? EMPTY_TABS
    })
  )
}

export function useHasTodayTabs(spaceId: string): boolean {
  return useStore((s) => {
    const win = winOf(s)
    if (!s.app || !win) return false
    const idx = indexTabs(s.app.tabs)
    if (win.kind !== 'main') {
      const list = idx.scoped.get(win.id)
      return !!list?.some((t) => t.id !== win.peekTabId)
    }
    return (idx.today.get(spaceId)?.length ?? 0) > 0
  })
}

export function useFavorites(): Tab[] {
  return useStore(
    useShallow((s) => {
      const win = winOf(s)
      if (!s.app || !win || win.kind !== 'main') return EMPTY_TABS
      return indexTabs(s.app.tabs).favorites.get(win.profileId) ?? EMPTY_TABS
    })
  )
}

/** Sort a folder only when one of its two lists changes. */
export function usePinnedEntries(spaceId: string, parentId: string | null, previews?: Record<string, string>): (Folder | Tab)[] {
  const key = `${spaceId}:${parentId ?? ''}`
  const folders = useStore(useShallow((s) => (s.app && !previews ? indexFolders(s.app.folders).get(key) : undefined) ?? EMPTY_FOLDERS))
  const tabs = useStore(useShallow((s) => s.app && previews && parentId ? previewTabs(s.app, previews, parentId) : (s.app && indexTabs(s.app.tabs).pinned.get(key)) ?? EMPTY_TABS))
  return useMemo(() => folders.length ? [...folders, ...tabs].sort(byOrder) : tabs, [folders, tabs])
}

export const isFolder = (x: Folder | Tab): x is Folder => !('url' in x)

export function tabTitle(t: Tab): string {
  if (t.customTitle) return t.customTitle
  if (t.title) return t.title
  if (!t.url || t.url === 'about:blank') return 'New Tab'
  try {
    return new URL(t.url).hostname.replace(/^www\./, '')
  } catch {
    return t.url
  }
}
