import { app } from 'electron'
import type { ActionPayload } from '@shared/actions'
import type { Folder, Tab } from '@shared/types'
import { nativeWindowId, nativeWindows } from './nativeWindows'
import { store } from './store'
import { selectionSpaceId, splitSides } from '@shared/sidebar'
import { shownUrl } from '@shared/urls'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

type Window = BrowserWindowController
type Placement = Omit<ActionPayload<'tab.move'>, 'tabId'>
type Edit = (win: Window, action: 'pin' | 'unpin' | 'favorite' | 'unfavorite' | 'move' | 'unsplit' | Placement, tabId: string, spaceId: string) => void
type Request = { action?: string; window?: string; tab?: string; space?: string; withTab?: string; side?: keyof typeof splitSides; url?: string; background?: boolean; location?: string; position?: string; relativeTo?: string }
const locations = { today: 'unpinned', favorite: 'topApp', pinned: 'pinned' }

function webAddress(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 32768 || /[\u0000-\u001f]/.test(raw)) return ''
  const url = URL.parse(raw)
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''
}

function readable(win: Window): boolean {
  return win.kind !== 'incognito' && !win.win.isDestroyed() && !!win.state
}

function available(win: Window, row: Tab): boolean {
  if (row.sharedTabId || row.id === win.state.peekTabId) return false
  if (win.kind === 'little') return row.windowScope === win.id
  if (row.windowScope !== null) return false
  return store.state.spaces.some(sp => !sp.draft && sp.profileId === row.profileId && (sp.id === row.spaceId || row.location === 'favorite' && sp.id === win.state.activeSpaceId))
}

/** NSJSONSerialization rejects the whole snapshot over one unpaired surrogate. */
const wellFormed = (text: string): string => text.replace(/\p{Cs}/gu, '\ufffd')

function describe(win: Window, row: Tab) {
  const page = tabs.get(win.pageId(row.id)) ?? row
  const url = webAddress(shownUrl(page))
  return {
    id: row.id,
    title: url ? wellFormed((row.customTitle || page.title).slice(0, 2048)) : '',
    url, loading: page.loading, location: locations[row.location], space: row.spaceId ?? ''
  }
}

const structure = (row: Tab) => [row.spaceId, row.folderId, row.windowScope, row.sharedTabId, row.profileId, row.location, row.order].join('/')

// A pin's order is local to its folder. Scriptable tabs include folded pins.
function orderTabs(items: Tab[], spaces: { id: string }[]): Tab[] {
  const rank = new Map(spaces.map((space, index) => [space.id, index]))
  const rows = items.map(tab => {
    const space = tab.location === 'favorite' ? -1 : rank.get(tab.spaceId ?? '') ?? spaces.length
    const path = [tab.order]
    if (tab.location === 'pinned' && tab.folderId) {
      const seen = new Set<string>()
      let folderId: string | null = tab.folderId
      while (folderId && !seen.has(folderId)) {
        seen.add(folderId)
        const folder: Folder = store.state.folders[folderId]
        if (!folder || folder.spaceId !== tab.spaceId) break
        path.unshift(folder.order)
        folderId = folder.parentId
      }
    }
    return { tab, space, today: Number(tab.location === 'today'), path }
  })
  rows.sort((a, b) => {
    if (a.space !== b.space) return a.space - b.space
    if (a.today !== b.today) return a.today - b.today
    for (let i = 0; i < Math.min(a.path.length, b.path.length); i++) {
      if (a.path[i] !== b.path[i]) return a.path[i] - b.path[i]
    }
    return b.path.length - a.path.length
  })
  return rows.map(row => row.tab)
}

function snapshot(win: Window, changed?: Set<string>) {
  const focused = tabs.get(win.focusedTabId() ?? '')
  const active = focused?.sharedTabId ? tabs.get(focused.sharedTabId) : focused
  const spaces = win.kind === 'main' ? store.state.spaces.filter(sp => !sp.draft).map(sp => ({ id: sp.id, title: wellFormed(sp.name) })) : []
  const items = (changed ? Array.from(changed, id => store.state.tabs[id]) : Object.values(store.state.tabs))
    .filter(row => row && available(win, row))
  return {
    id: String(win.id), mode: win.kind === 'main' ? 'normal' : 'little',
    activeSpace: spaces.some(sp => sp.id === win.state.activeSpaceId) ? win.state.activeSpaceId : '',
    activeTab: active && available(win, active) && win.canTargetTab(active.id) ? active.id : '',
    ...(changed ? { incremental: true } : { spaces }),
    tabs: (changed ? items : orderTabs(items, spaces)).map(row => describe(win, row))
  }
}

