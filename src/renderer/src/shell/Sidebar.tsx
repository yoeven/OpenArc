import { onReducedMotionChange, prefersReducedMotion, useReducedMotion } from '../lib/reducedMotion'
import { floatingSidebarWidth, sidebarHidden, sidebarInset } from '@shared/sidebar'
import { revealSidebarRow, useSidebarScroll } from './sidebarScroll'
import { sidebarHandoff, takeSidebarRelease, watchSidebarSwipe } from './sidebarSwipe'
import { springs } from './motion'
import { useSelection, clearSelection, visibleRows } from '../lib/selection'
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, spring } from 'motion/react'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type ClientRect,
  type Collision,
  type CollisionDescriptor,
  type CollisionDetection,
  type DroppableContainer,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type Modifier
} from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { useShallow } from 'zustand/react/shallow'
import { ArrowLeft, ArrowRight, ChevronDown, EyeOff, Info, Pencil, RotateCw, UserRound, X } from 'lucide-react'
import type { ActionPayload } from '@shared/actions'
import type { AppState, Folder, Rect, Space, Tab } from '@shared/types'
import { Favicon } from '../components/Favicon'
import { invoke, on } from '../lib/api'
import { activeSpaceIdOf, activeTabIdOf, focusedTabOf, tabTitle, useActiveSpaceId, useFavorites, useFocusedTab, useHasTodayTabs, useStore, useTodayTabs, useWin, virtualSpace } from '../lib/store'
import { beginDragFreeze, dragFlag, endDragFreeze, sidebarOutline, spaceProgress, switchSpace, useSidebarWidth } from '../lib/layout'
import { BottomBar } from './BottomBar'
import { UpdateNotice } from './UpdateNotice'
import { Favorites } from './Favorites'
import { MiniPlayer, useBackgroundMediaTab } from './MiniPlayer'
import { FolderGlyph, PinnedList, SplitEntry } from './PinnedTree'
import { activateSidebarRow, InlineRename, TabRow, useRenaming, useRowIds } from './TabRow'
import { SpaceIcon } from '../components/SpaceIcon'
import { useDevMode } from './DevToolbar'
import { UrlPill } from './UrlPill'

/** Vertical center of the macOS traffic lights; the toolbar row is centered on it. */
const TOOLBAR_HEIGHT = 46
const SIDEBAR_INSET = 8

const SPACE_TWEEN = { duration: 220, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
const SPACE_RELEASE = (() => {
  // Sample the existing release spring once. CSS interpolates between samples at display refresh rate.
  const curve = spring({ ...springs.space, keyframes: [0, 100] })
  const values: number[] = []
  const frame = 1000 / 60
  for (let i = 0; i < 60; i++) {
    const { value, done } = curve.next(i * frame)
    values.push(value / 100)
    if (done) break
  }
  return { duration: (values.length - 1) * frame, easing: `linear(${values.join(',')})` }
})()
const translateTrack = (percent: number): string => `translate3d(${percent}%, 0, 0)`

export const TodayList = memo(function TodayList({ spaceId, renamingId, clearRenaming }: { spaceId: string; renamingId: string | null; clearRenaming: (id: null) => void }): React.JSX.Element {
  const container = `today:${spaceId}`
  const list = useTodayTabs(spaceId)
  const splits = useStore((s) => s.app?.splits)
  const activeTabId = useStore((s) => activeTabIdOf(s, spaceId))
  const { setNodeRef } = useDroppable({ id: container, data: { kind: 'container', container, spaceId } })

  const seen = new Set<string>()
  const visible = list.filter((t) => {
    if (!t.splitId || !splits?.[t.splitId]) return true
    if (seen.has(t.splitId)) return false
    seen.add(t.splitId)
    return true
  })
  const items = useRowIds(visible)

  return (
    <SortableContext id={container} items={items} strategy={verticalListSortingStrategy}>
      <div ref={setNodeRef} className="min-h-10 pb-[120px]">
        <AnimatePresence initial={false} presenceAffectsLayout={false}>
          {visible.map((t) => {
            const split = t.splitId ? splits?.[t.splitId] : undefined
            if (split) return <SplitEntry key={t.id} split={split} container={container} activeTabId={activeTabId} />
            return <TabRow key={t.id} tab={t} active={t.id === activeTabId} container={container} renaming={renamingId === t.id} clearRenaming={clearRenaming} />
          })}
        </AnimatePresence>
      </div>
    </SortableContext>
  )
})

export function useSpaceRename() {
  const [editingName, setEditingName] = useState(false)
  const header = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = header.current
    const edit = (): void => setEditingName(true)
    el?.addEventListener('rename-space', edit)
    return () => el?.removeEventListener('rename-space', edit)
  }, [])
  return [header, editingName, setEditingName] as const
}

const SpaceHeader = memo(function SpaceHeader({ space }: { space: Space }): React.JSX.Element {
  const [header, editingName, setEditingName] = useSpaceRename()
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(pending.current), [])
  return (
    <div
      ref={header}
      data-space-name={space.id}
      className="group flex h-[39px] items-center gap-[8px] pl-[8px] pr-2.5 pt-[3px]"
      onContextMenu={(e) => {
        e.preventDefault()
        invoke('space.menu', { spaceId: space.id })
      }}
    >
      <button
        className="flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[5px] hover:bg-[var(--oa-hover)]"
        style={{ color: 'var(--oa-text)' }}
        onClick={(e) => invoke('overlay.open', { kind: 'spaceEditor', spaceId: space.id, mode: 'icon', anchor: rectOf(e.currentTarget) })}
        title="Change Space Icon"
      >
        <SpaceIcon icon={space.icon} size={17} />
      </button>
      {editingName ? (
        <InlineRename
          value={space.name}
          onDone={v => {
            setEditingName(false)
            if (v?.trim() && v.trim() !== space.name) invoke('space.update', { spaceId: space.id, name: v.trim() })
          }}
        />
      ) : (
        <button
          className="oa-mid relative top-[0.5px] min-w-0 flex-1 truncate text-left text-[13px] font-semibold"
          onDoubleClick={() => { clearTimeout(pending.current); setEditingName(true) }}
          aria-expanded={space.pinnedOpen !== false}
          onClick={() => {
            clearTimeout(pending.current)
            pending.current = setTimeout(() => invoke('space.togglePinned', { spaceId: space.id }), 220)
          }}
        >
          {space.name}
        </button>
      )}
    </div>
  )
})

export const ClearDivider = memo(function ClearDivider({ spaceId }: { spaceId: string }): React.JSX.Element {
  const hasToday = useHasTodayTabs(spaceId)
  return (
    <div className="group relative mx-[10px] flex h-[17px] items-center">
      <div className="h-px flex-1 origin-top scale-y-50" style={{ background: 'color-mix(in srgb, var(--oa-text-dim) 27%, transparent)' }} />
      {hasToday && (
        <button className="ml-[9px] flex items-center gap-[3.5px] text-[10px] font-bold transition-colors hover:text-[var(--oa-text-dim)] oa-faint" onClick={() => invoke('tab.clearToday', { spaceId })}>
          <svg width="9" height="10" viewBox="0 0 9 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4.5 1v8M1 5.5 4.5 9 8 5.5" />
          </svg>
          Clear
        </button>
      )}
    </div>
  )
})

