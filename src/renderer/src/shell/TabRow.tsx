import { hiddenInFolder, sidebarHidden } from '@shared/sidebar'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { motion, useIsPresent } from 'motion/react'
import { useSortable } from '@dnd-kit/sortable'
import { Clock3, FileWarning, X, Minus, Loader2 } from 'lucide-react'
import type { Split, Tab } from '@shared/types'
import { hostPortOf } from '@shared/urls'
import { Favicon } from '../components/Favicon'
import { SpaceIcon } from '../components/SpaceIcon'
import { SpeakerIcon } from '../components/SpeakerIcon'
import { invoke, on } from '../lib/api'
import { dragFlag } from '../lib/layout'
import { prefersReducedMotion } from '../lib/reducedMotion'
import { clearSelection, selectTab, useRowSelection, useSelection } from '../lib/selection'
import { activeSpaceIdOf, tabTitle, useStore } from '../lib/store'
import { useDevMode } from './DevToolbar'
import { eases } from './motion'

interface DragData {
  kind: 'tab' | 'folder'
  container: string
  splitId?: string
}

const NO_STYLE: React.CSSProperties = {}

/** A new array would re-render every row that reads the sortable context. */
export function useRowIds(rows: { id: string }[]): string[] {
  const key = rows.map(row => row.id).join()
  return useMemo(() => rows.map(row => row.id), [key])
}

// Preserve four 22 pt split controls, their gaps and the row padding in narrow sidebars.
const MIN_ROW_WIDTH = 4 * 22 + 3 * 4 + 2 * 4

export function rowIndent(depth: number): string | number {
  return depth ? `clamp(0px, ${depth * 16}px, 100% - ${MIN_ROW_WIDTH}px)` : 0
}

// Chromium blurs the row before focusing its child. display:none in that gap drops focus on the body.
const revealRowAction = 'scale-0 group-hover:scale-100 group-focus-visible:scale-100 focus-visible:scale-100'

export function activateSidebarRow(e: React.KeyboardEvent<HTMLElement>, id?: string): void {
  if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || (e.key !== 'Enter' && e.key !== ' ')) return
  e.preventDefault()
  if (e.repeat || dragFlag.active) return
  if (e.metaKey || e.shiftKey) {
    if (id) selectTab(id, e.shiftKey, e.currentTarget)
    return
  }
  e.currentTarget.click()
}

/** Rows stay put while dragging (as in Arc); the drop position is shown by an indicator instead. */
export function useRowDnd(id: string, data: DragData & Record<string, unknown>, disabled = false) {
  const present = useIsPresent()
  const { listeners, setNodeRef } = useSortable({ id, data, disabled: disabled || !present, transition: null })
  // The sidebar only registers a pointer sensor. dnd-kit's default instructions tell
  // keyboard users that pressing Space will start a drag.
  const attributes = disabled ? {} : { role: 'button', tabIndex: 0, onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => activateSidebarRow(e, id) }
  return { attributes, listeners, setNodeRef, present, style: NO_STYLE }
}

const rowMotion = {
  initial: { opacity: 0, height: 0 },
  animate: { opacity: 1, height: 41 },
  // A tab may predate a preference change. Resolve it on exit without one listener per row.
  exit: 'archive',
  variants: {
    archive: () => ({ opacity: 0, height: 0, transition: prefersReducedMotion() ? { duration: 0 } : { ...eases.archive, reduceMotion: false } })
  },
  transition: { duration: 0.16, ease: [0.2, 0.8, 0.2, 1] as const }
}

let nextEdit = 0

export function useSidebarEdit(active: boolean, tabId?: string, splitId?: string): React.RefObject<HTMLInputElement | null> {
  const ref = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (!active || !ref.current || ref.current.closest('[inert], [aria-hidden=true]')) return
    // A replacement editor can mount before the previous row finishes exiting.
    const editId = ++nextEdit
    void invoke('sidebar.editing', { active: true, editId, tabId, splitId })
    return () => { void invoke('sidebar.editing', { active: false, editId }) }
  }, [active, tabId, splitId])
  return ref
}