// Direct Apple events bypass the CLI. Reject extra fields such as an unsupported
// private mode instead of silently opening the URL in a regular window.
function validRequest(request: Request): boolean {
  const { action } = request
  if (!action || typeof action !== 'string') return false
  for (const [key, value] of Object.entries(request)) {
    if (key === 'action') continue
    if (key === 'background' && action === 'open' && typeof value === 'boolean') continue
    if (typeof value !== 'string' || !value) return false
    if (key === 'window' && !['list', 'new-window', 'little'].includes(action)) continue
    if (key === 'url' && ['open', 'navigate', 'new-window', 'little'].includes(action)) continue
    if (key === 'space' && ['open', 'move', 'focus'].includes(action)) continue
    if (key === 'tab' && !['list', 'open', 'little', 'new-window', 'raise', 'close-window', 'focus'].includes(action)) continue
    if (key === 'withTab' && action === 'split') continue
    if (key === 'side' && action === 'split' && Object.hasOwn(splitSides, value)) continue
    if (key === 'location' && ['open', 'set-location'].includes(action) && Object.values(locations).includes(value)) continue
    if (action === 'open' && key === 'position' && ['beginning', 'end', 'before', 'after'].includes(value)) continue
    if (action === 'open' && key === 'relativeTo') continue
    return false
  }
  if ((request.position === 'before' || request.position === 'after') !== !!request.relativeTo) return false
  return action !== 'set-location' || !!request.location
}

function placement(position: string, location: string | undefined, spaceId: string, anchor?: Tab): Placement {
  return {
    location: location === 'topApp' ? 'favorite' : location === 'pinned' ? 'pinned' : 'today',
    spaceId, folderId: anchor?.folderId, anchorId: anchor?.id, after: position === 'after',
    index: position === 'beginning' ? 0 : Number.MAX_SAFE_INTEGER
  }
}

function prepareSelection(win: Window): boolean {
  if (win.hasPendingInput) return false
  if (!win.state.peekTabId) return true
  if (win.kind !== 'main') return false
  win.expandPeek('preserve')
  return !win.state.peekTabId
}

function listedWindow(win: Window) {
  const view = snapshot(win)
  const visible = new Set(view.tabs.map(tab => tab.id))
  const splits = Object.values(store.state.splits)
    .filter(split => split.tabIds.every(id => visible.has(id)))
    .map(({ id, tabIds, direction, sizes }) => ({ id, tabIds, direction, sizes }))
  return { ...view, splits }
}

function savedTab(id?: string) {
  return id && Object.hasOwn(store.state.tabs, id) ? tabs.get(id) : undefined
}

function tabWindow(row: Tab, other?: Tab) {
  if (row.windowScope !== null) return null
  // A single sidebar ID can represent different documents in two windows.
  // A split containing a Favorite takes its Space from the ordinary pane.
  const space = selectionSpaceId(store.state, row) ?? other?.spaceId
  const showing = windows.mainShowingTab(row.id)
  if (showing && (!space || showing.state.activeSpaceId === space)) return showing
  const matching = space && windows.mainForSpace(space)
  if (matching) return matching
  return windows.anyMain(row.profileId) ?? (row.location !== 'favorite' && !other ? windows.anyMain() : null)
}