const SpacePage = memo(function SpacePage({ space, width, isMain, renamingId, clearRenaming }: { space: Space; width: number; isMain: boolean; renamingId: string | null; clearRenaming: (id: null) => void }): React.JSX.Element {
  const activeTabId = useStore((s) => activeTabIdOf(s, space.id))
  const inactive = useStore(s => activeSpaceIdOf(s) !== space.id)
  const newTabActive = useStore((s) => !activeTabId && (!isMain || s.newTabOpen))
  const scrollRef = useSidebarScroll(space.id)
  const [scrolled, setScrolled] = useState(false)
  return (
    <div
      data-space-page={space.id}
      inert={inactive}
      className="flex h-full shrink-0 flex-col"
      style={{ width }}
      onContextMenu={(e) => {
        if (!isMain || e.defaultPrevented) return
        const target = e.target as HTMLElement
        if (target.closest('[data-tab-row], [data-split], [data-folder-row], button, input, a')) return
        e.preventDefault()
        invoke('space.menu', { spaceId: space.id, anchor: { x: e.clientX, y: e.clientY, width: 1, height: 1 } })
      }}
    >
      {/* The Space title stays put and the tabs scroll under it, with a hairline once they do, as in Arc. */}
      {isMain && (
        <div className="shrink-0" style={{ paddingLeft: SIDEBAR_INSET, paddingRight: SIDEBAR_INSET, boxShadow: scrolled ? '0 1px 0 var(--oa-divider)' : undefined }}>
          <SpaceHeader space={space} />
        </div>
      )}
      <div ref={scrollRef} className={`oa-scroll min-h-0 flex-1 ${isMain ? 'pt-[3.5px]' : ''}`} style={{ paddingLeft: SIDEBAR_INSET, paddingRight: SIDEBAR_INSET }} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}>
        {isMain && <PinnedList spaceId={space.id} parentId={null} depth={0} activeTabId={activeTabId} renamingId={renamingId} clearRenaming={clearRenaming} />}
        {isMain && <ClearDivider spaceId={space.id} />}
        <div className={isMain ? 'flex h-[41px] items-center' : 'flex h-[36px] items-center mb-[2.5px]'}>
          <div data-new-tab data-active={newTabActive} role="button" tabIndex={0} onKeyDown={e => activateSidebarRow(e)} style={newTabActive && !isMain ? { color: '#e1e2ff' } : undefined} className="oa-row group flex h-[36px] w-full items-center gap-[8px] pl-[8px] pr-2.5" onClick={() => invoke('overlay.open', { kind: 'commandBar', mode: 'new' })}>
            <span className="flex h-[20px] w-[20px] shrink-0 items-center justify-center">
              <svg className={newTabActive ? '' : 'oa-mid'} width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M10 5v10M5 10h10" />
              </svg>
            </span>
            <span className={`oa-tab-label text-[14px] ${newTabActive ? '' : 'oa-mid'}`}>New Tab</span>
          </div>
        </div>
        <TodayList spaceId={space.id} renamingId={renamingId} clearRenaming={clearRenaming} />
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------------
// Drag and drop
// ---------------------------------------------------------------------------

type DropData = { kind: string; container: string; folderId?: string | null; spaceId?: string; splitId?: string; sortable?: { containerId: string } }
type DropRow = { id: DroppableContainer['id']; data: DropData; r: ClientRect }
type Box = { x: number; y: number; w: number; h: number }

/** What dropping at the current pointer position would do. */
type Intent =
  | { type: 'insert'; container: string; anchorId: string; after: boolean; line: Box; vertical?: boolean }
  | { type: 'append'; container: string }
  | { type: 'split'; targetId: string; side: 'start' | 'end'; box: Box }
  | { type: 'folder'; folderId: string; box: Box }
  | { type: 'pane'; zone: string }

/** Gap between the pointer tip and the top of the drag ghost. */
const GHOST_GAP = 4
/** Middle share of a row that splits (tabs) or drops inside (folders) instead of inserting. */
const ROW_CENTER_BAND = 0.5
/** Each 36 pt row is centered in a 41 pt slot. */
const ROW_GUTTER = 2.5

const dataOf = (d: DroppableContainer): DropData | undefined => d.data.current as DropData | undefined
const liveTarget = (d: DroppableContainer): boolean => !!d.node.current && !d.node.current.closest('[inert]')

const boxOf = (r: { left: number; top: number; width: number; height: number }): Box => ({ x: r.left, y: r.top, w: r.width, h: r.height })

function includesFolder(app: AppState | null, ids: ReadonlySet<string>): boolean {
  if (!app) return false
  for (const id of ids) if (app.folders[id]) return true
  return false
}

const dragMembers = (app: AppState, rows: string[]): string[] => [...new Set(rows.flatMap(id => {
  const split = app.tabs[id]?.splitId
  return split ? app.splits[split]?.tabIds ?? [id] : [id]
}))]

function canJoinSplit(app: AppState, base: Tab | null, members: string[], allowProfileMove = false): base is Tab {
  if (!base || !members.length || members.length + (base.splitId ? app.splits[base.splitId]?.tabIds.length ?? 1 : 1) > 4) return false
  return members.every(id => {
    const tab = app.tabs[id]
    return tab && id !== base.id && (!base.splitId || tab.splitId !== base.splitId) && tab.windowScope === base.windowScope && (tab.profileId === base.profileId || (allowProfileMove && base.windowScope === null))
  })
}

/**
 * Arc-style targeting: rows never move. The pointer's position over a row decides between inserting
 * above/below it (outer bands), or splitting with / dropping into it (middle band).
 */
const collision: CollisionDetection = (args) => {
  const p = args.pointerCoordinates
  if (!p) return []
  const within = (pointerWithin(args) as CollisionDescriptor[]).map(c => c.data.droppableContainer).filter(liveTarget)
  const { ids } = useSelection.getState()
  const s = useStore.getState()
  const { app } = s
  const dragId = String(args.active.id)
  const moving = ids.has(dragId) ? ids : new Set([dragId])
  const hasFolder = includesFolder(app, moving)
  const blocked = (id: string, container: string): boolean => {
    if (moving.has(id)) return true
    if (!hasFolder) return false
    if (!container.startsWith('pinned:')) return true
    for (let parent = container.slice(7); parent; parent = app?.folders[parent]?.parentId ?? '') {
      if (moving.has(parent)) return true
    }
    return false
  }
  const zone = within.find((c) => String(c.id).startsWith('split:'))
  if (zone) {
    const win = app?.windows[s.windowId]
    if (!app || !win || hasFolder || !canJoinSplit(app, focusedTabOf(app, win, activeSpaceIdOf(s)), dragMembers(app, [...moving]))) return []
    return [{ id: zone.id, data: { intent: { type: 'pane', zone: String(zone.id) } satisfies Intent } }]
  }

  const active = args.active
  const activeData = active.data.current as DropData | undefined
  const result = (id: unknown, intent: Intent | null): Collision[] => (intent ? [{ id: id as string, data: { intent } }] : [])

  const containers = within
    .filter((c) => dataOf(c)?.kind === 'container')
    .map((c) => ({ c, rect: args.droppableRects.get(c.id) }))
    .sort((a, b) => (a.rect ? a.rect.width * a.rect.height : Infinity) - (b.rect ? b.rect.width * b.rect.height : Infinity))

  if (containers.some(({ c }) => c.id === 'favorites')) {
    if (hasFolder) return []
    const tiles = args.droppableContainers
      .filter((d) => dataOf(d)?.container === 'favorites' && dataOf(d)?.kind !== 'container' && liveTarget(d))
      .map((d) => ({ id: d.id, r: args.droppableRects.get(d.id) }))
      .filter((t): t is { id: typeof t.id; r: NonNullable<typeof t.r> } => !!t.r)
    if (!tiles.length) return result('favorites', { type: 'append', container: 'favorites' })
    const near = tiles.reduce((a, b) => (Math.hypot(b.r.left + b.r.width / 2 - p.x, b.r.top + b.r.height / 2 - p.y) < Math.hypot(a.r.left + a.r.width / 2 - p.x, a.r.top + a.r.height / 2 - p.y) ? b : a))
    if (near.id === active.id) return []
    const after = p.x > near.r.left + near.r.width / 2
    const x = after ? near.r.right + 2 : near.r.left - 3
    return result(near.id, { type: 'insert', container: 'favorites', anchorId: String(near.id), after, line: { x, y: near.r.top + 4, w: 2, h: near.r.height - 8 }, vertical: true })
  }

  // DnD retains rects for rows clipped behind the fixed Space header and bottom bar.
  if (!document.elementFromPoint(p.x, p.y)?.closest('.oa-scroll')?.closest('[data-space-page]')) return []

  const insert = (row: DropRow, after: boolean): Intent | null =>
    blocked(String(row.id), row.data.container) ? null : { type: 'insert', container: row.data.container, anchorId: String(row.id), after, line: { x: row.r.left, y: after ? row.r.bottom : row.r.top, w: row.r.width, h: 0 } }

  for (const d of within) {
    const data = dataOf(d)
    if (!data || (data.kind !== 'tab' && data.kind !== 'folder') || data.container === 'favorites') continue
    const r = args.droppableRects.get(d.id)
    if (!r || p.y >= r.bottom) continue
    const hit = { id: d.id, data, r }
    if (blocked(String(hit.id), hit.data.container)) return []
    const rel = (p.y - hit.r.top) / hit.r.height
    const centered = Math.abs(rel - 0.5) < ROW_CENTER_BAND / 2
    if (centered && hit.data.kind === 'folder' && activeData) {
      return result(hit.id, { type: 'folder', folderId: String(hit.id), box: boxOf(hit.r) })
    }
    const targetSplit = hit.data.splitId ? app?.splits[hit.data.splitId] : undefined
    const canSplit = !hasFolder && activeData?.kind === 'tab' && !activeData.splitId && activeData.container !== 'favorites' && hit.data.kind === 'tab' && (targetSplit?.tabIds.length ?? 1) < 4
    if (centered && canSplit) {
      if (app && moving.size > 1 && !canJoinSplit(app, app.tabs[String(hit.id)], dragMembers(app, [...moving]), app.windows[s.windowId]?.kind === 'main')) return []
      const side = p.x < hit.r.left + hit.r.width / 2 ? 'start' : 'end'
      const half = hit.r.width / 2
      return result(hit.id, { type: 'split', targetId: String(hit.id), side, box: { x: side === 'start' ? hit.r.left : hit.r.left + half, y: hit.r.top, w: half, h: hit.r.height } })
    }
    return result(hit.id, insert(hit, rel >= 0.5))
  }

  const inner = containers[0]?.c
  if (!inner) return []
  const name = dataOf(inner)?.container
  if (!name || blocked(String(inner.id), name)) return []
  let near: DropRow | undefined
  let distance = Infinity
  for (const d of args.droppableContainers) {
    const data = dataOf(d)
    if (!data || (data.kind !== 'tab' && data.kind !== 'folder')) continue
    const projected = data.container !== name
    if (projected && (data.kind !== 'tab' || data.sortable?.containerId !== name || !data.container.startsWith('pinned:'))) continue
    const r = args.droppableRects.get(d.id)
    if (!r || p.x < r.left || p.x > r.right) continue
    const delta = Math.abs(p.y - (r.top + r.height / 2))
    // A folded ancestor owns the visible list, but the projected pin's edges belong to its real folder.
    if (projected && delta > r.height / 2 + ROW_GUTTER) continue
    if (delta >= distance || !liveTarget(d)) continue
    near = { id: d.id, data, r }
    distance = delta
  }
  if (!near) return result(inner.id, { type: 'append', container: name })
  return result(near.id, insert(near, p.y > near.r.top + near.r.height / 2))
}

// Inline options would give every row a new drag context on each tab switch.
const POINTER = { activationConstraint: { distance: 5 } }

const DraggingContext = createContext<Tab | null>(null)
const useDragging = (): Tab | null => useContext(DraggingContext)

const intentKey = (i: Intent | null): string => (i ? JSON.stringify(i) : '')
const intentOf = (e: { collisions: Collision[] | null }): Intent | null => (e.collisions?.[0]?.data?.intent as Intent | undefined) ?? null

function DropIndicator({ intent }: { intent: Intent | null }): React.JSX.Element | null {
  if (!intent) return null
  if (intent.type === 'insert') {
    const { line, vertical } = intent
    if (vertical) return <div className="pointer-events-none fixed z-[999] rounded-full" style={{ left: line.x, top: line.y, width: 2, height: line.h, background: 'var(--oa-text)' }} />
    return (
      <div className="pointer-events-none fixed z-[999] flex items-center" style={{ left: line.x + 2, top: line.y - 4, width: line.w - 4, height: 8 }}>
        <div className="h-2 w-2 shrink-0 rounded-full" style={{ border: '1.5px solid var(--oa-text)' }} />
        <div className="h-[2px] flex-1 rounded-full" style={{ background: 'var(--oa-text)' }} />
      </div>
    )
  }
  if (intent.type === 'split' || intent.type === 'folder') {
    const { box } = intent
    return <div className="pointer-events-none fixed z-[999] rounded-[10px]" style={{ left: box.x, top: box.y, width: box.w, height: box.h, background: 'var(--oa-hover)' }} />
  }
  return null
}

export function SidebarDnd({ children, floating = false }: { children: React.ReactNode; floating?: boolean }): React.JSX.Element {
  const width = useSidebarWidth()
  const [dragging, setDragging] = useState<Tab | Folder | null>(null)
  const [movingFolders, setMovingFolders] = useState(false)
  const [intent, setIntent] = useState<Intent | null>(null)
  const [ghostWidth, setGhostWidth] = useState<number | null>(null)
  const lastIntent = useRef('')
  const gesture = useRef<{ event: Event; cancel: () => void; dispose: () => void } | null>(null)
  const sensors = useSensors(useSensor(PointerSensor, POINTER))

  // The ghost hangs just below the pointer tip, keeping the horizontal grab position.
  const ghostOffset = useMemo<Modifier>(
    () =>
      ({ transform, activatorEvent, activeNodeRect }) => {
        const start = activatorEvent as PointerEvent | null
        if (!start || !activeNodeRect || typeof start.clientY !== 'number') return transform
        return { ...transform, y: transform.y + start.clientY - activeNodeRect.top + GHOST_GAP }
      },
    []
  )

  const finish = (): void => {
    if (!gesture.current) return
    gesture.current.dispose()
    gesture.current = null
    setTimeout(() => {
      if (!gesture.current) dragFlag.active = false
    }, 0)
    setDragging(null)
    setIntent(null)
    lastIntent.current = ''
    if (!floating) void endDragFreeze()
  }

  useLayoutEffect(() => () => gesture.current?.cancel(), [])

  const onDragStart = (e: DragStartEvent): void => {
    const state = useStore.getState()
    const space = activeSpaceIdOf(state)
    const profile = state.app?.windows[state.windowId]?.profileId
    const controller = new AbortController()
    const { signal } = controller
    const cancel = (): void => {
      // Release the document sensor too, so a later mouseup cannot apply the old drop.
      document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: (e.activatorEvent as PointerEvent).pointerId }))
      finish()
    }
    const unsubscribe = useStore.subscribe((next, prev) => {
      const hidden = floating && next.overlay?.kind !== 'sidebar' && !next.overlay?.withSidebar
      if (hidden || (prev.focused && !next.focused) || activeSpaceIdOf(next) !== space || next.app?.windows[next.windowId]?.profileId !== profile) cancel()
    })
    const dispose = (): void => {
      controller.abort()
      unsubscribe()
    }
    gesture.current = { event: e.activatorEvent, cancel, dispose }
    // dnd-kit skips both end callbacks if the sensor ends before its first React commit.
    // These listeners run after the sensor and are removed by a normal end or cancel.
    document.addEventListener('pointerup', finish, { signal })
    document.addEventListener('pointercancel', finish, { signal })
    document.addEventListener('keydown', event => {
      if (event.code === 'Escape') finish()
    }, { signal })
    // The drag owns this Escape. The Library and the hover sidebar close on one nobody claimed.
    window.addEventListener('keydown', event => {
      if (event.code === 'Escape') event.preventDefault()
    }, { signal, capture: true })
    window.addEventListener('blur', cancel, { signal })
    window.addEventListener('resize', finish, { signal })
    window.addEventListener('visibilitychange', finish, { signal })
    dragFlag.active = true
    const { app } = state
    const id = String(e.active.id)
    if (!useSelection.getState().ids.has(id)) clearSelection()
    setMovingFolders(!!app?.folders[id] || includesFolder(app, useSelection.getState().ids))
    setDragging(app?.tabs[id] ?? app?.folders[id] ?? null)
    setGhostWidth(e.active.rect.current.initial?.width ?? null)
    // The drag image floats over the page (as in Arc), so pages swap to snapshots right away.
    if (!floating) void beginDragFreeze()
  }

  const onDragMove = (e: DragMoveEvent): void => {
    if (gesture.current?.event !== e.activatorEvent) return
    const next = intentOf(e)
    const key = intentKey(next)
    if (key === lastIntent.current) return
    lastIntent.current = key
    setIntent(next)
  }

  const onDragEnd = async (e: DragEndEvent): Promise<void> => {
    if (gesture.current?.event !== e.activatorEvent) return
    const drop = intentOf(e)
    finish()
    const s = useStore.getState()
    const app = s.app
    const win = app?.windows[s.windowId]
    if (!app || !win || !drop) return
    const dragId = String(e.active.id)
    const data = e.active.data.current as DropData | undefined
    if (!data) return
    const spaceId = activeSpaceIdOf(s) ?? win.activeSpaceId

    const parse = (c: string): { location: Tab['location']; folderId: string | null; spaceId?: string } => {
      if (c === 'favorites') return { location: 'favorite', folderId: null }
      if (c.startsWith('today:')) return { location: 'today', folderId: null, spaceId: c.slice(6) }
      const rest = c.slice(7)
      if (rest.startsWith('root:')) return { location: 'pinned', folderId: null, spaceId: rest.slice(5) }
      return { location: 'pinned', folderId: rest, spaceId: app.folders[rest]?.spaceId }
    }
    const tab = app.tabs[dragId]
    const { ids } = useSelection.getState()
    const selected = ids.size > 1 && ids.has(dragId)
    const rows = selected ? visibleRows(document).filter(id => ids.has(id)) : [dragId]
    const members = dragMembers(app, rows)
    const lastOfSplit = (id: string): string => {
      const t = app.tabs[id]
      if (!t?.splitId) return id
      let last = t
      for (const key of app.splits[t.splitId]?.tabIds ?? []) {
        const item = app.tabs[key]
        if (item && item.location === t.location && item.spaceId === t.spaceId && item.folderId === t.folderId && item.order > last.order) last = item
      }
      return last.id
    }
    if (members.some(id => app.folders[id])) {
      if (drop.type === 'pane' || drop.type === 'split') return
      const target = drop.type === 'folder' ? { location: 'pinned', spaceId: app.folders[drop.folderId]?.spaceId, folderId: drop.folderId } : parse(drop.container)
      if (target.location !== 'pinned' || !target.spaceId) return
      const anchor = drop.type === 'insert' ? { anchorId: drop.after ? lastOfSplit(drop.anchorId) : drop.anchorId, after: drop.after } : {}
      if (await invoke('sidebar.move', { ids: members, spaceId: target.spaceId, parentId: target.folderId, ...anchor })) clearSelection()
      return
    }
    const place = async (target: ActionPayload<'tabs.move'>, splitWith?: string): Promise<boolean> => {
      if (win.kind === 'main' && target.location !== 'favorite') {
        const space = app.spaces.find(sp => sp.id === target.spaceId)
        if (!space) return false
        return invoke('tabs.drop', { ...target, spaceId: space.id, profileId: space.profileId, splitWith })
      }
      await invoke('tabs.move', target)
      if (splitWith) await invoke('split.add', { tabId: splitWith, withTabId: dragId, position: target.after ? 'end' : 'start' })
      return true
    }

    if (drop.type === 'pane' || (drop.type === 'split' && selected && win.kind !== 'main')) {
      const base = drop.type === 'pane' ? focusedTabOf(app, win, spaceId) : app.tabs[drop.targetId]
      if (!canJoinSplit(app, base, members)) return
      const position = drop.type === 'split' ? drop.side : drop.zone === 'split:top' || drop.zone === 'split:left' ? 'start' : 'end'
      const direction = drop.type === 'pane' && (drop.zone === 'split:top' || drop.zone === 'split:bottom') ? 'column' : 'row'
      // Favorite tiles stay in the grid. All other rows move together with the split in one undo step.
      if (data.container === 'favorites') await invoke('split.add', { tabId: base.id, withTabId: dragId, position, direction })
      else await invoke('split.addMany', { tabId: base.id, tabIds: members, position, direction })
      clearSelection()
      return
    }

    if (drop.type === 'split') {
      const target = app.tabs[drop.targetId]
      if (!target || !tab) return
      if (target.location === 'favorite') await invoke('split.add', { tabId: target.id, withTabId: dragId, position: drop.side })
      else {
        const anchorId = drop.side === 'end' ? lastOfSplit(target.id) : target.id
        if (await place({ tabIds: members, location: target.location, spaceId: target.spaceId, folderId: target.folderId, index: 0, anchorId, after: drop.side === 'end' }, target.id)) clearSelection()
      }
      return
    }

    if (drop.type === 'folder') {
      const folder = app.folders[drop.folderId]
      if (folder && await place({ tabIds: members, location: 'pinned', spaceId: folder.spaceId, folderId: folder.id, index: Number.MAX_SAFE_INTEGER })) clearSelection()
      return
    }

    const target = parse(drop.container)
    if (target.location !== 'today' && win.kind !== 'main') return
    const anchor = drop.type === 'insert' ? { anchorId: drop.after ? lastOfSplit(drop.anchorId) : drop.anchorId, after: drop.after } : {}
    if (drop.type === 'insert' && members.includes(drop.anchorId)) return
    if (await place({ tabIds: members, location: target.location, spaceId: target.spaceId ?? null, folderId: target.folderId, index: Number.MAX_SAFE_INTEGER, ...anchor })) clearSelection()
  }

  return (
    <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragMove={onDragMove} onDragEnd={onDragEnd} onDragCancel={finish}>
      <DraggingContext.Provider value={!movingFolders && dragging && 'url' in dragging ? dragging : null}>{children}</DraggingContext.Provider>
      {createPortal(
        <>
          <DropIndicator intent={dragging ? intent : null} />
          <DragOverlay dropAnimation={null} zIndex={1000} modifiers={[ghostOffset]} style={{ pointerEvents: 'none' }}>
            {dragging && (
              <div
                className="oa-sidebar-tile oa-tab-label flex h-[36px] items-center gap-[8px] pl-[8px] pr-2.5"
                style={{ width: ghostWidth ?? width - SIDEBAR_INSET * 2, background: 'var(--oa-active)', opacity: 0.8, cursor: 'grabbing' }}
              >
                <span className="flex h-[20px] w-[20px] shrink-0 items-center justify-center">
                  {'url' in dragging ? <Favicon src={dragging.favicon} url={dragging.url} size={16} /> : <FolderGlyph folder={dragging} />}
                </span>
                <span className="min-w-0 flex-1 truncate text-[14px]" style={{ color: 'var(--oa-text)' }}>
                  {'url' in dragging ? tabTitle(dragging) : dragging.name}
                </span>
                {'url' in dragging && <X size={14} className="shrink-0 oa-dim" />}
              </div>
            )}
          </DragOverlay>
        </>,
        document.body
      )}
    </DndContext>
  )
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

