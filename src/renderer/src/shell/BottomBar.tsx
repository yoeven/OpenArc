import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence, useIsPresent } from 'motion/react'
import { Columns2, Download, FolderPlus, X, Play, Plus, Sparkles } from 'lucide-react'
import { activeDownload, DownloadProgress } from '../components/DownloadProgress'
import { useReducedMotion } from '../lib/reducedMotion'
import { springs } from './motion'
import type { Download as Transfer, Space } from '@shared/types'
import { invoke, runCommand } from '../lib/api'
import { hasSpaceIcon } from '@shared/spaceIcons'
import { SpaceIcon } from '../components/SpaceIcon'
import { switchSpace, useSidebarWidth } from '../lib/layout'
import { useActiveSpaceId, useStore } from '../lib/store'
import { formatAccelerator, acceleratorFor } from '@shared/commands'

type PlusItem = { id: string; label: string; icon: typeof Plus; shortcut?: string; disabled?: boolean; run: () => void }

function LibraryGlyph(): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 36 36" fill="currentColor" aria-hidden>
      <circle cx="22" cy="3" r="2" />
      <path d="M5 13C3 13 2.5 10.5 5 9.5L9 8L10 4.5C10.5 2.5 13 2.5 14 4.5L15.5 7H21.5L19 13ZM25 13L26 7Q26 6 27 7L31 10Q32 11 31 11.5L25.5 14Q25 14 25 13Z" />
      <path fillRule="evenodd" d="M6 18Q6 16 8 16H28Q30 16 30 18V28Q30 34 24 34H12Q6 34 6 28ZM16 18A2 2 0 0 0 16 22H20A2 2 0 0 0 20 18Z" />
    </svg>
  )
}

