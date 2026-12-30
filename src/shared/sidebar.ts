import type { AppState, Tab, WindowState } from './types'

export const splitSides = {
  left: { direction: 'row', position: 'start' },
  right: { direction: 'row', position: 'end' },
  top: { direction: 'column', position: 'start' },
  bottom: { direction: 'column', position: 'end' }
} as const

export function splitCommandPlacement(command: string) {
  switch (command) {
    case 'split.addLeft': return splitSides.left
    case 'split.addRight': return splitSides.right
    case 'split.addTop': return splitSides.top
    case 'split.addVertical':
    case 'split.addBottom': return splitSides.bottom
  }
}

/** Only a split made entirely of Favorites can follow the user to another Space. */
export function selectionSpaceId(s: AppState, tab: Tab): string | null {
  if (tab.location !== 'favorite' || !tab.splitId) return tab.spaceId
  for (const id of s.splits[tab.splitId]?.tabIds ?? []) {
    const spaceId = s.tabs[id]?.spaceId
    if (spaceId) return spaceId
  }
  return null
}

export function canSplitPeek(app: AppState, win?: WindowState): boolean {
  if (!win?.peekTabId || win.kind === 'little') return false
  const parent = app.tabs[win.activeTabBySpace[win.activeSpaceId] ?? '']
  return !!parent && (!parent.splitId || app.splits[parent.splitId]?.tabIds.length < 4)
}

/** A split may span several folders or include both pinned and Today tabs. */
export function rowAtDestination(s: AppState, tab: Tab, spaceId: string, location: 'pinned' | 'today', folderId: string | null = null): boolean {
  if (tab.spaceId !== spaceId || tab.location !== location || tab.folderId !== folderId) return false
  return !tab.splitId || !!s.splits[tab.splitId]?.tabIds.every(id => {
    const pane = s.tabs[id]
    return pane?.spaceId === spaceId && pane.location === location && pane.folderId === folderId
  })
}

// sidebarCollapsed stores the window's preference. Without a selected page the
// sidebar stays visible, inset over the blank pane when unpinned.
export function sidebarHidden(win?: WindowState): boolean {
  return !!win?.sidebarCollapsed && !!win.activeTabBySpace[win.activeSpaceId]
}

export function sidebarInset(win?: WindowState): boolean {
  return !!win && (win.sidebarCollapsed || win.kind === 'incognito') && !win.activeTabBySpace[win.activeSpaceId]
}

/** The unpinned sidebar floats this far in from the window, over a page and in a blank Space. */
export const SIDEBAR_FLOAT = 5
/** Sliding out also clears the 8 pt shadow. */
export const SIDEBAR_HIDE_MARGIN = SIDEBAR_FLOAT + 8
export const floatingSidebarWidth = (width: number, kind?: WindowState['kind']): number => kind === 'incognito' ? width - 14 : width

/** The row belongs under the first folded folder visible from the root. */
export function foldedParent(s: AppState, tab?: Tab): string | undefined {
  if (tab?.location !== 'pinned' || !tab.folderId) return
  let folded: string | undefined
  const seen = new Set<string>()
  for (let id: string | null = tab.folderId; id; id = s.folders[id].parentId) {
    const folder = s.folders[id]
    if (!folder || folder.spaceId !== tab.spaceId || seen.has(id)) return
    seen.add(id)
    if (!folder.open) folded = id
  }
  return folded
}

export function folderPreviews(s: AppState, win: WindowState, spaceId: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [id, parent] of Object.entries(win.folderPreviews ?? {})) {
    const tab = s.tabs[id]
    if (tab?.spaceId === spaceId && tab.live && win.mru.includes(id) && foldedParent(s, tab) === parent) result[id] = parent
  }
  const active = win.activeTabBySpace[spaceId]
  if (active) {
    const tab = s.tabs[active]
    const parent = tab?.spaceId === spaceId && foldedParent(s, tab)
    if (parent) result[active] = parent
  }
  return result
}

export function previewTabs(s: AppState, previews: Record<string, string>, folderId: string): Tab[] {
  return Object.keys(previews).filter(id => previews[id] === folderId && s.tabs[id])
    .map(id => s.tabs[id]).sort((a, b) => a.order - b.order)
}

export function hiddenInFolder(s: AppState, win: WindowState, id: string): boolean {
  const folder = s.folders[id]
  const tab = s.tabs[id]
  const spaceId = folder?.spaceId ?? tab?.spaceId
  if (!spaceId || (!folder && tab.location !== 'pinned')) return false
  const split = tab?.splitId && s.splits[tab.splitId]
  const members = split ? split.tabIds : [id]
  if (s.spaces.find(sp => sp.id === spaceId)?.pinnedOpen === false) return !!folder || !members.includes(win.activeTabBySpace[spaceId] ?? '')
  for (let parent = folder?.parentId ?? tab?.folderId; parent; parent = s.folders[parent].parentId) {
    if (s.folders[parent]?.open) continue
    if (folder) return true
    const previews = folderPreviews(s, win, spaceId)
    return !members.some(member => previews[member])
  }
  return false
}