/** Arc's sidebar button: a window outline with three lines in its sidebar pane. */
function SidebarGlyph({ right }: { right: boolean }): React.JSX.Element {
  return (
    <svg width="18" height="14" viewBox="0 0 18 14" fill="none" stroke="currentColor" strokeLinecap="round" style={{ transform: right ? 'scaleX(-1)' : undefined }}>
      <rect x="0.75" y="0.75" width="16.5" height="12.5" rx="3" strokeWidth="1.5" />
      <path d="M6.6 1v12" strokeWidth="1.4" />
      <path d="M2.9 4h1.4M2.9 6h1.4M2.9 8h1.4" strokeWidth="1" />
    </svg>
  )
}

function Toolbar({ floating }: { floating: boolean }): React.JSX.Element {
  const focused = useFocusedTab()
  const dev = useDevMode(focused)
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  return (
    <div className={`${floating ? '' : 'drag '}flex shrink-0 items-center`} style={{ height: TOOLBAR_HEIGHT, paddingLeft: 80, paddingRight: SIDEBAR_INSET - 2 }}>
      <button className="oa-icon-btn no-drag" title="Toggle Sidebar (⌘S)" onClick={() => invoke('command.run', { id: 'sidebar.toggle' })}>
        <SidebarGlyph right={right} />
      </button>
      <div className="flex-1" />
      <button className="oa-icon-btn no-drag" aria-label="Back" disabled={!focused?.canGoBack} onClick={() => invoke('tab.back', {})}>
        <ArrowLeft size={23} strokeWidth={1.7} />
      </button>
      <button className="oa-icon-btn no-drag ml-[6px]" aria-label="Forward" disabled={!focused?.canGoForward} onClick={() => invoke('tab.forward', {})}>
        <ArrowRight size={23} strokeWidth={1.7} />
      </button>
      <button className="oa-icon-btn no-drag ml-[6px]" aria-label={focused?.loading ? 'Stop loading' : 'Reload'} disabled={!focused} onClick={() => invoke(focused?.loading ? 'tab.stop' : 'tab.reload', {})}>
        {focused?.loading ? <X size={23} strokeWidth={1.7} /> : <RotateCw size={17} strokeWidth={1.9} />}
      </button>
      {dev && focused && (
        <button className="oa-icon-btn no-drag -ml-1 w-4" title="Reload Options" onClick={(e) => invoke('site.reloadMenu', { tabId: focused.id, anchor: rectOf(e.currentTarget) })}>
          <ChevronDown size={12} strokeWidth={2} />
        </button>
      )}
    </div>
  )
}

