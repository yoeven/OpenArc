import { selectionSpaceId } from '@shared/sidebar'
import { cleanLinkRouting } from '@shared/linkRouting'
import type { AppState, Space, Tab, WindowState } from '@shared/types'

export const MAX_RECENT_TABS = 30

export function setWindowSpace(w: WindowState | AppState['lastSession'], space: Space): void {
  if ('kind' in w) {
    if (w.activeSpaceId !== space.id || w.profileId !== space.profileId) w.spaceRevision = (w.spaceRevision ?? 0) + 1
    w.profileId = space.profileId
  }
  w.activeSpaceId = space.id
}

/** Keep one recency order, without letting a busy profile evict the others' tabs. */
export function regularRecentIds(tabs: AppState['tabs'], ids: string[]): string[] {
  const recent = new Set<string>()
  const counts = new Map<string, number>()
  for (const id of ids) {
    const tab = typeof id === 'string' && tabs[id]
    if (!tab || tab.windowScope !== null || recent.has(id)) continue
    const count = counts.get(tab.profileId) ?? 0
    if (count >= MAX_RECENT_TABS) continue
    counts.set(tab.profileId, count + 1)
    recent.add(id)
  }
  return [...recent]
}

const maps = ['tabs', 'folders', 'splits'] as const
const structural = ['profileId', 'location', 'folderId', 'spaceId', 'order', 'splitId', 'customTitle', 'customIcon', 'savedUrl', 'savedTitle'] as const

export function snapshot(s: AppState) {
  const tabs: Record<string, Tab> = {}
  for (const tab of Object.values(s.tabs)) if (tab.windowScope === null) tabs[tab.id] = { ...tab }
  const splits = Object.fromEntries(Object.entries(s.splits).filter(([, split]) => split.tabIds.every((id) => tabs[id])))
  return { tabs, folders: structuredClone(s.folders), splits: structuredClone(splits), archive: new Set(s.archive.map((a) => a.id)), spaceIds: new Set(s.spaces.map(sp => sp.id)) }
}

type Change = { map: (typeof maps)[number]; id: string; before?: object; after?: object; partial?: boolean }
export interface UndoEntry {
  changes: Change[]
  archived: AppState['archive']
  /** Pages in use that Undo removed. They stay in the Archive until Redo returns them. */
  left?: AppState['archive']
  promotion?: { space: Space; index: number; sourceId: string }
}

export function changesSince(before: ReturnType<typeof snapshot>, s: AppState): UndoEntry {
  const changes: Change[] = []
  for (const map of maps) {
    const old = before[map]
    const next = s[map]
    for (const id of new Set([...Object.keys(old), ...Object.keys(next)])) {
      const a = old[id]
      const b = next[id]
      if (!a && map === 'tabs' && s.tabs[id]?.windowScope !== null) continue
      if (!a && map === 'splits' && s.splits[id]?.tabIds.some((key) => s.tabs[key]?.windowScope !== null)) continue
      if (!a || !b) {
        changes.push({ map, id, before: a, after: b && structuredClone(b) })
      } else {
        const keys = map === 'tabs' ? structural : Object.keys({ ...a, ...b })
        const changed = keys.filter((key) => {
          // Source links added to existing folders on import are bookkeeping, not an undoable edit.
          if (map === 'folders' && (key === 'arcItemId' || key === 'arcItemAliases' || key === 'importSource' || key === 'importRoot')) return false
          const x = Reflect.get(a, key)
          const y = Reflect.get(b, key)
          return x !== y && (!Array.isArray(x) || JSON.stringify(x) !== JSON.stringify(y))
        })
        if (!changed.length) continue
        // Undoing a profile move must not carry later visits or pin replacements into the other session.
        const fields = map === 'tabs' && changed.includes('profileId')
          ? [...new Set([...changed, 'url', 'title', 'favicon', 'savedUrl', 'savedTitle'])]
          : changed
        const pick = (v: object) => Object.fromEntries(fields.map((k) => [k, structuredClone(Reflect.get(v, k))]))
        changes.push({ map, id, before: pick(a), after: pick(b), partial: true })
      }
    }
  }
  const entry: UndoEntry = { changes, archived: s.archive.filter((a) => !before.archive.has(a.id)) }
  // Turning a folder into a Space removes the root and creates a destination in one action.
  const index = s.spaces.findIndex(sp => !before.spaceIds.has(sp.id))
  if (index >= 0) {
    const root = changes.find(c => c.map === 'folders' && !c.after)
    if (root) entry.promotion = { space: structuredClone(s.spaces[index]), index, sourceId: before.folders[root.id].spaceId }
  }
  return entry
}