export function InlineRename({ value, onDone, tabId, splitId }: { value: string; onDone: (v: string | null) => void; tabId?: string; splitId?: string }): React.JSX.Element {
  const ref = useSidebarEdit(true, tabId, splitId)
  const [text, setText] = useState(value)
  const finished = useRef(false)
  const finish = (next: string | null): void => {
    if (finished.current) return
    finished.current = true
    onDone(next)
  }
  useEffect(() => {
    ref.current?.focus({ preventScroll: true })
    ref.current?.select()
  }, [ref])
  return (
    <input
      ref={ref}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(text)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing || e.key === 'Process') return
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault()
          const row = e.currentTarget.closest<HTMLElement>('[data-tab-row], [data-folder-row], [data-split-row]')
          finish(e.key === 'Enter' ? text : null)
          requestAnimationFrame(() => {
            if (row?.isConnected && document.activeElement === document.body) row.focus({ preventScroll: true })
          })
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()}
      onContextMenu={e => e.stopPropagation()}
      aria-label="Rename"
      spellCheck={false}
      className="min-w-0 flex-1 rounded-[5px] bg-transparent px-1 text-[14px] outline-none"
      style={{ color: 'var(--oa-text)', boxShadow: '0 0 0 1px var(--oa-accent)' }}
    />
  )
}

export function tabFailure(tab: Tab) {
  if (!tab.crashed && !tab.failure) return
  return tab.failure?.kind === 'unresponsive'
    ? { Icon: Clock3, label: 'Page unresponsive' }
    : { Icon: FileWarning, label: 'Page unavailable' }
}

