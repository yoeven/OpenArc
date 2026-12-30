import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { useDroppable } from '@dnd-kit/core'
import { useShallow } from 'zustand/react/shallow'
import { Ellipsis, Move, Pencil, Plus, Smile } from 'lucide-react'
import type { Rect, Space } from '@shared/types'
import { resolveTheme, themeToCssVars } from '@shared/theme'
import { invoke } from '../lib/api'
import { dragFlag, spaceProgress } from '../lib/layout'
import { useReducedMotion } from '../lib/reducedMotion'
import { activeSpaceIdOf, activeTabIdOf, useStore } from '../lib/store'
import { SpaceIcon } from '../components/SpaceIcon'
import { PinnedList } from './PinnedTree'
import { ClearDivider, TodayList, useSpaceRename } from './Sidebar'
import { InlineRename, useRenaming } from './TabRow'
import { springs } from './motion'

export const LIBRARY_RAIL = 96
const LEAD = 29
const COLUMN_WIDTH = 213
const COLUMN_GAP = 22
const TAIL = 66
const STEP = COLUMN_WIDTH + COLUMN_GAP
/** Arc draws each Space as a slightly scaled-down sidebar. */
const COLUMN_ZOOM = 0.9
export const SPACES_TOP = 43
export const SPACES_BOTTOM = 42

/** Library width that fits every Space column and the "+" button. */
export function spacesLibraryWidth(count: number): number {
  return LIBRARY_RAIL + LEAD + count * STEP + TAIL
}

const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height }
}

interface ColumnDrag {
  id: string
  from: number
  to: number
  dx: number
  done?: boolean
}

/** Arc's Library → Spaces: every Space as its own scrollable sidebar column; tabs drag between them. */
export function LibrarySpaces({ onClose }: { onClose: () => void }): React.JSX.Element {
  const spaces = useStore(useShallow((s) => (s.app?.spaces ?? []).filter((sp) => !sp.draft)))
  const [renamingId, setRenamingId] = useRenaming()
  const [drag, setDrag] = useState<ColumnDrag | null>(null)
  const dragging = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => dragging.current?.abort(), [])
  const [settling, setSettling] = useState(false)
  const order = spaces.map((sp) => sp.id).join()
  const activeIndex = useStore((s) => s.app?.spaces.findIndex((sp) => sp.id === activeSpaceIdOf(s)) ?? 0)
  // The sidebar's Space track (which drives the window background) isn't mounted while the Library is open.
  useLayoutEffect(() => spaceProgress.set(Math.max(0, activeIndex)), [activeIndex])

  useLayoutEffect(() => {
    if (!drag?.done) return
    setDrag(null)
    setSettling(true)
  }, [order])
  useEffect(() => {
    if (!settling) return
    const raf = requestAnimationFrame(() => setSettling(false))
    return () => cancelAnimationFrame(raf)
  }, [settling])

  const grab = (id: string, from: number) => (e: React.PointerEvent): void => {
    if (e.button !== 0 || dragging.current) return
    e.preventDefault()
    const controller = new AbortController()
    dragging.current = controller
    const { signal } = controller
    const pointer = e.pointerId
    const cancel = (): void => {
      controller.abort()
      dragging.current = null
      setDrag(null)
    }
    const startX = e.clientX
    const target = (dx: number): number => Math.max(0, Math.min(spaces.length - 1, from + Math.round(dx / STEP)))
    setDrag({ id, from, to: from, dx: 0 })
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointer) return
      const dx = ev.clientX - startX
      setDrag({ id, from, to: target(dx), dx })
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointer) return
      controller.abort()
      dragging.current = null
      const to = target(ev.clientX - startX)
      if (to === from) return setDrag(null)
      setDrag({ id, from, to, dx: (to - from) * STEP, done: true })
      setTimeout(() => invoke('space.reorder', { spaceId: id, index: to }), 180)
    }
    window.addEventListener('pointermove', move, { signal })
    window.addEventListener('pointerup', up, { signal })
    window.addEventListener('pointercancel', (ev) => { if (ev.pointerId === pointer) cancel() }, { signal })
    window.addEventListener('blur', cancel, { signal })
  }

  const offsetOf = (id: string, i: number): number => {
    if (!drag) return 0
    if (id === drag.id) return drag.dx
    if (drag.from < drag.to && i > drag.from && i <= drag.to) return -STEP
    if (drag.to < drag.from && i >= drag.to && i < drag.from) return STEP
    return 0
  }

  return (
    <div
      className="flex h-full items-stretch overflow-x-auto overflow-y-hidden"
      style={{ paddingLeft: LEAD, gap: COLUMN_GAP, scrollbarWidth: 'none' }}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.shiftKey || dragFlag.active) return
        const el = e.target as HTMLElement
        if (!el.closest('.oa-icon-btn, input') && el.closest('[data-tab-row], [data-split]')) onClose()
      }}
    >
      {spaces.map((sp, i) => (
        <SpaceColumn
          key={sp.id}
          space={sp}
          x={offsetOf(sp.id, i)}
          lifted={drag?.id === sp.id}
          instant={settling || (drag?.id === sp.id && !drag.done)}
          renamingId={renamingId}
          clearRenaming={setRenamingId}
          onGrab={grab(sp.id, i)}
        />
      ))}
      <div className="flex shrink-0 items-center" style={{ width: TAIL }}>
        <button
          title="New Space"
          aria-label="New Space"
          className="ml-[5px] flex h-[27px] w-[27px] items-center justify-center rounded-full transition-colors duration-100 hover:bg-[var(--oa-active)]"
          style={{ background: 'var(--oa-pill)', color: 'var(--oa-text)' }}
          onClick={() => {
            onClose()
            invoke('command.run', { id: 'space.new' })
          }}
        >
          <Plus size={15} strokeWidth={2.2} />
        </button>
      </div>
    </div>
  )
}