function SidebarFavorites(): React.JSX.Element | null {
  const favorites = useFavorites()
  const dragging = useDragging()
  const activeTabId = useStore((s) => activeTabIdOf(s))
  if (!favorites.length && !dragging) return null
  return (
    <div className="shrink-0 pb-[4px]" style={{ paddingLeft: SIDEBAR_INSET, paddingRight: SIDEBAR_INSET }}>
      <Favorites tabs={favorites} activeTabId={activeTabId} placeholder={!favorites.length && !!dragging} />
    </div>
  )
}

function SpaceTrack({ width, ownsList }: { width: number; ownsList: boolean }): React.JSX.Element | null {
  const kind = useWin((w) => w.kind)
  const winId = useWin((w) => w.id)
  const spaces = useStore(
    useShallow((s) => {
      const w = s.app?.windows[s.windowId]
      if (!s.app || !w) return [] as Space[]
      return w.kind === 'main' ? s.app.spaces : []
    })
  )
  const virtual = useWin((w) => (w.kind === 'main' ? null : w.activeSpaceId))
  const profileId = useWin((w) => w.profileId)
  const activeSpaceId = useActiveSpaceId()
  const [renamingId, setRenamingId] = useRenaming()
  const trackRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const stopSlide = useRef<(() => void) | null>(null)
  const swipedTo = useRef<string | null>(null)
  // Keep the spring and gesture in sync across a width change.
  const widthRef = useRef(width)
  widthRef.current = width
  const offset = useRef(0)
  const reduced = useReducedMotion()

  const list: Space[] =
    kind === 'main' ? spaces : virtual && kind ? [virtualSpace({ id: winId!, kind, activeSpaceId: virtual, profileId: profileId!, activeTabBySpace: {}, focusedTabId: null, sidebarCollapsed: false, peekTabId: null, mru: [] })] : []
  const index = Math.max(0, list.findIndex((s) => s.id === activeSpaceId))
  const listRef = useRef(list)
  listRef.current = list

  const position = useCallback((value: number, hitOffset = value) => {
    offset.current = value
    if (stripRef.current) stripRef.current.style.transform = translateTrack(hitOffset)
    spaceProgress.set(-value / 100)
  }, [])
  const slideTo = useCallback((index: number, gesture = false) => {
    stopSlide.current?.()
    const strip = stripRef.current
    const start = offset.current
    const target = -index * 100
    if (!strip || reduced || start === target) return position(target)
    const timing = { ...(gesture ? SPACE_RELEASE : SPACE_TWEEN), fill: 'backwards' } as const
    const end = translateTrack(target)
    strip.style.transform = end
    const animation = strip.animate({ transform: [translateTrack(start), end] }, timing)
    const current = (): number => start + (target - start) * (animation.effect?.getComputedTiming().progress ?? (animation.playState === 'finished' ? 1 : 0))
    const from = Math.min(spaces.length - 1, Math.max(0, -start / 100))
    spaceProgress.set(from === index ? index : { from, to: index, timing, slide: animation, offsetPercent: current })
    const finish = (value: number): void => {
      animation.onfinish = null
      animation.cancel()
      position(value)
      stopSlide.current = null
    }
    // A cold profile can delay the first compositor frame past the entire duration.
    // Only the animation timeline knows when the strip actually landed.
    animation.onfinish = () => finish(target)
    stopSlide.current = () => finish(current())
  }, [position, reduced, spaces.length])
  useLayoutEffect(() => () => stopSlide.current?.(), [])

  const previous = useRef<{ spaceId?: string; index: number; ownsList: boolean } | null>(null)
  useLayoutEffect(() => {
    const last = previous.current
    previous.current = { spaceId: activeSpaceId, index, ownsList }
    const release = takeSidebarRelease(activeSpaceId)
    const remaining = release?.remaining
    const receiving = ownsList && !last?.ownsList
    const swiped = swipedTo.current === activeSpaceId
    swipedTo.current = null
    // A Library edit moves keyed pages in every window. The old slot may now
    // belong to another profile, or be past the end of the strip.
    const origin = !last ? -1 : listRef.current[last.index]?.id === last.spaceId ? last.index : listRef.current.findIndex(space => space.id === last.spaceId)
    if (last && origin !== last.index) {
      stopSlide.current?.()
      position(-100 * (origin < 0 ? index : origin))
      if (remaining === undefined && (origin < 0 || origin === index)) return
    } else if (swiped && !receiving && !reduced) return
    if (receiving && last && !reduced && (remaining !== undefined || (origin >= 0 && origin !== index))) {
      stopSlide.current?.()
      const target = -index * 100
      const state = useStore.getState()
      const revision = state.app?.windows[state.windowId]?.spaceRevision
      const handoff = remaining === undefined ? sidebarHandoff(revision) : undefined
      const start = remaining !== undefined ? target + remaining : -100 * (handoff?.fallback ?? origin)
      const originOffset = (): number => handoff?.position !== undefined ? -100 * handoff.position : start
      const resume = (): void => {
        position(originOffset())
        slideTo(index, release?.source === 'swipe')
      }
      const floating = document.documentElement.dataset.view === 'overlay'
      if (!floating && (!handoff || handoff.position !== undefined)) return resume()
      const track = trackRef.current
      let frame = 0
      let timeout: ReturnType<typeof setTimeout> | undefined
      const pendingPaint = (offset: number | null): void => {
        if (floating && revision !== undefined) void invoke('sidebar.pendingPaint', { revision, position: offset === null ? null : -offset / 100 })
      }
      const cancel = (press?: PointerEvent): void => {
        pendingPaint(null)
        cancelAnimationFrame(frame)
        clearTimeout(timeout)
        if (handoff) handoff.resume = undefined
        track?.removeEventListener('pointerdown', cancel, true)
        stopSlide.current = null
        if (press) position(target)
      }
      const run = (): void => {
        cancel()
        resume()
      }
      const ready = (): void => {
        // Hold the origin during a delayed reply. Painting the destination
        // first would flash the entire strip backwards on timeout.
        if (!handoff || handoff.position !== undefined) return run()
        position(start)
        handoff.resume = run
        timeout = setTimeout(run, 32)
      }
      track?.addEventListener('pointerdown', cancel, true)
      stopSlide.current = cancel
      if (floating) {
        // Before the first frame, clicks already belong to the destination.
        // Keep the last visible offset for a second shortcut or swipe until
        // the first paint or a press commits the row under the pointer.
        const stage = (): void => {
          const offset = originOffset()
          position(offset, target)
          pendingPaint(offset)
        }
        stage()
        if (handoff && handoff.position === undefined) handoff.resume = stage
        frame = requestAnimationFrame(ready)
      } else ready()
      return
    }
    if (origin === index && !reduced && stopSlide.current) return
    if (origin < 0 || origin === index || reduced) {
      stopSlide.current?.()
      position(-index * 100)
      return
    }
    slideTo(index)
  }, [activeSpaceId, index, ownsList, position, reduced, slideTo])

  useEffect(() => {
    const el = trackRef.current?.closest<HTMLElement>('[data-sidebar]')
    if (!el || kind !== 'main') return
    const current = (): number => Math.max(0, listRef.current.findIndex(space => space.id === activeSpaceIdOf(useStore.getState())))
    let pullStart: number | undefined
    const snap = (index: number): void => {
      pullStart = undefined
      slideTo(index, true)
    }
    return watchSidebarSwipe(el, dx => {
      if (prefersReducedMotion()) return
      const index = current()
      const edge = index === 0 && dx < 0 || index === listRef.current.length - 1 && dx > 0
      const limit = edge ? 8 : 18
      const pull = dx * (edge ? 20 : 55) / widthRef.current
      // A second gesture can reverse the spring before the first one settles.
      if (pullStart === undefined || stopSlide.current) {
        stopSlide.current?.()
        pullStart = offset.current
      }
      const proposed = pullStart - Math.max(-limit, Math.min(limit, pull))
      const next = -100 * (index + Math.sign(dx))
      // During a long jump the selected Space can be several pages ahead of the
      // strip. A reverse pull must not jump to an adjacent page it hasn't reached.
      const ahead = (pullStart - next) * dx < 0
      const bound = ahead ? (dx > 0 ? -100 * (listRef.current.length - 1) : 0) : next
      position(edge || !dx ? proposed : dx > 0 ? Math.max(proposed, bound) : Math.min(proposed, bound))
    }, () => snap(current()), direction => {
      const index = current()
      const target = index + direction
      const space = listRef.current[target]
      if (!space) {
        snap(index)
        if (target < 0) void invoke('command.run', { id: 'library.downloads' })
        return
      }
      swipedTo.current = space.id
      const remaining = offset.current + target * 100
      snap(target)
      switchSpace(space.id, remaining)
    })
  }, [kind, position, slideTo])

  const revealFrame = useRef(0)
  const revealRow = useCallback((folder: string | null, nearest: boolean) => {
    cancelAnimationFrame(revealFrame.current)
    const state = useStore.getState()
    const space = activeSpaceIdOf(state)
    const active = activeTabIdOf(state)
    const tab = active && state.app?.tabs[active]
    if (!folder && (!tab || (tab.location === 'favorite' && !tab.splitId))) return
    const selector = folder ? `[data-folder-row="${CSS.escape(folder)}"]` : tab && tab.splitId ? `[data-split="${CSS.escape(tab.splitId)}"]` : `[data-tab-row="${CSS.escape(active!)}"]`
    const deadline = performance.now() + 1000
    const reveal = (): void => {
      const current = useStore.getState()
      if (activeSpaceIdOf(current) !== space || (!folder && activeTabIdOf(current) !== active)) return
      if (nearest && sidebarHidden(current.app?.windows[current.windowId]) !== (document.documentElement.dataset.view === 'overlay')) return
      // A row can briefly exist twice while its former folder is animating out.
      const rows = trackRef.current?.querySelectorAll<HTMLElement>(`[data-space-page]:not([inert]) ${selector}`)
      const row = rows && [...rows].find(el => !el.closest('[inert]'))
      const list = row?.closest<HTMLElement>('.oa-scroll')
      let ready = !!row && !!list?.clientHeight
      for (let parent = row?.parentElement; ready && parent && parent !== list; parent = parent.parentElement) {
        if (parent.scrollHeight > parent.clientHeight + 1 || parent.clientHeight < row!.offsetHeight) ready = false
      }
      if (!ready || !row || !list) {
        if (performance.now() < deadline) revealFrame.current = requestAnimationFrame(reveal)
        return
      }
      // scrollIntoView would also move the horizontal Space track.
      const r = row.getBoundingClientRect()
      const port = list.getBoundingClientRect()
      if (nearest) {
        if (r.top >= port.top && r.bottom <= port.bottom) return
        // Keep as much of the selected pin's path as fits when scrolling back up.
        let top = r.top
        if (top < port.top) {
          for (let group = row.closest('[data-folder-group]'); group; group = group.parentElement?.closest('[data-folder-group]') ?? null) {
            const label = group.querySelector('[data-folder-row]')?.getBoundingClientRect()
            if (!label || r.bottom - label.top > port.height) break
            top = label.top
          }
        }
        list.scrollTop += r.top < port.top ? Math.floor(top - port.top) : Math.ceil(r.bottom - port.bottom)
      } else {
        const top = list.scrollTop + r.top - port.top - (list.clientHeight - row.offsetHeight) / 2
        revealSidebarRow(list, top, reduced)
      }
    }
    revealFrame.current = requestAnimationFrame(reveal)
  }, [reduced])

  const revision = useWin(w => w.sidebarReveal)
  const previousReveal = useRef(revision)
  useLayoutEffect(() => {
    if (revision === previousReveal.current) return
    previousReveal.current = revision
    if (ownsList && revision) revealRow(null, true)
  }, [revision, ownsList, revealRow])

  useEffect(() => {
    const off = on('command', ({ id }) => {
      const folder = id.startsWith('folder.reveal:') ? id.slice(14) : null
      if (folder || id === 'tab.reveal') revealRow(folder, false)
    })
    const track = trackRef.current
    const cancel = (): void => cancelAnimationFrame(revealFrame.current)
    track?.addEventListener('pointerdown', cancel, true)
    track?.addEventListener('wheel', cancel, { capture: true, passive: true })
    return () => {
      off()
      cancel()
      track?.removeEventListener('pointerdown', cancel, true)
      track?.removeEventListener('wheel', cancel, true)
    }
  }, [revealRow])

  if (!kind) return null
  return (
    <>
      {kind !== 'main' && (
        <div className="mx-[14px] mb-[10px] mt-[2px] flex h-[22px] shrink-0 items-center gap-1 self-start rounded-full bg-white/[0.025] px-[7px] text-[11px] font-semibold text-white/35">
          <EyeOff size={16} strokeWidth={1.65} className="text-white/90" />
          {list[0]?.name}
        </div>
      )}
      <div ref={trackRef} className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={stripRef} className="flex h-full" style={{ willChange: 'transform' }}>
          {list.map((sp) => (
            <SpacePage key={sp.id} space={sp} width={width} isMain={kind === 'main'} renamingId={renamingId} clearRenaming={setRenamingId} />
          ))}
        </div>
      </div>
    </>
  )
}