function TabRowImpl({
  tab,
  active,
  container,
  depth = 0,
  renaming,
  clearRenaming
}: {
  tab: Tab
  active: boolean
  container: string
  depth?: number
  renaming?: boolean
  clearRenaming?: (id: null) => void
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const saved = tab.location !== 'today'
  const failure = tabFailure(tab)
  // A failed pin is still open after its renderer exits. Closing it keeps the pin.
  const open = tab.live || !!failure
  const drifted = saved && tab.savedUrl && tab.url !== tab.savedUrl && open
  const IconSlot = drifted ? 'button' : 'span'
  const isEditing = editing || renaming
  const { attributes, listeners, setNodeRef, present, style } = useRowDnd(tab.id, { kind: 'tab', container }, isEditing)
  const dev = useDevMode(tab)
  const host = dev ? hostPortOf(tab.url) : ''
  const selected = useRowSelection(tab.id)
  const highlighted = selected ?? active

  const close = (e: React.MouseEvent): void => {
    e.stopPropagation()
    if (!saved) invoke('tab.archive', { tabId: tab.id })
    else if (open) invoke('tab.close', { tabId: tab.id })
    else invoke('tab.removeSaved', { tabId: tab.id })
  }

  return (
    <motion.div {...rowMotion} inert={!present} className="relative flex items-center overflow-y-clip">
      <div
        ref={setNodeRef}
        style={{
          ...style,
          marginLeft: rowIndent(depth), paddingLeft: 8, minWidth: 0
        }}
        {...attributes}
        {...listeners}
        data-active={highlighted}
        data-tab-row={tab.id}
        aria-label={tabTitle(tab)}
        aria-description={failure?.label}
        aria-current={active ? 'page' : undefined}
        aria-pressed={selected}
        className="oa-row group relative flex h-[36px] w-full items-center gap-[8px] pr-[6px]"
        onClick={(e) => {
          if (e.button !== 0 || e.ctrlKey || isEditing || dragFlag.active) return
          if (e.metaKey || e.shiftKey) return selectTab(tab.id, e.shiftKey, e.currentTarget)
          clearSelection()
          invoke('tab.activate', { tabId: tab.id, fromSidebar: true })
        }}
        onDoubleClick={(e) => {
          if (!isEditing && !dragFlag.active && !e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey && !(e.target as Element).closest('button, input, [data-tab-icon]')) setEditing(true)
        }}
        onAuxClick={(e) => !isEditing && e.button === 1 && close(e)}
        onContextMenu={(e) => {
          e.preventDefault()
          const { ids } = useSelection.getState()
          if (ids.size > 1 && ids.has(tab.id)) return void invoke('tabs.menu', { tabIds: [...ids] })
          clearSelection()
          invoke('tab.menu', { tabId: tab.id })
        }}
      >
        {dev && highlighted && <DevOutline />}
        {tab.recording && <RecordingDot className="ml-px -mr-[3px]" />}
        <IconSlot
          className={`relative flex h-[20px] w-[20px] shrink-0 items-center justify-center *:pointer-events-none ${drifted ? 'mr-[2px]' : ''}`}
          data-tab-icon={drifted ? undefined : true}
          title={drifted ? `Back to ${tab.savedUrl}` : failure?.label ?? (tab.asleep && !tab.customIcon ? 'Inactive tab' : undefined)}
          onPointerDown={(e) => drifted && e.stopPropagation()}
          onPointerUp={(e) => drifted && e.stopPropagation()}
          onClick={(e) => {
            if (!drifted || e.metaKey || e.shiftKey) return
            e.stopPropagation()
            invoke('tab.reset', { tabId: tab.id })
          }}
        >
          {failure ? (
            <failure.Icon size={15} className="oa-dim" aria-hidden />
          ) : tab.loading && !tab.favicon ? (
            <Loader2 size={14} className="oa-spin oa-dim" />
          ) : tab.customIcon ? (
            <span className="flex" style={{ color: 'var(--oa-text)', opacity: tab.asleep ? 0.6 : 1 }}>
              <SpaceIcon icon={tab.customIcon} size={15} />
            </span>
          ) : tab.asleep ? (
            <span className="flex rounded-full p-[1.5px]" style={{ outline: '1.5px dashed var(--oa-text-faint)', outlineOffset: 0.5, opacity: 0.7 }}>
              <Favicon src={tab.favicon} url={tab.url} size={13} />
            </span>
          ) : (
            <Favicon src={tab.favicon} url={tab.url} size={16} />
          )}
          {drifted && (
            <svg aria-hidden width="4" height="15" className="oa-faint absolute left-[22px]">
              <path d="M3 1 1 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          )}
        </IconSlot>
        {(tab.audible || tab.muted || (tab.siteMuted && tab.media?.playing)) && (
          <button
            className="group/mute -ml-[2px] -mr-[6px] flex h-[26px] w-[26px] shrink-0 items-center justify-center"
            style={{ color: 'var(--oa-text-dim)' }}
            title={tab.siteMuted ? 'Sound blocked for this site · Sound settings' : tab.muted ? 'Unmute this tab' : 'Mute this tab'}
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              if (tab.siteMuted) void invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/sound' })
              else void invoke('tab.mute', { tabId: tab.id })
            }}
          >
            <span className="flex h-[20px] w-[20px] items-center justify-center rounded-[5px] group-hover/mute:bg-(--oa-hover)">
              <SpeakerIcon muted={tab.muted || tab.siteMuted} />
            </span>
          </button>
        )}
        {isEditing ? (
          <InlineRename
            tabId={tab.id}
            value={tabTitle(tab)}
            onDone={(v) => {
              setEditing(false)
              clearRenaming?.(null)
              if (v !== null && v !== tabTitle(tab)) invoke('tab.rename', { tabId: tab.id, title: v })
            }}
          />
        ) : (
          <span className="mr-[5px] min-w-0 flex-1 truncate group-hover:-mr-[2px]">
            <span className="oa-tab-label relative top-[0.5px] block truncate text-[14px] leading-[17px]" style={{ color: 'var(--oa-text)' }}>
              {tabTitle(tab)}
            </span>
            {dev && host && (
              <span className="block truncate text-[10.5px] leading-[13px]" style={{ color: 'var(--oa-text-dim)' }}>
                {host}
              </span>
            )}
          </span>
        )}
        {!isEditing && (
          <button
            className={`oa-icon-btn absolute right-[6px] -ml-[4px] size-[24px]! shrink-0 group-hover:static group-focus-visible:static focus-visible:static ${revealRowAction}`}
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={close}
            title={!saved ? 'Archive' : open ? 'Close' : 'Remove and Archive'}
          >
            {saved && open ? <Minus size={21} strokeWidth={2.05} /> : <X size={18} strokeWidth={2.4} />}
          </button>
        )}
      </div>
    </motion.div>
  )
}

export const TabRow = memo(TabRowImpl)

/** Arc's Developer Mode outline on the selected row: a 2 px line of 6 px dashes, yellow then yellow at a fifth of its brightness (measured). */
function DevOutline(): React.JSX.Element {
  const rect = { x: 1, y: 1, rx: 11, style: { width: 'calc(100% - 2px)', height: 'calc(100% - 2px)' }, fill: 'none', strokeWidth: 2 }
  return (
    <svg className="pointer-events-none absolute inset-0 h-full w-full">
      <rect {...rect} stroke="rgb(51, 43, 9)" />
      <rect {...rect} stroke="rgb(254, 215, 2)" strokeDasharray="6 6" strokeDashoffset="4" />
    </svg>
  )
}

/** Arc's mark on a tab whose camera is on, ahead of the favicon: a red dot pulsing on an 8 px white disc (measured on a live Meet call). */
export function RecordingDot({ className = '' }: { className?: string }): React.JSX.Element {
  return (
    <span className={`flex h-[8px] w-[8px] shrink-0 items-center justify-center rounded-full bg-white ${className}`}>
      <span className="oa-rec-dot h-[6px] w-[6px] rounded-full" />
    </span>
  )
}

/** A split view shows as one sidebar row with a segment per pane. */
function SplitRowImpl({ split, tabs, active, focusedTabId, container, depth }: { depth: number; split: Split; tabs: Tab[]; active: boolean; focusedTabId: string | null; container: string }): React.JSX.Element {
  const first = tabs[0]
  const [renaming, setRenaming] = useState(false)
  const { attributes, listeners, setNodeRef, present, style } = useRowDnd(first.id, { kind: 'tab', container, splitId: split.id }, renaming)
  useEffect(() => on('command', ({ id }) => id === `rename:split:${split.id}` && setRenaming(true)), [split.id])
  const menu = (e: React.MouseEvent): void => {
    e.preventDefault()
    const { ids } = useSelection.getState()
    if (ids.size > 1 && ids.has(first.id)) return void invoke('tabs.menu', { tabIds: [...ids] })
    clearSelection()
    invoke('split.menu', { splitId: split.id })
  }
  const selected = useRowSelection(first.id)
  const highlighted = selected ?? active
  const panes = tabs.map(tab => ({ tab, failure: tabFailure(tab) }))
  if (renaming || split.title) {
    return (
      <motion.div {...rowMotion} inert={!present} className="flex items-center overflow-y-clip">
        <div
          ref={setNodeRef}
          style={{ ...style, marginLeft: rowIndent(depth), paddingLeft: 8, minWidth: 0 }}
          {...attributes}
          {...listeners}
          data-active={highlighted} data-split-row={first.id}
          data-split={split.id}
          aria-label={split.title}
          aria-description={panes.map(({ tab, failure }) => failure && `${tabTitle(tab)} — ${failure.label}`).filter(Boolean).join(', ') || undefined}
          aria-current={active ? 'page' : undefined}
          aria-pressed={selected}
          className="oa-row flex h-[36px] w-full items-center gap-[8px] pl-[8px] pr-[6px]"
          onClick={(e) => {
            if (e.ctrlKey || renaming || dragFlag.active) return
            if (e.shiftKey || e.metaKey) return selectTab(first.id, e.shiftKey, e.currentTarget)
            clearSelection()
            invoke('tab.activate', { tabId: first.id, fromSidebar: true })
          }}
          onDoubleClick={e => !dragFlag.active && !e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey && setRenaming(true)}
          onContextMenu={menu}
        >
          <span className="pointer-events-none flex shrink-0 items-center -space-x-1">
            {panes.map(({ tab: t, failure }) => (
              <span key={t.id} className="flex rounded-[4px]" style={{ boxShadow: '0 0 0 1.5px var(--oa-base)' }}>
                {failure ? <failure.Icon size={14} className="oa-dim" aria-hidden /> : <Favicon src={t.favicon} url={t.url} size={14} />}
              </span>
            ))}
          </span>
          {renaming ? (
            <InlineRename
              splitId={split.id}
              value={split.title ?? ''}
              onDone={(v) => {
                setRenaming(false)
                if (v !== null) invoke('split.rename', { splitId: split.id, title: v })
              }}
            />
          ) : (
            <span className="oa-tab-label min-w-0 flex-1 truncate text-[14px]" style={{ color: 'var(--oa-text)' }}>
              {split.title}
            </span>
          )}
        </div>
      </motion.div>
    )
  }
  return (
    <motion.div {...rowMotion} inert={!present} className="flex items-center overflow-y-clip">
      <div
        ref={setNodeRef}
        style={{ ...style, marginLeft: rowIndent(depth), minWidth: 0 }}
        {...listeners}
        data-active={highlighted} data-split-row={first.id}
        data-split={split.id}
        role="group"
        aria-label="Split View"
        className="oa-row flex h-[36px] w-full items-center gap-[4px] overflow-hidden p-[4px]"
        onContextMenu={menu}
      >
        {panes.map(({ tab: t, failure }) => (
          <div
            key={t.id}
            {...attributes}
            aria-label={tabTitle(t)}
            aria-description={failure?.label}
            title={failure?.label}
            aria-pressed={selected}
            aria-current={active && t.id === focusedTabId ? 'page' : undefined}
            className="oa-split-segment group relative flex h-[28px] min-w-0 flex-1 items-center gap-[12px] overflow-hidden rounded-[10px] px-[6px]"
            onClick={(e) => {
              if (e.ctrlKey || dragFlag.active) return
              if (e.shiftKey || e.metaKey) return selectTab(first.id, e.shiftKey, e.currentTarget)
              clearSelection()
              invoke('tab.activate', { tabId: first.id, fromSidebar: true }).then(() => invoke('tab.focusPane', { tabId: t.id }))
            }}
          >
            {failure ? <failure.Icon size={16} className="pointer-events-none shrink-0 oa-dim" aria-hidden /> : <Favicon src={t.favicon} url={t.url} size={16} className="pointer-events-none" />}
            <span className="oa-tab-label min-w-0 flex-1 truncate text-[14px] group-hover:mr-[18px] group-focus-visible:mr-[18px] group-has-focus-visible:mr-[18px]" style={{ color: 'var(--oa-text)' }}>
              {tabTitle(t)}
            </span>
            <button
              className={`oa-icon-btn oa-icon-btn-sm absolute right-[2px] ${revealRowAction}`}
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                invoke('split.remove', { tabId: t.id })
              }}
              title="Remove from Split View"
            >
              <X size={15} />
            </button>
          </div>
        ))}
      </div>
    </motion.div>
  )
}

