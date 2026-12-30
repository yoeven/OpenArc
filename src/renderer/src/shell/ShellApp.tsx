import { useReducedMotion } from '../lib/reducedMotion'
import { sidebarHidden, sidebarInset } from '@shared/sidebar'
import type { LibrarySection } from '@shared/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, MotionConfig, motion, useIsPresent } from 'motion/react'
import { SpaceBackdrop } from '../components/SpaceBackdrop'
import { invoke, on } from '../lib/api'
import { animateLayout, pageGap, switchSpace, useLayout, useSidebarWidth } from '../lib/layout'
import { clearSelection } from '../lib/selection'
import { activeTabIdOf, useFocusedTab, useStore, useWin } from '../lib/store'
import { useApplyTheme } from '../lib/theme'
import { ContentArea } from './ContentArea'
import { LibraryPanel } from './LibraryPanel'
import { spacesLibraryWidth } from './LibrarySpaces'
import { Onboarding } from './Onboarding'
import { Sidebar, SidebarDnd } from './Sidebar'
import { SidebarResizer } from './SidebarResizer'
import { SIDEBAR_ANIMATION_MS, springs } from './motion'

function DockPanel({ right, width, children }: { right: boolean; width: number; children: React.ReactNode }): React.JSX.Element {
  const reduced = useReducedMotion()
  const present = useIsPresent()
  return (
    <motion.div
      inert={!present}
      className="absolute inset-y-0"
      style={{ [right ? 'left' : 'right']: 0, width }}
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0 : 0.16 }}
    >
      {children}
    </motion.div>
  )
}

function PageLoadIndicator({ edge }: { edge: number }): React.JSX.Element | null {
  const tab = useFocusedTab()
  if (!edge || !tab?.loading || tab.crashed || tab.failure || tab.url === 'about:blank') return null
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-[2] flex items-center justify-center" style={{ height: edge }}>
      <div key={tab.id} role="progressbar" aria-label="Loading page" className="oa-page-loading" />
    </div>
  )
}

/** A modeless choice on the blank startup surface. Never intercept navigation or focus the card. */
function StartupRecovery({ hidden, right, sidebarWidth }: { hidden: boolean; right: boolean; sidebarWidth: number }): React.JSX.Element | null {
  const [visible, setVisible] = useState(false)
  const newTab = useStore(s => s.newTabOpen)
  const card = useRef<HTMLDivElement>(null)
  const respond = useCallback((action: 'restore' | 'dismiss') => {
    setVisible(false)
    void invoke('session.recovery', { action })
  }, [])
  useEffect(() => {
    if (activeTabIdOf(useStore.getState())) return
    let live = true
    const off = on('startupRecoveryEnded', () => {
      live = false
      setVisible(false)
      off()
    })
    void invoke('session.recovery', { action: 'check' }).then(available => {
      if (!available) off()
      if (live && available) setVisible(true)
    })
    return () => {
      live = false
      off()
    }
  }, [])
  useEffect(() => {
    if (!visible) return
    if (hidden || newTab) return respond('dismiss')
    const outside = (e: PointerEvent): void => {
      if (!card.current?.contains(e.target as Node)) respond('dismiss')
    }
    const escape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !e.repeat) respond('dismiss')
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', escape)
    }
  }, [visible, hidden, newTab, respond])

  if (!visible || hidden || newTab) return null
  return (
    <div ref={card} data-session-recovery role="region" aria-labelledby="recovery-heading" aria-live="polite"
      className="oa-card no-drag absolute top-4 z-[2] w-[320px] p-4"
      style={{ [right ? 'left' : 'right']: 16, maxWidth: `calc(100% - ${sidebarWidth + 32}px)` }}>
      <h2 id="recovery-heading" className="text-[15px] font-semibold">Restore pages?</h2>
      <p className="oa-dim mt-1">OpenArc didn’t shut down correctly. Your tabs are still in the sidebar.</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button className="rounded-lg bg-[var(--oa-hover)] px-3 py-2 font-medium" onClick={() => respond('dismiss')}>Keep Blank</button>
        <button className="rounded-lg bg-[var(--oa-accent)] px-3 py-2 font-semibold text-[var(--oa-accent-text)]" onClick={() => respond('restore')}>Restore</button>
      </div>
    </div>
  )
}