function SidebarMedia(): React.JSX.Element {
  const media = useBackgroundMediaTab()
  return <MiniPlayer tab={media} />
}

function SidebarBottom(): React.JSX.Element | null {
  const kind = useWin((w) => w.kind)
  if (kind === 'little') return <div className="h-2" />
  return (
    <>
      {kind === 'main' && <UpdateNotice />}
      <BottomBar incognito={kind === 'incognito'} />
    </>
  )
}

const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

function SpacesIllustration(): React.JSX.Element {
  const card = (x: number, y: number, rotate: number, opacity: number): React.JSX.Element => (
    <g transform={`rotate(${rotate} ${x + 17} ${y + 13})`} opacity={opacity}>
      <rect x={x} y={y} width={34} height={26} rx={5} fill="var(--oa-text)" />
      <rect x={x + 4} y={y + 7} width={26} height={15} rx={2.5} fill="var(--oa-base)" opacity={0.85} />
      <circle cx={x + 6} cy={y + 3.5} r={1.2} fill="var(--oa-base)" />
      <circle cx={x + 10} cy={y + 3.5} r={1.2} fill="var(--oa-base)" />
    </g>
  )
  return (
    <svg width={64} height={46} viewBox="0 0 64 46" aria-hidden>
      {card(22, 6, 12, 0.45)}
      {card(8, 6, -12, 0.45)}
      {card(15, 14, 0, 1)}
    </svg>
  )
}