function applyPromotion(s: AppState, { space, index, sourceId }: NonNullable<UndoEntry['promotion']>, undo: boolean): void {
  const source = s.spaces.find(sp => sp.id === sourceId)
  if (!source) return
  const current = s.spaces.find(sp => sp.id === space.id)
  if (undo) {
    // Ordinary Space edits and new tabs need not be separate undo entries.
    if (JSON.stringify(current) !== JSON.stringify(space) || Object.values(s.tabs).some(t => t.spaceId === space.id) ||
      Object.values(s.folders).some(f => f.spaceId === space.id)) return
    s.spaces = s.spaces.filter(sp => sp.id !== space.id)
  } else if (!current) {
    s.spaces.splice(index, 0, structuredClone(space))
  }
  const from = undo ? space : source
  const to = undo ? source : current ?? space
  for (const w of [s.lastSession, ...Object.values(s.windows)]) {
    if (w.activeSpaceId !== from.id || ('kind' in w && w.kind !== 'main')) continue
    const active = w.activeTabBySpace[from.id]
    const follows = active && s.tabs[active]?.spaceId === to.id
    if (!undo && !follows) continue
    setWindowSpace(w, to)
    if (follows) w.activeTabBySpace[to.id] = active
    if ('kind' in w) {
      if (!follows) w.focusedTabId = w.activeTabBySpace[to.id] ?? null
    }
  }
}

export function applyEntry(s: AppState, entry: UndoEntry, direction: 'before' | 'after', runtime: Partial<Tab>): void {
  for (const change of entry.changes) {
    const { map, id } = change
    const value = change[direction]
    if (!value) delete s[map][id]
    else if (change.partial) {
      if (s[map][id]) Object.assign(s[map][id], structuredClone(value))
    } else {
      const row = structuredClone(value)
      if (map === 'tabs') Object.assign(row, runtime)
      Reflect.set(s[map], id, row)
    }
  }
  if (entry.promotion) applyPromotion(s, entry.promotion, direction === 'before')
  const ids = new Set(entry.archived.map((a) => a.id))
  s.archive = s.archive.filter((a) => !ids.has(a.id))
  if (direction === 'after') s.archive.unshift(...entry.archived)
  repairReferences(s)
}