function perform(request: Request, edit: Edit) {
  if (!validRequest(request)) return
  const { action, window, tab, space, url, background, withTab, location, position, relativeTo } = request
  if (['raise', 'close-window'].includes(action ?? '') && !window) return
  const regular = windows.all().filter(readable)
  if (action === 'list') return regular.map(listedWindow)
  const target = webAddress(url)
  if (['open', 'navigate', 'little'].includes(action ?? '') && !target) return
  if (action === 'new-window' || action === 'little') {
    if (url !== undefined && !target) return
    const created = action === 'little' ? windows.createLittle({ url: target }) : windows.createMain({ url: target, blank: true })
    return { window: String(created.id), tab: created.activeTabId() }
  }
  const anchor = savedTab(relativeTo)
  const row = savedTab(tab)
  const other = savedTab(withTab)
  const preferred = space ?? anchor?.spaceId
  const win = window !== undefined
    ? regular.find(w => String(w.id) === window)
    : row ? tabWindow(row, other)
    : (preferred && windows.mainForSpace(preferred)) || windows.anyMain(anchor?.location === 'favorite' ? anchor.profileId : undefined)
  // Only an unbound open can switch to a fresh window. Named windows and
  // relative positions must keep their target, including while it is busy.
  if (action === 'open' && window === undefined && (!win || (!background && win.hasPendingInput))) {
    if (relativeTo) return
    if (space !== undefined && !store.state.spaces.some(sp => !sp.draft && sp.id === space)) return
    const created = windows.createMain({ blank: true, url: target, spaceId: space, inactive: background === true })
    const id = created.activeTabId()
    if (id && position) edit(created, placement(position, location, created.state.activeSpaceId), id, created.state.activeSpaceId)
    else if (id && (location === 'pinned' || location === 'topApp')) edit(created, location === 'pinned' ? 'pin' : 'favorite', id, created.state.activeSpaceId)
    return { window: String(created.id), tab: id }
  }
  if (!win || !readable(win)) return
  const destination = win.kind === 'main' && store.state.spaces.find(sp => !sp.draft && sp.id === space)
  if (space !== undefined && !destination) return
  switch (action) {
    case 'open': {
      if (win.kind !== 'main') return
      if (relativeTo && (!anchor || !available(win, anchor) || !win.canTargetTab(relativeTo) ||
          (anchor.folderId && store.state.folders[anchor.folderId]?.spaceId !== anchor.spaceId) ||
          (space && space !== anchor.spaceId) || (location && location !== locations[anchor.location]))) return
      const spaceId = anchor?.spaceId ?? space
      const section = anchor ? locations[anchor.location] : location
      // A Favorite has no Space of its own. Open in the requested Space first
      // so its profile, selection and the returned window reference agree.
      if (section === 'topApp' && background && destination && destination.profileId !== win.state.profileId) return
      if (!background && !prepareSelection(win)) return
      const create = () => {
        const id = win.newTab({ spaceId, url: target, background: background === true, ...(section === 'pinned' && { location: 'pinned' }), ...(anchor?.folderId && { folderId: anchor.folderId }) })
        if (!id) return
        const owner = tabs.get(id)?.spaceId ?? spaceId ?? win.state.activeSpaceId
        if (position) edit(win, placement(position, section, owner, anchor), id, owner)
        else if (section === 'topApp') edit(win, 'favorite', id, owner)
        return id
      }
      const id = position ? store.action(create) : create()
      if (!id) return
      if (background !== true) win.reveal('tab')
      return { window: String(win.id), tab: id }
    }
    case 'focus':
      if (!destination || !prepareSelection(win)) return
      win.activateSpace(destination.id)
      win.reveal('tab')
      return { space: destination.id }
    case 'raise':
      win.reveal('window')
      return { window: String(win.id) }
    case 'close-window':
      if (win.hasPendingInput) return
      win.win.close()
      return { requested: true }
  }
  if (!tab || !row || !available(win, row) || !win.canTargetTab(tab)) return
  const page = win.pageId(tab)
  // Sidebar changes affect every copy, including split panes in other windows.
  const renaming = (id: string) => regular.some(w => w.isRenamingTab(id))
  const interruptsEdit = (id: string, retainedSpace?: string) => regular.some(w =>
    w.isRenamingTab(id) || (w.hasPendingInput && w.state.activeSpaceId !== retainedSpace && w.shownTabIds().includes(w.pageId(id)))
  )
  switch (action) {
    case 'select':
      if (!prepareSelection(win)) return
      win.activateTab(tab)
      win.reveal('tab')
      break
    case 'close':
      if (interruptsEdit(tab)) return
      void tabs.requestClose(tab, 'closed', { owner: win })
      return { requested: true }
    case 'move':
      if (!destination || row.profileId !== destination.profileId) return
      if (row.spaceId !== destination.id && interruptsEdit(tab)) return
      edit(win, action, tab, destination.id)
      break
    case 'set-location': {
      if (win.kind !== 'main' || row.windowScope !== null) return
      if (locations[row.location] === location) break
      if (renaming(tab)) return
      if (location === 'topApp' && row.profileId !== win.state.profileId) return
      if (row.location === 'favorite' && interruptsEdit(tab, selectionSpaceId(store.state, row) ?? win.state.activeSpaceId)) return
      const change = location === 'topApp' ? 'favorite' : location === 'unpinned' ? 'unpin' : row.location === 'favorite' ? 'unfavorite' : 'pin'
      edit(win, change, tab, row.spaceId ?? win.state.activeSpaceId)
      break
    }
    case 'pin':
    case 'unpin':
      if (row.windowScope !== null || !row.spaceId || row.location !== (action === 'pin' ? 'today' : 'pinned') || renaming(tab)) return
      edit(win, action, tab, row.spaceId)
      break
    case 'split': {
      if (!other || !available(win, other) || other.profileId !== row.profileId || !win.canAddSplit(tab, [other.id])) return
      const placement = request.side && splitSides[request.side]
      if (placement && row.splitId && store.state.splits[row.splitId]?.direction !== placement.direction) return
      if (interruptsEdit(tab) || interruptsEdit(other.id) || !prepareSelection(win)) return
      win.addSplit({ tabId: tab, withTabId: other.id, ...placement })
      win.dismissIdleCommandBar()
      break
    }
    case 'unsplit':
      if (!row.splitId || !win.canEditSplit(row.splitId) || interruptsEdit(tab) || !prepareSelection(win)) return
      edit(win, action, tab, '')
      win.dismissIdleCommandBar()
      break
    case 'navigate':
    case 'reload':
    case 'stop':
    case 'back':
    case 'forward': {
      if (win.isSharedPreview(page)) return
      // A background tab reference can name the document displayed in another
      // window. Use document IDs so independent copies keep their own fields.
      const displaying = regular.filter(w => w.shownTabIds().includes(page))
      if (displaying.some(w => w.hasPendingInput)) return
      const changesAddress = action === 'navigate' || (action === 'back' && tabs.get(page)?.canGoBack) || (action === 'forward' && tabs.get(page)?.canGoForward)
      if (action === 'navigate') tabs.navigateUrl(page, target)
      else if (action === 'back') {
        if (tabs.back(page, { owner: win, canClose: () => !interruptsEdit(tab) }) === 'blocked') return
      } else tabs[action](page)
      if (changesAddress) for (const w of displaying) w.dismissIdleCommandBar(page)
      break
    }
    default: return
  }
  return { tab }
}

