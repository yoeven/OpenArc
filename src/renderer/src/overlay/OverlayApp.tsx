import { allowsBackdropScroll, hasPointer, overlayRequestId } from '@shared/overlays'
import { useReducedMotion } from '../lib/reducedMotion'
import { floatingSidebarWidth, SIDEBAR_FLOAT, SIDEBAR_HIDE_MARGIN, sidebarHidden } from '@shared/sidebar'
import { CONCEAL_EASING, REVEAL_EASING, SIDEBAR_REVEAL_IN_MS, SIDEBAR_REVEAL_OUT_MS } from '@shared/motion'
import { Component, useEffect, useRef, useState } from 'react'
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { recentTabs } from '@shared/recentTabs'
import type { OverlayState } from '@shared/types'
import { SpaceBackdrop } from '../components/SpaceBackdrop'
import { Favicon } from '../components/Favicon'
import { invoke } from '../lib/api'
import { tabTitle, useStore, useWin } from '../lib/store'
import { sidebarOutline, useSidebarWidth } from '../lib/layout'
import { useApplyTheme } from '../lib/theme'
import { Sidebar, SidebarDnd } from '../shell/Sidebar'
import { SidebarResizer } from '../shell/SidebarResizer'
import { CaptureOverlay, ToolbarExtensions } from './ToolbarOverlays'
import { CommandBar } from './CommandBar'
import { LittleSpaces } from './LittleSpaces'
import { MoveTabDialog } from './MoveTabDialog'
import { Peek } from './Peek'
import { AutofillSaveSheet, DeviceChooser, DownloadsPopover, PasskeySheet, PermissionPrompt, RenameDialog, ScreenSharePicker, SiteControls, TranslatePopover } from './Popovers'
import { NewProfileDialog, SpaceEditor, TabIconPicker } from './SpaceEditor'

/** Main decides whether to return to hover using the Space active after pointerdown. */
const close = (): void => {
  invoke('overlay.close')
}

/** `overPopover`: the floating sidebar sits above the backdrop and below the card. */
function FloatingSidebar({ open, overPopover }: { open: boolean; overPopover: boolean }): React.JSX.Element {
  const kind = useWin(w => w.kind)
  const width = floatingSidebarWidth(useSidebarWidth(), kind)
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const offset = right ? width + SIDEBAR_HIDE_MARGIN : -(width + SIDEBAR_HIDE_MARGIN)
  const handoff = useStore(s => !!s.overlay?.sidebarHandoff)
  const blank = useWin(w => !w.activeTabBySpace[w.activeSpaceId])
  const behindPrompt = useStore(s => s.overlay?.kind === 'permission' && s.overlay.withSidebar)
  const reduced = useReducedMotion()
  const [shown, setShown] = useState<false | 'sliding' | 'settled'>(false)
  const sidebar = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return void setShown(false)
    if (handoff || reduced) return void setShown('settled')
    // Start on the next paint frame after the overlay attaches so Chromium's compositor always animates from `offset`.
    const raf = requestAnimationFrame(() => setShown('sliding'))
    // The overlay can be reattached before it receives frames. Never leave an offscreen hit target.
    const settle = window.setTimeout(() => {
      cancelAnimationFrame(raf)
      setShown('settled')
    }, SIDEBAR_REVEAL_IN_MS + 60)
    const el = sidebar.current
    const finished = (event: TransitionEvent): void => {
      if (event.target === el && event.propertyName === 'transform') clearTimeout(settle)
    }
    el?.addEventListener('transitionend', finished)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(settle)
      el?.removeEventListener('transitionend', finished)
    }
  }, [open, handoff, reduced])

  return (
    <div
      ref={sidebar}
      aria-hidden={!open || behindPrompt}
      inert={!open || behindPrompt}
      data-prompt-sidebar={behindPrompt ? '' : undefined}
      className="absolute inset-y-0 overflow-hidden"
      onMouseDownCapture={overPopover ? () => {
        const overlayId = useStore.getState().overlay?.overlayId
        if (overlayId !== undefined) invoke('overlay.sidebarPointerDown', { overlayId })
      } : undefined}
      style={{
        [right ? 'right' : 'left']: SIDEBAR_FLOAT,
        width,
        top: SIDEBAR_FLOAT,
        bottom: SIDEBAR_FLOAT,
        zIndex: overPopover ? 1 : undefined,
        borderRadius: 12,
        // The overlay is only 28px wider than the sidebar. The inset, the overshoot and the shadow must fit within that margin.
        boxShadow: '0 0 8px rgba(0,0,0,0.2)',
        visibility: blank && !open ? 'hidden' : undefined,
        transform: `translate3d(${handoff || (shown && !blank) ? 0 : offset}px, 0, 0)`,
        transition: reduced || handoff || blank || shown === 'settled' ? 'none' : shown
          ? `transform ${SIDEBAR_REVEAL_IN_MS}ms ${REVEAL_EASING}`
          : `transform ${SIDEBAR_REVEAL_OUT_MS}ms ${CONCEAL_EASING}`,
        pointerEvents: open ? 'auto' : 'none',
        willChange: 'transform',
        contain: 'layout style'
      }}
    >
      <SpaceBackdrop floating />
      <div className="relative h-full" style={{ borderRadius: 12, boxShadow: `inset 0 0 0 1px ${sidebarOutline(kind)}` }}>
        <SidebarDnd floating>
          <Sidebar floating />
        </SidebarDnd>
      </div>
    </div>
  )
}