/** Arc's "Create a Space": shown in place of a draft Space's tabs until it is created or cancelled. */
function CreateSpacePanel({ space }: { space: Space }): React.JSX.Element {
  const profile = useStore((s) => s.app?.profiles.find((p) => p.id === space.profileId))
  const [name, setName] = useState(space.name)
  const [newProfile, setNewProfile] = useState<string | null>(space.askProfile ? '' : null)
  const [celebrate, setCelebrate] = useState(false)
  const submitted = useRef(false)
  const index = useStore((s) => s.app?.spaces.findIndex((sp) => sp.id === space.id) ?? 0)
  // The Space track (which normally drives the background crossfade) isn't shown while drafting.
  useLayoutEffect(() => spaceProgress.set(index), [index])
  useEffect(() => on('command', ({ id }) => id === `space.newProfile:${space.id}` && setNewProfile('')), [space.id])
  useEffect(() => {
    if (newProfile === null && space.askProfile) invoke('space.update', { spaceId: space.id, askProfile: false })
  }, [newProfile, space.askProfile, space.id])

  const create = (): void => {
    if (submitted.current) return
    submitted.current = true
    const submit = (): void => {
      if (useStore.getState().app?.spaces.some(s => s.id === space.id && s.draft)) {
        void invoke('space.update', { spaceId: space.id, name: name.trim() || 'New Space', draft: false })
      }
    }
    if (prefersReducedMotion()) return submit()
    setCelebrate(true)
    const finish = (): void => {
      clearTimeout(timer)
      unsubscribe()
      submit()
    }
    const timer = window.setTimeout(finish, 520)
    const unsubscribe = onReducedMotionChange(finish)
  }
  const cancel = (): void => void invoke('space.cancelDraft', { spaceId: space.id })
  const saveProfile = async (): Promise<void> => {
    const value = newProfile?.trim()
    setNewProfile(null)
    if (!value) return
    const profileId = await invoke('profile.new', { name: value })
    invoke('space.update', { spaceId: space.id, profileId })
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" style={{ paddingLeft: SIDEBAR_INSET, paddingRight: SIDEBAR_INSET }}>
      <AnimatePresence>
        {celebrate && (
          <motion.div
            className="absolute inset-0 z-10 flex items-center justify-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            style={{ background: 'color-mix(in srgb, var(--oa-base) 55%, transparent)' }}
          >
            <motion.div
              className="flex h-[72px] w-[72px] items-center justify-center rounded-[18px] text-[34px]"
              style={{ background: 'var(--oa-overlay-bg)', boxShadow: '0 12px 36px rgba(0,0,0,0.28)', border: '1px solid var(--oa-overlay-border)' }}
              initial={{ scale: 0.6, y: 12 }}
              animate={{ scale: 1, y: 0 }}
              transition={{ type: 'spring', stiffness: 460, damping: 22 }}
            >
              🙌
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="flex flex-col items-center px-4 pt-7 text-center">
        <SpacesIllustration />
        <div className="mt-3 text-[15px] font-semibold" style={{ color: 'var(--oa-text)' }}>
          Create a Space
        </div>
        <div className="mt-1 text-[12px] leading-[16px] oa-dim">Separate your tabs for life, work, projects, and more.</div>
      </div>
      <div className="mt-5 flex flex-col gap-1">
        <div className="flex h-9 items-center gap-1.5 rounded-[10px] px-1.5" style={{ background: 'var(--oa-pill)' }}>
          <button
            title="Change icon"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-[13px] hover:bg-[var(--oa-hover)]"
            onClick={(e) => invoke('overlay.open', { kind: 'spaceEditor', spaceId: space.id, mode: 'icon', anchor: rectOf(e.currentTarget) })}
          >
            <SpaceIcon icon={space.icon} size={13} />
          </button>
          <input
            autoFocus
            value={name}
            placeholder="Space name..."
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.repeat || e.nativeEvent.isComposing || e.keyCode === 229 || submitted.current) return
              if (e.key === 'Enter') create()
              if (e.key === 'Escape') cancel()
            }}
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
            style={{ color: 'var(--oa-text)' }}
          />
        </div>
        <div className="flex h-9 items-center gap-2 px-2.5 text-[12.5px]" style={{ color: 'var(--oa-text)' }}>
          <UserRound size={14} className="shrink-0 oa-dim" />
          <span>Profile</span>
          {newProfile === null ? (
            <button
              className="flex h-6 min-w-0 items-center gap-1 rounded-[6px] px-2 text-[12px] hover:bg-[var(--oa-hover)]"
              style={{ background: 'var(--oa-pill)' }}
              onClick={(e) => invoke('space.profileMenu', { spaceId: space.id, anchor: rectOf(e.currentTarget) })}
            >
              <span className="truncate">{profile?.name ?? 'Default'}</span>
              <ChevronDown size={11} className="shrink-0 oa-dim" />
            </button>
          ) : (
            <input
              autoFocus
              value={newProfile}
              placeholder="Profile name"
              onChange={(e) => setNewProfile(e.target.value)}
              onBlur={saveProfile}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setNewProfile(null)
              }}
              className="h-6 min-w-0 flex-1 rounded-[6px] px-2 text-[12px] outline-none"
              style={{ background: 'var(--oa-pill)', color: 'var(--oa-text)', boxShadow: '0 0 0 1px var(--oa-accent)' }}
            />
          )}
          <span className="flex-1" />
          <span title="Profiles keep logins, cookies, history and extensions separate.">
            <Info size={13} className="oa-faint" />
          </span>
        </div>
        <button
          className="oa-row flex h-9 items-center gap-2 px-2.5 text-[12.5px]"
          style={{ color: 'var(--oa-text)' }}
          onClick={(e) => invoke('overlay.open', { kind: 'spaceEditor', spaceId: space.id, anchor: rectOf(e.currentTarget) })}
        >
          <Pencil size={14} className="oa-dim" /> Choose a Theme
        </button>
      </div>
      <div className="flex-1" />
      <div className="flex flex-col items-center gap-2.5 pb-5">
        <button disabled={celebrate} className="h-9 w-full rounded-[10px] text-[13px] font-medium transition-opacity hover:opacity-90 disabled:opacity-70" style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' }} onClick={create}>
          Create Space
        </button>
        <button disabled={celebrate} className="text-[12.5px] oa-dim hover:underline" onClick={cancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}