export function registerAutomation(edit: Edit): void {
  const native = nativeWindows()
  if (!native?.registerAutomation || !native.setScriptWindow) return
  let timer: NodeJS.Timeout | undefined
  const layout = new Map<string, string>()
  const profiles = new WeakMap<Window, string>()
  const changed = new Set<string>()
  let full = true
  const publish = (listed?: Map<string, ReturnType<typeof snapshot>>): void => {
    clearTimeout(timer)
    timer = undefined
    if (full) {
      layout.clear()
      for (const row of Object.values(store.state.tabs)) if (row.windowScope === null) layout.set(row.id, structure(row))
    }
    for (const win of windows.all()) {
      if (!readable(win)) continue
      const refresh = full || profiles.get(win) !== win.state.profileId || win.kind === 'little'
      const projection = listed?.get(String(win.id)) ?? snapshot(win, refresh ? undefined : changed)
      native.setScriptWindow?.(nativeWindowId(win.win), JSON.stringify(projection))
      profiles.set(win, win.state.profileId)
    }
    full = false
    changed.clear()
  }
  if (!native.registerAutomation(raw => {
    try {
      const result = perform(JSON.parse(raw), edit)
      if (!result) return ''
      full = true
      // A list reply already contains every full window snapshot, including folded folders.
      publish(Array.isArray(result) ? new Map(result.map(item => [item.id, item])) : undefined)
      return JSON.stringify(result)
    } catch {
      return ''
    }
  })) return
  // Throttle background page churn. A script mutation publishes immediately before its Apple event reply.
  const change = store.onChange(patch => {
    if (patch && !patch.entries.tabs && !patch.entries.windows && !patch.set.spaces && !patch.entries.splits && !patch.entries.folders) return
    if (!patch || patch.set.spaces || patch.entries.folders) full = true
    if (!full && patch?.entries.tabs) {
      for (const [id, row] of Object.entries(patch.entries.tabs)) {
        if (!row || (row.windowScope === null || layout.has(id)) && layout.get(id) !== structure(row)) {
          full = true
          break
        }
        if (row.windowScope === null || row.sharedTabId) changed.add(row.sharedTabId ?? id)
      }
    }
    timer ??= setTimeout(publish, 80)
  })
  app.once('will-quit', () => {
    clearTimeout(timer)
    change()
  })
}