export function repairReferences(s: AppState): void {
  if (s.settings?.linkRouting) s.settings.linkRouting = cleanLinkRouting(s.settings.linkRouting, s.spaces, 'read')
  const spaces = new Map(s.spaces.map((sp) => [sp.id, sp]))
  const profiles = new Set(s.profiles.map((p) => p.id))
  const first = s.spaces[0]
  for (const sp of s.spaces) if (!profiles.has(sp.profileId)) sp.profileId = s.profiles[0].id
  for (const f of Object.values(s.folders)) {
    if (!spaces.has(f.spaceId)) f.spaceId = first.id
    const seen = new Set([f.id])
    for (let parent = f.parentId; parent; parent = s.folders[parent].parentId) {
      if (seen.has(parent) || s.folders[parent]?.spaceId !== f.spaceId) {
        f.parentId = null
        break
      }
      seen.add(parent)
    }
  }
  for (const t of Object.values(s.tabs)) {
    if (t.windowScope !== null) continue
    if (t.location === 'favorite') {
      t.spaceId = null
      if (!profiles.has(t.profileId)) t.profileId = first.profileId
    } else {
      const assigned = spaces.get(t.spaceId ?? '')
      const space = assigned && assigned.profileId === t.profileId ? assigned : s.spaces.find(sp => sp.profileId === t.profileId) ?? assigned ?? first
      t.spaceId = space.id
      t.profileId = space.profileId
    }
    if (t.folderId && (t.location !== 'pinned' || s.folders[t.folderId]?.spaceId !== t.spaceId)) t.folderId = null
  }
  for (const split of Object.values(s.splits)) {
    const ids = [...new Set(split.tabIds)].filter((id) => typeof id === 'string' && s.tabs[id]?.splitId === split.id)
    const base = s.tabs[ids[0]]
    const peers = ids.filter((id) => s.tabs[id].windowScope === base.windowScope && s.tabs[id].profileId === base.profileId)
    const owner = peers.map(id => s.tabs[id].spaceId).find(Boolean)
    const keep = peers.filter(id => !s.tabs[id].spaceId || s.tabs[id].spaceId === owner)
    if (split.direction !== 'column') split.direction = 'row'
    if (keep.length < 2) delete s.splits[split.id]
    else if (keep.length !== split.tabIds.length || keep.length !== split.sizes.length || split.sizes.some(n => !Number.isFinite(n) || n <= 0)) {
      split.tabIds = keep
      split.sizes = keep.map(() => 1 / keep.length)
    } else {
      const total = split.sizes.reduce((a, b) => a + b, 0)
      if (!Number.isFinite(total)) split.sizes = keep.map(() => 1 / keep.length)
      else if (Math.abs(total - 1) > Number.EPSILON) split.sizes = split.sizes.map(n => n / total)
    }
  }
  for (const t of Object.values(s.tabs)) if (t.splitId && !s.splits[t.splitId]?.tabIds.includes(t.id)) t.splitId = null
  for (const w of [s.lastSession, ...Object.values(s.windows)]) {
    if ('kind' in w && w.kind !== 'main') continue
    if (!spaces.has(w.activeSpaceId ?? '')) setWindowSpace(w, first)
    for (const [key, id] of Object.entries(w.activeTabBySpace)) {
      const t = typeof id === 'string' ? s.tabs[id] : undefined
      if (!spaces.has(key)) delete w.activeTabBySpace[key]
      else if (!t || t.windowScope !== null || t.profileId !== spaces.get(key)?.profileId || (selectionSpaceId(s, t) ?? key) !== key) {
        w.activeTabBySpace[key] = null
        if ('kind' in w && w.activeSpaceId === key) w.focusedTabId = null
      }
    }
    const active = w.activeSpaceId && w.activeTabBySpace[w.activeSpaceId]
    w.mru = regularRecentIds(s.tabs, active ? [active, ...w.mru] : w.mru)
    if ('kind' in w) {
      if (w.focusedTabId && !s.tabs[w.focusedTabId]) w.focusedTabId = w.activeTabBySpace[w.activeSpaceId] ?? null
    }
  }
}

// Recovery points contain removed sidebar items only. Never copy live documents,
// page state or a pinned tab's temporary navigation into recovery storage.
type SavedTab = Pick<Tab, 'id' | 'arcItemId' | 'arcItemAliases' | 'profileId' | 'spaceId' | 'location' | 'folderId' | 'order' | 'url' | 'title' | 'customTitle' | 'customIcon' | 'splitId'>
export interface SidebarPoint {
  id: string
  time: number
  profileId: string
  spaces: Space[]
  folders: AppState['folders'][string][]
  tabs: SavedTab[]
  splits: AppState['splits'][string][]
}

function key(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) && !(value in Object.prototype)
}

function sourceLinks(item: Pick<Tab, 'arcItemId' | 'arcItemAliases'>) {
  return {
    arcItemId: typeof item.arcItemId === 'string' ? item.arcItemId : undefined,
    arcItemAliases: Array.isArray(item.arcItemAliases) ? item.arcItemAliases.filter(id => typeof id === 'string') : undefined
  }
}