const SpaceColumn = memo(function SpaceColumn({
  space,
  x,
  lifted,
  instant,
  renamingId,
  clearRenaming,
  onGrab
}: {
  space: Space
  x: number
  lifted: boolean
  instant: boolean
  renamingId: string | null
  clearRenaming: (id: null) => void
  onGrab: (e: React.PointerEvent) => void
}): React.JSX.Element {
  const reduced = useReducedMotion()
  const systemDark = useStore((s) => s.systemDark)
  const theme = useMemo(() => resolveTheme(space.theme, systemDark), [space.theme, systemDark])
  const vars = useMemo(() => themeToCssVars(theme) as React.CSSProperties, [theme])
  const activeTabId = useStore((s) => activeTabIdOf(s, space.id))
  const { setNodeRef } = useDroppable({ id: `column:${space.id}`, data: { kind: 'container', container: `today:${space.id}`, spaceId: space.id } })

  return (
    <motion.div
      data-library-space={space.id}
      className="relative flex shrink-0 flex-col overflow-hidden rounded-[12px]"
      style={{
        ...vars,
        width: COLUMN_WIDTH,
        background: `linear-gradient(rgba(255,255,255,0.05), rgba(255,255,255,0.05)), ${theme.background}`,
        colorScheme: theme.dark ? 'dark' : 'light',
        zIndex: lifted ? 2 : 1,
        boxShadow: lifted ? '0 18px 44px rgba(0,0,0,0.38)' : '0 1px 3px rgba(0,0,0,0.12), inset 0 0 0 1px rgba(255,255,255,0.06)'
      }}
      initial={false}
      animate={{ x, scale: lifted && !reduced ? 1.02 : 1 }}
      transition={instant || reduced ? { duration: 0 } : springs.list}
    >
      <ColumnHeader space={space} />
      <div ref={setNodeRef} data-space-page={space.id} className="oa-scroll min-h-0 flex-1" style={{ zoom: COLUMN_ZOOM, paddingLeft: 7, paddingRight: 7 }}>
        <PinnedList spaceId={space.id} parentId={null} depth={0} activeTabId={activeTabId} renamingId={renamingId} clearRenaming={clearRenaming} />
        <ClearDivider spaceId={space.id} />
        <TodayList spaceId={space.id} renamingId={renamingId} clearRenaming={clearRenaming} />
      </div>
      <div className="flex h-[30px] shrink-0 items-center justify-between px-[6px]">
        <button className="oa-icon-btn h-[22px] w-[22px] cursor-grab active:cursor-grabbing" title="Drag to Reorder" aria-label="Reorder Space" onPointerDown={onGrab}>
          <Move size={12} strokeWidth={2} />
        </button>
        <button className="oa-icon-btn h-[22px] w-[22px]" title="More" aria-label="Space Options" onClick={(e) => invoke('space.menu', { spaceId: space.id, anchor: rectOf(e.currentTarget) })}>
          <Ellipsis size={14} strokeWidth={2} />
        </button>
      </div>
    </motion.div>
  )
})

function ColumnHeader({ space }: { space: Space }): React.JSX.Element {
  const profileName = useStore((s) => s.app?.profiles.find((p) => p.id === space.profileId)?.name ?? 'Default')
  const [header, editing, setEditing] = useSpaceRename()
  return (
    <div
      ref={header}
      data-space-name={space.id}
      className="flex h-[34px] shrink-0 items-center gap-[6px] pl-[9px] pr-[5px]"
      onDoubleClick={() => setEditing(true)}
      onContextMenu={(e) => {
        e.preventDefault()
        invoke('space.menu', { spaceId: space.id })
      }}
    >
      <button
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] hover:bg-[var(--oa-hover)]"
        style={{ color: 'var(--oa-text)' }}
        title="Change Space Icon"
        onClick={(e) => invoke('overlay.open', { kind: 'spaceEditor', spaceId: space.id, mode: 'icon', anchor: rectOf(e.currentTarget) })}
      >
        <SpaceIcon icon={space.icon} size={12} />
      </button>
      {editing ? (
        <InlineRename
          value={space.name}
          onDone={v => {
            setEditing(false)
            if (v?.trim() && v.trim() !== space.name) invoke('space.update', { spaceId: space.id, name: v.trim() })
          }}
        />
      ) : (
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-semibold" style={{ color: 'var(--oa-text-dim)' }}>
          {space.name}
        </span>
      )}
      <button
        className="flex h-[17px] min-w-0 max-w-[84px] shrink items-center gap-[3px] rounded-full px-[6px] text-[10px] font-medium transition-colors duration-100 hover:bg-[var(--oa-active)]"
        style={{ background: 'var(--oa-pill)', color: 'var(--oa-text-dim)' }}
        title="Set Profile"
        onClick={(e) => invoke('space.profileMenu', { spaceId: space.id, anchor: rectOf(e.currentTarget) })}
      >
        <Smile size={10} strokeWidth={2.2} className="shrink-0" />
        <span className="truncate">{profileName}</span>
      </button>
      <button className="oa-icon-btn h-[22px] w-[22px] shrink-0" title="Edit Theme" aria-label="Edit Theme" onClick={(e) => invoke('overlay.open', { kind: 'spaceEditor', spaceId: space.id, anchor: rectOf(e.currentTarget) })}>
        <Pencil size={11} strokeWidth={2} />
      </button>
    </div>
  )
}