const LIBRARY_WIDTH = 420
/** The Spaces library leaves at least this much of the page showing; extra Spaces scroll sideways. */
const LIBRARY_MIN_PAGE = 260

export default function ShellApp(): React.JSX.Element {
  return <MotionConfig reducedMotion="user"><Content /></MotionConfig>
}

function Content(): React.JSX.Element | null {
  const ready = useStore((s) => !!s.app?.windows[s.windowId])
  const collapsed = useWin(sidebarHidden) ?? false
  const inset = useWin(sidebarInset)
  const animating = useLayout((s) => s.animating)
  const kind = useWin((w) => w.kind)
  const empty = useWin((w) => !w.activeTabBySpace[w.activeSpaceId])
  const width = useSidebarWidth()
  const reduced = useReducedMotion()
  const resizing = useLayout((s) => s.resizeWidth !== null)
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const onboarded = useStore((s) => s.app?.settings.onboarded ?? true)
  const spaces = useStore((s) => s.app?.spaces)
  const fullscreen = useStore((s) => s.fullscreen)
  const frameGap = useStore((s) => s.app?.settings.frameGap)
  const dragTop = useStore((s) => s.app?.settings.dragFromTopOfWebpages ?? true)
  useApplyTheme()
  const [library, setLibrary] = useState<LibrarySection | null>(() => new URLSearchParams(location.search).get('library') as LibrarySection | null)
  const libraryRef = useRef(library)
  const spaceCount = useMemo(() => (spaces ? spaces.filter((sp) => !sp.draft).length : 0), [spaces])
  const [winWidth, setWinWidth] = useState(window.innerWidth)

  useEffect(() => on('sidebarPick', ({ x, y }) => {
    const hit = document.elementFromPoint(x, y)
    if (!hit?.closest('[data-sidebar]')) return
    // Only forward to navigation targets. Never click through to a page or a row's close button.
    const spaceId = hit.closest<HTMLElement>('[data-space-dot]')?.dataset.spaceDot
    if (spaceId) return switchSpace(spaceId)
    if (hit.closest('button:not([data-tab-icon]), input, a')) return
    const row = hit.closest<HTMLElement>('[data-tab-row], [data-folder-row], [data-split], .oa-split-segment')
    if (row) row.click()
    else hit.closest<HTMLElement>('[data-favorite], [data-new-tab]')?.click()
  }), [])

  useEffect(() => {
    if (!library) return
    setWinWidth(window.innerWidth)
    const onResize = (): void => setWinWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [library])

  const showLibrary = useCallback((section: LibrarySection | null) => {
    const prev = libraryRef.current
    libraryRef.current = section
    if (prev === section) return
    // Rows selected in another Space's column have nowhere to show outside it.
    if (prev === 'spaces') clearSelection()
    if (prev && section && (prev === 'spaces') === (section === 'spaces')) return setLibrary(section)
    animateLayout(() => setLibrary(section), SIDEBAR_ANIMATION_MS)
  }, [])

  const closeLibrary = useCallback(() => showLibrary(null), [showLibrary])

  useEffect(() => {
    const toggle = (): void => {
      if (!activeTabIdOf(useStore.getState())) {
        void invoke('sidebar.toggle')
        return
      }
      void animateLayout(() => invoke('sidebar.toggle'), SIDEBAR_ANIMATION_MS)
    }
    return on('command', ({ id }) => {
      if (id.startsWith('library:')) return showLibrary(id.slice(8) as LibrarySection)
      if (id.startsWith('space.rename:')) {
        const spaceId = id.slice('space.rename:'.length)
        const s = useStore.getState()
        const header = document.querySelector<HTMLElement>(`[data-space-name="${CSS.escape(spaceId)}"]:not([inert] *)`)
        if (!header || sidebarHidden(s.app?.windows[s.windowId])) return void invoke('overlay.open', { kind: 'rename', spaceId })
        if (header.closest('[data-library-space]')) header.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        header.dispatchEvent(new Event('rename-space'))
        return
      }
      if (id.startsWith('tabIcon:')) {
        const tabId = id.slice(8)
        const r = document.querySelector(`[data-tab-row="${tabId}"], [data-favorite="${tabId}"]`)?.getBoundingClientRect()
        return void invoke('overlay.open', { kind: 'tabIcon', tabId, anchor: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : undefined })
      }
      if (id === 'sidebar.toggle') void toggle()
    })
  }, [showLibrary])

  useEffect(() => {
    if (!library) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) showLibrary(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [library])

  const libraryWidth = library === 'spaces' ? Math.min(spacesLibraryWidth(spaceCount), winWidth - LIBRARY_MIN_PAGE) : LIBRARY_WIDTH
  useEffect(() => void invoke('sidebar.libraryWidth', { width: library && libraryWidth }), [library, libraryWidth])

  if (!ready) return <div className="h-full" style={{ background: 'var(--oa-window-bg)' }} />

  const incognito = kind === 'incognito'
  const sidebarWidth = width + (inset && !incognito ? 10 : 0)
  const edge = empty ? 10 : pageGap(collapsed, fullscreen, frameGap)
  const contentPadding: React.CSSProperties = {
    ...(inset && !library ? { [right ? 'marginRight' : 'marginLeft']: edge - sidebarWidth } : {}),
    paddingTop: edge,
    paddingBottom: edge,
    paddingLeft: !collapsed && !right ? 0 : edge,
    paddingRight: !collapsed && right ? 0 : edge
  }
  const dockWidth = collapsed ? 0 : library ? libraryWidth : sidebarWidth
  const slide = animating && !resizing && !reduced
  // As in Arc, the Library pushes the page aside at its current size instead of squeezing it.
  const pushed: React.CSSProperties = library && !collapsed ? { flex: 'none', width: Math.max(0, winWidth - width) } : {}

  return (
    <SidebarDnd>
      <div className="relative flex h-full overflow-hidden" style={{ flexDirection: right ? 'row-reverse' : 'row' }}>
        <SpaceBackdrop />
        {empty && !incognito && <div className="pointer-events-none absolute inset-0" style={{ background: 'light-dark(rgb(0 0 0 / 9%), rgb(255 255 255 / 9%))' }} />}

        {/* Motion writes even a zero-duration width after ContentArea measures native page bounds. */}
        <motion.div className="relative z-[1] h-full shrink-0 overflow-hidden" initial={false}
          style={{ flexBasis: slide ? 'auto' : dockWidth }} animate={{ width: dockWidth }} transition={slide ? springs.sidebar : { duration: 0 }}>
          <AnimatePresence initial={false}>
            {library ? (
              <DockPanel key="library" right={right} width={libraryWidth}>
                <LibraryPanel section={library} onSection={showLibrary} onClose={closeLibrary} />
              </DockPanel>
            ) : (
              <DockPanel key="sidebar" right={right} width={sidebarWidth}>
                <Sidebar />
              </DockPanel>
            )}
          </AnimatePresence>
        </motion.div>

        <div className="relative min-w-0 flex-1" style={{ zIndex: empty ? 0 : 1, ...contentPadding, ...pushed }}>
          <ContentArea />
        </div>
        <PageLoadIndicator edge={edge} />
        {kind === 'main' && onboarded && <StartupRecovery hidden={!empty || !!library} right={right} sidebarWidth={sidebarWidth} />}

        {!collapsed && !library && <SidebarResizer right={right} width={width} inset={inset ? (incognito ? -9 : 5) : 0} />}
        {collapsed && (
          <>
            {dragTop && <div className="drag absolute inset-x-0 top-0 z-[2] h-[6px]" />}
            <div className="no-drag absolute top-0 z-[3] h-full w-[8px]" style={{ [right ? 'right' : 'left']: 0 }} onMouseEnter={() => invoke('layout.edgeHover')} />
          </>
        )}
        {!onboarded && kind === 'main' && <Onboarding />}
      </div>
    </SidebarDnd>
  )
}