function FloatingSidebarResizer(): React.JSX.Element {
  const width = useSidebarWidth()
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const kind = useWin(w => w.kind)
  return <SidebarResizer right={right} width={width} inset={SIDEBAR_FLOAT + floatingSidebarWidth(0, kind)} floating />
}

function TabSwitcher({ state }: { state: OverlayState }): React.JSX.Element | null {
  const app = useStore((s) => s.app)
  const win = useStore((s) => s.app?.windows[s.windowId])
  const lastQuery = useRef(state.query)
  const active = win?.activeTabBySpace[win.activeSpaceId]
  const current = active && app?.tabs[active]
  const recent = app && win ? recentTabs(app, win) : []
  const list = (current ? [current, ...recent] : recent).slice(0, 9)
  const [width, setWidth] = useState(window.innerWidth)
  const [index, setIndex] = useState(() => (state.query?.startsWith('back:') ? Math.max(0, list.length - 1) : current ? 1 : 0))

  useEffect(() => {
    const resize = (): void => setWidth(window.innerWidth)
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  useEffect(() => {
    if (state.query !== lastQuery.current) {
      lastQuery.current = state.query
      const step = state.query?.startsWith('back:') ? -1 : 1
      setIndex((i) => (list.length ? (i + step + list.length) % list.length : 0))
    }
  }, [state.query])

  const finished = useRef<OverlayState | null>(null)
  const selected = Math.min(index, list.length - 1)
  const finish = (tabId?: string): void => {
    // Exit animation keeps the listeners alive through Control-up after Escape or a click.
    if (finished.current === state || useStore.getState().overlay !== state) return
    finished.current = state
    close()
    if (tabId) invoke('tab.activate', { tabId })
  }

  useEffect(() => {
    const down = (e: KeyboardEvent): void => {
      if (useStore.getState().overlay !== state) return
      if (e.key === 'Tab') {
        e.preventDefault()
        setIndex((i) => (list.length ? (i + (e.shiftKey ? -1 : 1) + list.length) % list.length : 0))
      } else if (e.key === 'Escape') finish()
      else if (e.key === 'Enter') finish(list[selected]?.id)
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === 'Control') finish(list[selected]?.id)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [selected, list, state])

  useEffect(() => {
    if (win && !recent.length && useStore.getState().overlay === state) close()
  }, [win, recent.length, state])

  if (!recent.length) return null
  // Tiles keep their 120 px size. When one row plus a 24 px margin doesn't fit, even rows keep every tab visible.
  const fit = Math.max(1, Math.floor((width - 48 - 15) / 126.5))
  const columns = Math.ceil(list.length / Math.ceil(list.length / fit))
  return (
    <div className="absolute inset-0 flex items-center justify-center" onMouseDown={(e) => { if (e.target === e.currentTarget) finish() }}>
      <motion.div initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} className="oa-card grid gap-2 p-3" style={{ gridTemplateColumns: `repeat(${columns}, 120px)` }}>
        {list.map((t, i) => (
          <button
            key={t.id}
            className="flex min-w-0 flex-col items-center gap-2 rounded-[10px] px-2 py-3"
            style={{ background: i === selected ? 'var(--oa-accent)' : 'var(--oa-pill)', color: i === selected ? 'var(--oa-accent-text)' : 'var(--oa-text)' }}
            onMouseEnter={() => setIndex(i)}
            onClick={() => finish(t.id)}
          >
            <Favicon src={t.favicon} url={t.url} size={28} />
            <span className="line-clamp-2 w-full text-center text-[11.5px] leading-tight [overflow-wrap:anywhere]">{tabTitle(t)}</span>
          </button>
        ))}
      </motion.div>
    </div>
  )
}

function scrollBehind(event: React.WheelEvent): void {
  // The card and its descendants never forward a wheel, even at the ends of a list.
  if (event.ctrlKey || event.metaKey || !(event.target instanceof HTMLElement)) return
  const id = event.target.dataset.scrollBehind
  if (!id) return
  const sidebar = event.currentTarget.querySelector('[data-prompt-sidebar]')
  if (sidebar) {
    const box = sidebar.getBoundingClientRect()
    if (event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom) {
      const list = sidebar.querySelector('[data-space-page]:not([inert]) .oa-scroll')
      const bounds = list?.getBoundingClientRect()
      if (bounds && event.clientY >= bounds.top && event.clientY <= bounds.bottom) list?.scrollBy(0, event.deltaY)
      return
    }
  }
  invoke('overlay.scrollBehind', { overlayId: Number(id), x: event.clientX, y: event.clientY, dx: event.deltaX, dy: event.deltaY, shift: event.shiftKey })
}

function renderOverlay(state: OverlayState): React.JSX.Element | null {
  switch (state.kind) {
    case 'littleSpaces':
      return <LittleSpaces key="littleSpaces" onClose={close} />
    case 'commandBar':
      return <CommandBar key={`commandBar-${state.overlayId}`} state={state} onClose={close} />
    case 'toolbarExtensions':
      return <ToolbarExtensions key={`toolbarExtensions-${state.tabId}`} state={state} onClose={close} />
    case 'captureArea':
      return <CaptureOverlay key={`${state.kind}-${state.tabId}`} state={state} onClose={close} />
    case 'siteControls':
      return <SiteControls key={`siteControls-${state.tabId}`} state={state} onClose={close} />
    case 'spaceEditor':
      return <SpaceEditor key={`spaceEditor-${state.spaceId}`} state={state} onClose={close} />
    case 'newProfile':
      return <NewProfileDialog key="newProfile" state={state} onClose={close} />
    case 'downloads':
      return <DownloadsPopover key="downloads" state={state} onClose={close} />
    case 'tabSwitcher':
      return <TabSwitcher key="tabSwitcher" state={state} />
    case 'rename':
      return <RenameDialog key={`rename-${state.overlayId}`} state={state} onClose={close} />
    case 'permission':
      return <PermissionPrompt key={`permission-${state.permission?.requestId}`} state={state} />
    case 'tabIcon':
      return <TabIconPicker key={`tabIcon-${state.folderId ?? state.tabId}`} state={state} onClose={close} />
    case 'deviceChooser':
      return <DeviceChooser key={`deviceChooser-${state.chooser?.requestId}`} state={state} />
    case 'screenShare':
      return <ScreenSharePicker key={`screenShare-${state.permission?.requestId}`} state={state} />
    case 'passkey':
      return <PasskeySheet key={`passkey-${state.passkey?.requestId}`} state={state} />
    case 'moveTab':
      return <MoveTabDialog key="moveTab" state={state} />
    case 'autofillSave':
      return <AutofillSaveSheet key={`autofillSave-${state.autofillSave?.requestId}`} state={state} />
    case 'translate':
      return <TranslatePopover key={`translate-${state.tabId}`} state={state} onClose={close} />
    default:
      return null
  }
}

// Keep the sidebar mounted if a dialog fails. Closing via main also cancels pending requests.
class PopoverBoundary extends Component<{ overlay: OverlayState | null; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error): void {
    console.error('Failed to render overlay', this.props.overlay?.kind, error)
    if (this.props.overlay && useStore.getState().overlay === this.props.overlay) invoke('overlay.close')
  }

  componentDidUpdate(prev: Readonly<typeof this.props>, prevState: { failed: boolean }): void {
    if (prevState.failed && this.state.failed && prev.overlay !== this.props.overlay) this.setState({ failed: false })
  }

  render(): React.ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

export default function OverlayApp(): React.JSX.Element {
  return <MotionConfig reducedMotion="user"><Content /></MotionConfig>
}

function Content(): React.JSX.Element {
  const overlay = useStore((s) => s.overlay)
  const collapsed = useWin(sidebarHidden) ?? false
  const unpinned = useWin((w) => w.sidebarCollapsed)
  const little = useWin((w) => w.kind) === 'little'
  const right = useStore((s) => s.app?.settings.sidebarPosition === 'right')
  const showSidebar = overlay?.kind === 'sidebar' || !!overlay?.withSidebar
  const scrollable = !!overlay && allowsBackdropScroll(overlay)
  const centredBar = overlay?.kind === 'commandBar' && !overlay.anchor
  const preview = overlay?.kind === 'peek' ? overlay.tabId : overlay?.peekBehind
  // Keep the exit only while dismissing. A new preview must never paint
  // over an old snapshot or composite a second Space tint.
  const previewKey = useRef<string | undefined>(undefined)
  if (overlay) previewKey.current = preview
  // A detached view can suspend its exit. Reopening on the same tab must not
  // reuse an earlier card's settings, old input, or a previous capture frame.
  const presenceKey = useRef<string | number | undefined>(undefined)
  const requestId = overlayRequestId(overlay)
  if (requestId) presenceKey.current = requestId
  else if (overlay?.kind === 'siteControls' || overlay?.kind === 'captureArea') presenceKey.current = `pageTool-${overlay.overlayId}`
  else if (overlay?.kind === 'commandBar') presenceKey.current = overlay.overlayId
  else if (overlay && overlay.kind !== 'sidebar' && typeof presenceKey.current === 'string') presenceKey.current = undefined
  // A card dismissed over the hover sidebar still shrinks into its pointer. A fresh reveal starts without one.
  const previous = useRef(overlay)
  const returned = useRef(false)
  if (previous.current !== overlay) {
    returned.current = !!previous.current?.withSidebar && hasPointer(previous.current)
    previous.current = overlay
  }
  useApplyTheme()
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented || e.repeat || !overlay || useStore.getState().overlay !== overlay) return
      if (overlay.kind === 'commandBar' || overlay.kind === 'tabSwitcher') return
      e.preventDefault()
      if (requestId) void invoke('overlay.dismissRequest', { requestId })
      else close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [overlay, requestId])
  return (
    <div className="relative h-full w-full overflow-hidden" onWheel={scrollable ? scrollBehind : undefined}>
      {!little && (unpinned || showSidebar) && <FloatingSidebar key={right ? 'right' : 'left'} open={showSidebar} overPopover={centredBar || (scrollable && !!overlay?.withSidebar)} />}
      {overlay?.kind === 'sidebar' && <FloatingSidebarResizer />}
      <PopoverBoundary overlay={overlay}>
        <AnimatePresence key={previewKey.current}>{overlay && preview && <Peek key={preview} state={overlay} />}</AnimatePresence>
        <AnimatePresence key={overlay?.kind === 'sidebar' && !returned.current ? 'sidebar' : presenceKey.current}>{overlay && overlay.kind !== 'sidebar' && overlay.kind !== 'peek' && renderOverlay(overlay)}</AnimatePresence>
      </PopoverBoundary>
      {/* The overlay covers the shell's own edge strip while the Command Bar is open. */}
      {collapsed && !little && centredBar && !showSidebar && <div className="absolute inset-y-0 z-[1] w-[8px]" style={{ [right ? 'right' : 'left']: 0 }} onMouseEnter={() => invoke('layout.edgeHover')} onMouseDown={close} />}
    </div>
  )
}