export const Sidebar = memo(function Sidebar({ floating = false }: { floating?: boolean }): React.JSX.Element | null {
  const savedWidth = useSidebarWidth()
  const kind = useWin((w) => w.kind)
  const privateWindow = kind === 'incognito'
  const ready = useStore((s) => !!s.app?.windows[s.windowId])
  const draft = useStore((s) => s.app?.spaces.find((sp) => sp.draft && sp.id === activeSpaceIdOf(s)))
  const focused = useFocusedTab()
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const inset = useWin(sidebarInset) && !floating
  const floatingOwner = useWin(sidebarHidden)
  const hidden = floatingOwner && !floating
  const width = inset || floating ? floatingSidebarWidth(savedWidth, kind) : savedWidth
  if (!ready) return null
  const frame = inset ? {
    width,
    height: 'calc(100% - 10px)',
    margin: right && privateWindow ? '5px 5px 5px 9px' : 5,
    borderRadius: 12,
    overflow: 'hidden',
    background: 'var(--oa-base)',
    boxShadow: `inset 0 0 0 1px ${sidebarOutline(kind)}`
  } : { width }
  if (draft) {
    return (
      <div className="flex h-full flex-col" style={frame} data-sidebar inert={hidden}>
        <Toolbar floating={floating} />
        <CreateSpacePanel key={draft.id} space={draft} />
      </div>
    )
  }
  return (
    <div className="flex h-full flex-col" style={frame} data-sidebar inert={hidden}>
      <Toolbar floating={floating} />
      <div className="shrink-0 pb-[8px]" style={{ paddingLeft: SIDEBAR_INSET, paddingRight: SIDEBAR_INSET }}>
        <UrlPill tab={focused} floating={floating} />
      </div>
      {!privateWindow && <SidebarFavorites />}
      <SpaceTrack width={width} ownsList={floatingOwner === floating} />
      <SidebarMedia />
      <SidebarBottom />
    </div>
  )
})