function PlusMenu({ anchor, onClose }: { anchor: DOMRect; onClose: () => void }): React.JSX.Element {
  const reduced = useReducedMotion()
  const present = useIsPresent()
  const hasTab = useStore((s) => !!s.app?.windows[s.windowId]?.focusedTabId)
  const shortcuts = useStore((s) => s.app?.settings.shortcuts) ?? {}
  const items: PlusItem[] = [
    { id: 'space', label: 'New Space', icon: Sparkles, run: () => runCommand('space.new') },
    { id: 'folder', label: 'New Folder', icon: FolderPlus, run: () => runCommand('folder.new') },
    { id: 'split', label: 'New Split', icon: Columns2, shortcut: formatAccelerator(acceleratorFor('split.add', shortcuts)), disabled: !hasTab, run: () => runCommand('split.add') },
    { id: 'tab', label: 'New Tab', icon: Plus, shortcut: formatAccelerator(acceleratorFor('tab.new', shortcuts)), run: () => runCommand('tab.new') }
  ]
  // A page or the hover view's edge would cut the menu off past a narrow sidebar.
  const width = Math.min(210, useSidebarWidth() - 10)
  // 8 past the button, so the pointer clears the rounded corner.
  const left = Math.max(8, anchor.right + 8 - width)
  // Dark values come from the 22 Oct 2026 recordings of stock Arc. Light ones are extrapolated.
  const background = 'light-dark(#fcfcfd, #0c0c0f)'
  return createPortal(
    <div className="fixed inset-0 z-[1000]" inert={!present} onMouseDown={onClose}>
      <motion.div
        initial={reduced ? false : { opacity: 0, y: 9.5 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, transition: { duration: reduced ? 0 : 0.12 } }}
        transition={{ duration: reduced ? 0 : 0.05, ease: 'easeOut' }}
        className="fixed rounded-[14px] p-[8px]"
        style={{
          bottom: window.innerHeight - anchor.top + 12,
          left,
          width,
          background,
          border: '1px solid light-dark(rgba(0,0,0,0.1), rgba(255,255,255,0.12))',
          boxShadow: '0 16px 40px rgba(0,0,0,0.32)'
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <svg aria-hidden width="28" height="11" className="absolute -bottom-[10px] -translate-x-1/2" style={{ left: anchor.x + anchor.width / 2 - left - 1, fill: background }}>
          <path d="M0 0C6 0 10 11 14 11S22 0 28 0Z" />
        </svg>
        {items.map((item) => (
          <Fragment key={item.id}>
            {item.id === 'split' && <div role="separator" className="mx-[8px] my-[4px] h-px" style={{ background: 'var(--oa-divider)' }} />}
            <button
              disabled={item.disabled}
              className="flex h-[40px] w-full items-center gap-2.5 rounded-[9px] px-2.5 text-left text-[13px] font-medium transition-colors enabled:hover:bg-[light-dark(rgba(0,0,0,0.07),#3c3b44)] disabled:opacity-40"
              style={{ color: 'var(--oa-text)' }}
              onClick={() => {
                onClose()
                item.run()
              }}
            >
              <item.icon size={20} strokeWidth={1.8} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.shortcut && <span className="shrink-0 text-[11px] tabular-nums oa-faint">{item.shortcut}</span>}
            </button>
          </Fragment>
        ))}
      </motion.div>
    </div>,
    document.body
  )
}

const EMPTY_SPACES: Space[] = []

function DownloadFlight({ id, index, finish }: { id: string; index: number; finish: (id: string) => void }): React.JSX.Element {
  const [delay] = useState(index * 80)
  useEffect(() => {
    // A covered sidebar can stop receiving frames before the spring completes.
    // Retire the arrow after twice the normal 300 ms so it cannot play on reveal.
    const timer = setTimeout(() => finish(id), delay + 600)
    return () => clearTimeout(timer)
  }, [delay, finish, id])
  return (
    <motion.span className="pointer-events-none absolute z-10 flex h-7 w-7 items-center justify-center rounded-full" style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' }}
      initial={{ x: 90, y: -110, scale: 1.2 }} animate={{ x: 0, y: 0, scale: 0.4 }}
      transition={{ ...springs.download, delay: delay / 1000 }}
      onAnimationComplete={() => finish(id)}
    ><Download size={16} /></motion.span>
  )
}

export function BottomBar({ incognito = false }: { incognito?: boolean }): React.JSX.Element {
  const spaces = useStore((s) => incognito ? EMPTY_SPACES : s.app?.spaces ?? EMPTY_SPACES)
  const activeSpaceId = useActiveSpaceId()
  const reduced = useReducedMotion()
  const strip = useRef<HTMLDivElement>(null)
  const plusRef = useRef<HTMLButtonElement>(null)
  const downloadsRef = useRef<HTMLButtonElement>(null)
  const [plusOpen, setPlusOpen] = useState(false)
  // The menu is a portal, so it outlives a hidden hover sidebar and would cover the next overlay.
  const overlayId = useStore(s => s.overlay?.overlayId)
  useEffect(() => setPlusOpen(false), [overlayId])
  const [plusRect, setPlusRect] = useState<DOMRect | null>(null)
  const downloads = useStore((s) => s.app?.downloads)
  const active = downloads?.filter(activeDownload) ?? []
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancelHover = (): void => clearTimeout(hover.current)
  useEffect(() => cancelHover, [])
  const previous = useRef(downloads)
  const [flights, setFlights] = useState<string[]>([])
  const finishFlight = useCallback((id: string) => setFlights(ids => ids.filter(key => key !== id)), [])
  useEffect(() => {
    const old = previous.current
    previous.current = downloads
    if (reduced) {
      setFlights(ids => ids.length ? [] : ids)
      return
    }
    if (!old || !downloads) return
    const saving = (d?: Transfer): boolean => !!d && d.state !== 'cancelled' && d.state !== 'interrupted'
    // A transfer can fail just after it starts. An arrow landing in the Library would suggest a saved file.
    setFlights(ids => {
      const left = ids.filter(id => saving(downloads.find(d => d.id === id)))
      return left.length === ids.length ? ids : left
    })
    if (old[0]?.id === downloads[0]?.id) return
    const known = new Set(old.map((d) => d.id))
    const incoming = downloads.filter((d) => !known.has(d.id) && saving(d))
    if (incoming.length) setFlights((ids) => [...ids, ...incoming.map((d) => d.id)])
  }, [downloads, reduced])

  const order = spaces.map(space => space.id).join()
  useLayoutEffect(() => {
    const rail = strip.current
    const button = rail?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!rail || !button) return
    const reveal = (animate: boolean): void => {
      const start = button.offsetLeft
      const end = start + button.offsetWidth
      const left = Math.max(end - rail.clientWidth, Math.min(rail.scrollLeft, start))
      rail.scrollTo({ left, behavior: animate && !reduced ? 'smooth' : 'instant' })
    }
    reveal(true)
    let previous = rail.clientWidth
    const observer = new ResizeObserver(() => {
      if (rail.clientWidth === previous) return
      previous = rail.clientWidth
      reveal(false)
    })
    observer.observe(rail)
    return () => observer.disconnect()
  }, [activeSpaceId, order, reduced])

  const anchor = (el: HTMLElement | null): { x: number; y: number; width: number; height: number } | undefined => {
    if (!el) return undefined
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }

  useEffect(() => {
    if (!plusOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPlusOpen(false)
    }
    // Pages are native views above the shell. A press there only reaches it as a loss of focus.
    const close = (): void => setPlusOpen(false)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', close)
    }
  }, [plusOpen])

  return (
    <>
      {active.length > 0 && (
        <div className="no-drag oa-scroll mx-2 max-h-[25%] shrink-0 overflow-y-auto">
          {active.map((d) => (
            <div key={d.id} className="flex items-center gap-1 rounded-[10px] px-2 py-1 hover:bg-[var(--oa-hover)]">
              <button title="Downloads" className="min-w-0 flex-1 text-left" onClick={() => invoke('overlay.open', { kind: 'downloads', downloadId: d.id, anchor: anchor(downloadsRef.current) })}>
                <div className="truncate text-[12px] font-medium">{d.filename}</div>
                <DownloadProgress d={d} />
              </button>
              {d.state !== 'progressing' && <button className="oa-icon-btn" title="Resume" onClick={() => invoke('download.resume', { id: d.id })}><Play size={12} /></button>}
              <button className="oa-icon-btn" title="Cancel download" onClick={() => invoke('download.cancel', { id: d.id })}><X size={14} /></button>
            </div>
          ))}
        </div>
      )}
      <div className="no-drag flex h-[48px] shrink-0 items-center px-[10px]">
        <button
          className="oa-icon-btn relative shrink-0"
          title="Library"
          ref={downloadsRef}
          onMouseEnter={() => {
            if (downloads?.length) hover.current = setTimeout(() => {
              const overlay = useStore.getState().overlay
              if (downloadsRef.current && (!overlay || overlay.kind === 'sidebar')) invoke('overlay.open', { kind: 'downloads', hoverDownloads: true, anchor: anchor(downloadsRef.current) })
            }, 400)
          }}
          onMouseLeave={cancelHover}
          onClick={() => { cancelHover(); runCommand('library.open') }}
        >
          <LibraryGlyph />
          {flights.map((id, index) => <DownloadFlight key={id} id={id} index={index} finish={finishFlight} />)}
        </button>
        <div
          ref={strip}
          className="oa-space-strip relative flex min-w-0 flex-1 items-center overflow-hidden"
          style={{ gap: spaces.length > 5 ? 2 : 6 }}
          onWheel={event => {
            if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
            const rail = event.currentTarget
            if (rail.scrollWidth > rail.clientWidth) rail.scrollLeft += event.deltaY
          }}
          onKeyDown={event => {
            if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
            const target = event.target as HTMLElement
            const next = event.key === 'ArrowLeft' ? target.previousElementSibling : event.key === 'ArrowRight' ? target.nextElementSibling : null
            if (!(next instanceof HTMLButtonElement)) return
            event.preventDefault()
            next.focus()
          }}
        >
          {spaces.map((sp) => {
            const active = sp.id === activeSpaceId
            return (
              <button
                key={sp.id}
                data-space-dot={sp.id}
                aria-label={sp.name}
                aria-current={active ? 'true' : undefined}
                title={sp.name}
                className="relative flex h-[28px] min-w-[18px] max-w-[28px] flex-1 items-center justify-center rounded-[7px] transition-colors hover:bg-[var(--oa-hover)]"
                onPointerDown={e => { if (e.button === 0 && !e.ctrlKey) switchSpace(sp.id) }}
                onClick={e => { if (e.detail === 0) switchSpace(sp.id) }}
                onDoubleClick={(e) => invoke('overlay.open', { kind: 'spaceEditor', spaceId: sp.id, mode: 'icon', anchor: anchor(e.currentTarget) })}
                onContextMenu={(e) => {
                  e.preventDefault()
                  invoke('space.menu', { spaceId: sp.id, anchor: anchor(e.currentTarget) })
                }}
              >
                {hasSpaceIcon(sp.icon) ? (
                  <span className="oa-space-mark flex items-center" style={{ opacity: active ? 1 : 0.42, color: 'var(--oa-text)', filter: active ? undefined : 'grayscale(1)' }}>
                    <SpaceIcon icon={sp.icon} size={15} />
                  </span>
                ) : (
                  <span className="oa-space-mark h-[8px] w-[8px] rounded-full" style={{ opacity: active ? 0.95 : 0.38, background: 'var(--oa-text)' }} />
                )}
              </button>
            )
          })}
        </div>
        <button
          ref={plusRef}
          className="oa-icon-btn shrink-0"
          title={incognito ? 'New Tab' : 'New…'}
          onClick={() => {
            if (incognito) return runCommand('tab.new')
            const r = plusRef.current?.getBoundingClientRect()
            if (!r) return
            setPlusRect(r)
            setPlusOpen(true)
          }}
        >
          <Plus size={21} strokeWidth={1.8} className={`transition-transform ${plusOpen ? 'rotate-45' : ''}`} />
        </button>
        <AnimatePresence>{plusOpen && plusRect && <PlusMenu anchor={plusRect} onClose={() => setPlusOpen(false)} />}</AnimatePresence>
      </div>
    </>
  )
}