export const SplitRow = memo(SplitRowImpl, (a, b) => a.split === b.split && a.depth === b.depth && a.active === b.active && a.focusedTabId === b.focusedTabId && a.container === b.container && a.tabs.length === b.tabs.length && a.tabs.every((t, i) => t === b.tabs[i]))

export function useRenaming(): [string | null, (id: string | null) => void] {
  const [id, setId] = useState<string | null>(null)
  useEffect(
    () =>
      on('command', ({ id: cmd }) => {
        const s = useStore.getState()
        const floating = new URLSearchParams(location.search).get('view') === 'overlay'
        if (floating ? s.overlay?.kind !== 'sidebar' && !s.overlay?.withSidebar : sidebarHidden(s.app?.windows[s.windowId])) return
        if (cmd.startsWith('folder.icon:')) {
          const folderId = cmd.slice('folder.icon:'.length)
          const r = document.querySelector(`[data-folder-row="${CSS.escape(folderId)}"]`)?.getBoundingClientRect()
          if (r) invoke('overlay.open', { kind: 'tabIcon', folderId, anchor: { x: r.x, y: r.y, width: r.width, height: r.height } })
          return
        }
        if (!cmd.startsWith('rename:') || cmd.startsWith('rename:split:')) return
        const target = cmd.slice(7)
        const row = document.querySelector<HTMLElement>(`[data-folder-row="${CSS.escape(target)}"], [data-tab-row="${CSS.escape(target)}"]`)
        if (!row || row.closest('[inert]')) return
        const page = row.closest<HTMLElement>('[data-space-page]')
        if (!row.closest('[data-library-space]') && page?.dataset.spacePage !== activeSpaceIdOf(useStore.getState())) return
        clearSelection()
        setId(target)
      }),
    []
  )
  useEffect(() => {
    if (!id) return
    return useStore.subscribe((s, prev) => {
      const folder = s.app?.folders[id]
      const tab = s.app?.tabs[id]
      const spaceId = folder?.spaceId ?? tab?.spaceId
      const previousSpace = prev.app?.folders[id]?.spaceId ?? prev.app?.tabs[id]?.spaceId
      const win = s.app?.windows[s.windowId]
      if (spaceId !== previousSpace || !s.app || !win || hiddenInFolder(s.app, win, id)) return setId(null)
      if (sidebarHidden(s.app?.windows[s.windowId]) !== sidebarHidden(prev.app?.windows[prev.windowId]) || activeSpaceIdOf(s) !== activeSpaceIdOf(prev) || (prev.overlay?.kind === 'sidebar' && !s.overlay) ||
          (!s.app?.tabs[id] && !s.app?.folders[id])) setId(null)
    })
  }, [id])
  return [id, setId]
}