export function cleanPoint(p: SidebarPoint): SidebarPoint | undefined {
  if (!p || !key(p.id) || !key(p.profileId) || !Number.isSafeInteger(p.time) || p.time <= 0 || p.time > Date.now() + 60000) return
  const { id, profileId, time } = p
  const spaces: Space[] = []
  const tabs: SavedTab[] = []
  const folders: SidebarPoint['folders'] = []
  const splits: SidebarPoint['splits'] = []
  for (const rows of [p.spaces, p.folders, p.tabs, p.splits]) {
    if (!Array.isArray(rows) || rows.some(row => !key(row?.id)) || new Set(rows.map(row => row.id)).size !== rows.length) return
  }
  for (const sp of p.spaces) {
    if (sp.draft || sp.profileId !== profileId || typeof sp.name !== 'string' || typeof sp.icon !== 'string') return
    const theme = sp.theme
    if (!Array.isArray(theme?.colors) || !theme.colors.length || !theme.colors.every(c => typeof c === 'string') ||
        !['dark', 'light', 'system'].includes(theme.mode) || !Number.isFinite(theme.grain) || !Number.isFinite(theme.intensity)) return
    spaces.push({
      id: sp.id, name: sp.name, profileId, icon: sp.icon, pinnedOpen: sp.pinnedOpen !== false,
      arcSpaceId: typeof sp.arcSpaceId === 'string' ? sp.arcSpaceId : undefined,
      arcSpaceAliases: Array.isArray(sp.arcSpaceAliases) ? sp.arcSpaceAliases.filter(id => typeof id === 'string') : undefined,
      theme: { colors: [...theme.colors], mode: theme.mode, intensity: theme.intensity, grain: theme.grain, arc: theme.arc === 'custom' || theme.arc === 'default' ? theme.arc : undefined }
    })
  }
  for (const f of p.folders) {
    if (!key(f.spaceId) || typeof f.name !== 'string' || !Number.isFinite(f.order)) return
    folders.push({
      id: f.id, name: f.name, spaceId: f.spaceId, parentId: key(f.parentId) ? f.parentId : null, order: f.order, open: f.open !== false,
      customIcon: typeof f.customIcon === 'string' ? f.customIcon : undefined, ...sourceLinks(f),
      importRoot: typeof f.importRoot === 'string' ? f.importRoot : undefined,
      importSource: typeof f.importSource === 'string' ? f.importSource : undefined
    })
  }
  for (const t of p.tabs) {
    if (t.profileId !== profileId || !['pinned', 'favorite', 'today'].includes(t.location) || !Number.isFinite(t.order)) return
    if (t.location !== 'favorite' && !key(t.spaceId)) return
    const url = typeof t.url === 'string' && URL.parse(t.url)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
    tabs.push({
      id: t.id, profileId, ...sourceLinks(t), location: t.location, order: t.order, spaceId: t.location === 'favorite' ? null : t.spaceId,
      folderId: t.location === 'pinned' && key(t.folderId) ? t.folderId : null, url: url.href,
      title: typeof t.title === 'string' ? t.title : '', customTitle: typeof t.customTitle === 'string' ? t.customTitle : null,
      customIcon: typeof t.customIcon === 'string' ? t.customIcon : undefined, splitId: key(t.splitId) ? t.splitId : null
    })
  }
  const byId = new Map(tabs.map(t => [t.id, t]))
  for (const group of p.splits) {
    const ids = group.tabIds
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 4 || new Set(ids).size !== ids.length ||
        !ids.every(id => byId.get(id)?.splitId === group.id) || new Set(ids.map(id => byId.get(id)?.spaceId).filter(Boolean)).size > 1) continue
    if (!Array.isArray(group.sizes) || group.sizes.length !== ids.length || !group.sizes.every(n => Number.isFinite(n) && n > 0)) continue
    splits.push({ id: group.id, tabIds: [...ids], sizes: [...group.sizes], direction: group.direction === 'column' ? 'column' : 'row', title: typeof group.title === 'string' ? group.title : undefined })
  }
  if (spaces.length || folders.length || tabs.length) return { id, profileId, time, spaces, folders, tabs, splits }
}

export function missingSidebar(s: AppState, point: SidebarPoint): SidebarPoint | undefined {
  if (!s.profiles.some(p => p.id === point.profileId)) return
  const spaces = point.spaces.filter(sp => !s.spaces.some(now => now.id === sp.id))
  const eligible = new Set([...s.spaces, ...spaces].filter(sp => !sp.draft && sp.profileId === point.profileId).map(sp => sp.id))
  const folders = point.folders.filter(f => !s.folders[f.id] && eligible.has(f.spaceId))
  const tabs = point.tabs.filter(t => !s.tabs[t.id] && (t.location === 'favorite' || eligible.has(t.spaceId!)))
  const ids = new Set(tabs.map(t => t.id))
  const splits = point.splits.filter(group => !s.splits[group.id] && group.tabIds.every(id => ids.has(id)))
  if (spaces.length || folders.length || tabs.length) return { ...point, spaces, folders, tabs, splits }
}
