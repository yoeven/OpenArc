import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useDroppable } from '@dnd-kit/core'
import { ArrowLeft, ArrowRight, Lock, ShieldAlert, X } from 'lucide-react'
import type { ContentSlot, Split, Tab } from '@shared/types'
import { addressText, displayUrl, pageLink } from '@shared/urls'
import { PageRecovery } from '../components/PageRecovery'
import { DevToolbar, useDevMode } from './DevToolbar'
import { invoke, on } from '../lib/api'
import { registerSlotCollector, reportSlots, useLayout, usePageRadius } from '../lib/layout'
import { useShallow } from 'zustand/react/shallow'
import { tabTitle, useStore } from '../lib/store'

function DropZone({ id, style, label }: { id: string; style: React.CSSProperties; label: string }): React.JSX.Element {
  const { setNodeRef, isOver } = useDroppable({
    id,
    data: { kind: 'split', container: id }
  })
  return (
    <div ref={setNodeRef} className="absolute flex items-center justify-center transition-colors" style={{ ...style, zIndex: 20 }}>
      <div
        className="flex h-[calc(100%-16px)] w-[calc(100%-16px)] items-center justify-center rounded-[10px] text-[12px] font-medium transition-all"
        style={{
          background: isOver ? 'color-mix(in srgb, var(--oa-accent) 30%, transparent)' : 'transparent',
          border: isOver ? '2px solid var(--oa-accent)' : '2px dashed transparent',
          color: 'white',
          opacity: isOver ? 1 : 0
        }}
      >
        {label}
      </div>
    </div>
  )
}

function PaneSurface({ tab, split }: { tab: Tab; split: boolean }): React.JSX.Element {
  const RADIUS = usePageRadius()
  const failed = tab.crashed || !!tab.failure
  const [preview, setPreview] = useState<string | null>(null)
  useLayoutEffect(() => {
    setPreview(null)
    if (failed) return
    return on('sharedPreview', ({ tabId, dataUrl }) => {
      if (tabId === tab.id) setPreview(dataUrl)
    })
  }, [tab.id, failed])
  const shot = useLayout((s) => s.shots?.[tab.id])
  const size = useLayout((s) => s.shotSizes[tab.id])
  if (failed) {
    return (
      <div className="absolute inset-0 overflow-hidden" style={{ borderRadius: RADIUS }}>
        <PageRecovery key={tab.id} tab={tab} />
      </div>
    )
  }
  return (
    <div
      className="absolute inset-0 overflow-hidden"
      style={{
        borderRadius: RADIUS,
        // Behind a live page this must stay clear: any colour here bleeds through the page's anti-aliased corners.
        background: tab.url === 'about:blank' ? 'var(--oa-overlay-bg)' : shot || !tab.live ? 'light-dark(#fff, var(--oa-overlay-bg))' : 'transparent'
      }}
    >
      {preview && !shot && <img src={preview} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover object-left-top opacity-60" />}
      {shot && (
        <img
          src={shot}
          className="absolute left-0 top-0 max-w-none"
          style={size ? { width: size.width, height: size.height } : { width: '100%', height: '100%', objectFit: 'cover' }}
          draggable={false}
        />
      )}
      {!shot && split && tab.url === 'about:blank' && <div className="flex h-full items-center justify-center text-[12px] oa-faint">Search or enter a URL for this split</div>}
    </div>
  )
}

/** Arc's per-pane bar in Split View: back/forward, the centred URL (click to edit), and remove. */
function PaneToolbar({ tab, focused, count }: { tab: Tab; focused: boolean; count: number }): React.JSX.Element {
  const showFullUrl = useStore((s) => !!s.app?.settings.showFullUrlInToolbar)
  const secure = tab.url.startsWith('https:') && !tab.certError
  const stop = (e: React.SyntheticEvent): void => e.stopPropagation()
  return (
    <div className="grid h-[28px] shrink-0 grid-cols-[auto_1fr_auto] items-center gap-0.5 px-0.5" style={{ color: focused ? 'var(--oa-text)' : 'var(--oa-text-dim)', opacity: focused ? 1 : 0.72 }} onPointerDown={() => invoke('tab.focusPane', { tabId: tab.id })}>
      <div className="flex items-center">
        <button className="oa-icon-btn h-6 w-6" title="Back" disabled={!tab.canGoBack} onClick={(e) => (stop(e), invoke('tab.back', { tabId: tab.id }))}>
          <ArrowLeft size={13} />
        </button>
        <button className="oa-icon-btn h-6 w-6" title="Forward" disabled={!tab.canGoForward} onClick={(e) => (stop(e), invoke('tab.forward', { tabId: tab.id }))}>
          <ArrowRight size={13} />
        </button>
      </div>
      <button
        className="mx-auto flex min-w-0 max-w-full items-center gap-1.5 rounded-[7px] px-2 py-0.5 text-[12px] hover:bg-[var(--oa-hover)]"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          invoke('overlay.open', { kind: 'commandBar', mode: 'current', query: addressText(tab.url), tabId: tab.id, anchor: { x: r.x, y: r.y, width: Math.max(r.width, 220), height: r.height } })
        }}
      >
        {secure ? <Lock size={10} className="shrink-0 opacity-70" /> : tab.url.startsWith('http:') || tab.certError ? <ShieldAlert size={10} className="shrink-0" /> : null}
        <span className="truncate">{(showFullUrl ? pageLink(tab.url) : displayUrl(tab.url)) || tabTitle(tab)}</span>
      </button>
      <button className="oa-icon-btn h-6 w-6" title="Remove from Split View" disabled={count < 2} onClick={(e) => (stop(e), invoke('split.remove', { tabId: tab.id }))}>
        <X size={13} />
      </button>
    </div>
  )
}

function SplitLayout({ split, tabs, focusedId, slotRefs }: { split: Split; tabs: Tab[]; focusedId: string | null; slotRefs: React.RefObject<Map<string, HTMLDivElement>> }): React.JSX.Element {
  const RADIUS = usePageRadius()
  const containerRef = useRef<HTMLDivElement>(null)
  const resizeCleanup = useRef<(() => void) | null>(null)
  const [dragSizes, setDragSizes] = useState<number[] | null>(null)
  const sizes = dragSizes ?? split.sizes
  useLayoutEffect(() => {
    setDragSizes(null)
    return () => resizeCleanup.current?.()
  }, [split.id, split.direction, split.tabIds.join(','), split.sizes.join(',')])
  // The outer container doesn't resize when only the divider moves.
  useLayoutEffect(() => {
    reportSlots()
  }, [sizes.join(',')])
  const row = split.direction === 'row'

  const startResize = (i: number) => (e: React.PointerEvent) => {
    e.preventDefault()
    resizeCleanup.current?.()
    const box = containerRef.current!.getBoundingClientRect()
    const total = (row ? box.width : box.height) - 8 * (tabs.length - 1)
    if (total <= 0) return
    const start = row ? e.clientX : e.clientY
    const pointer = e.pointerId
    const initial = [...sizes]
    let latest = initial
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointer) return
      const delta = ((row ? ev.clientX : ev.clientY) - start) / total
      const a = Math.max(0.12, Math.min(initial[i] + initial[i + 1] - 0.12, initial[i] + delta))
      latest = [...initial]
      latest[i + 1] = initial[i] + initial[i + 1] - a
      latest[i] = a
      setDragSizes(latest)
    }
    const detach = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
      resizeCleanup.current = null
    }
    const cancel = (): void => {
      detach()
      setDragSizes(null)
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointer) return
      detach()
      if (latest[i] === initial[i]) setDragSizes(null)
      else invoke('split.resize', { splitId: split.id, sizes: latest })
    }
    resizeCleanup.current = detach
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
  }

  return (
    <div ref={containerRef} className="flex h-full w-full" style={{ flexDirection: row ? 'row' : 'column' }}>
      {tabs.map((t, i) => (
        <div key={t.id} className="contents">
          <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: `${sizes[i] ?? 1 / tabs.length} 1 0` }}>
            <PaneToolbar tab={t} focused={t.id === focusedId} count={tabs.length} />
            <div
              className="relative min-h-0 flex-1"
              style={{
                borderRadius: RADIUS + 2,
                boxShadow: t.id === focusedId ? '0 0 0 1.5px color-mix(in srgb, var(--oa-text) 55%, transparent)' : '0 0 0 1px var(--oa-divider)'
              }}
              onPointerDown={() => invoke('tab.focusPane', { tabId: t.id })}
              onFocus={(e) => {
                if (t.id !== focusedId && e.target.matches(':focus-visible')) void invoke('tab.focusPane', { tabId: t.id })
              }}
            >
              <div
                ref={(el) => {
                  if (el) slotRefs.current.set(t.id, el)
                  else slotRefs.current.delete(t.id)
                }}
                data-slot={t.id}
                className="absolute inset-0"
              >
                <PaneSurface tab={t} split />
              </div>
            </div>
          </div>
          {i < tabs.length - 1 && (
            <div
              className="group relative flex shrink-0 items-center justify-center"
              style={{
                width: row ? 8 : '100%',
                height: row ? '100%' : 8,
                cursor: row ? 'col-resize' : 'row-resize'
              }}
              onPointerDown={startResize(i)}
            >
              <div
                className="rounded-full opacity-0 transition-opacity group-hover:opacity-100"
                style={{
                  width: row ? 3 : 32,
                  height: row ? 32 : 3,
                  background: 'var(--oa-text-faint)'
                }}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

/** Arc shows an empty page area for a Space without tabs; ⌘T or the sidebar opens one. */
function EmptyState(): React.JSX.Element {
  const incognito = useStore((s) => s.app?.windows[s.windowId]?.kind === 'incognito')
  const RADIUS = usePageRadius()
  return (
    <div
      className="h-full w-full"
      style={{
        borderRadius: RADIUS,
        background: incognito ? '#262729' : 'light-dark(rgb(255 255 255 / 55%), rgb(255 255 255 / 10%))'
      }}
    />
  )
}

export function ContentArea(): React.JSX.Element | null {
  const RADIUS = usePageRadius()
  const radiusRef = useRef(RADIUS)
  radiusRef.current = RADIUS
  const active = useStore((s) => {
    // The Space strip follows the gesture immediately. Native views follow confirmed selection.
    const win = s.app?.windows[s.windowId]
    const id = win?.activeTabBySpace[win.activeSpaceId]
    return id ? (s.app?.tabs[id] ?? null) : null
  })
  const split = useStore((s) => (active?.splitId ? (s.app?.splits[active.splitId] ?? null) : null))
  const paneTabs = useStore(useShallow((s) => (split ? split.tabIds.map((id) => s.app?.tabs[id]).filter((t): t is Tab => !!t) : active ? [active] : [])))
  const winFocused = useStore((s) => s.app?.windows[s.windowId]?.focusedTabId ?? null)
  const sidebarPosition = useStore((s) => s.app?.settings.sidebarPosition)
  const dragging = useLayout((s) => s.dragging)
  const onboarded = useStore((s) => s.app?.settings.onboarded ?? true)
  const drafting = useStore((s) => !!s.app?.spaces.find((sp) => sp.draft && sp.id === s.app?.windows[s.windowId]?.activeSpaceId))
  const containerRef = useRef<HTMLDivElement>(null)
  const slotRefs = useRef(new Map<string, HTMLDivElement>())
  const focusedId = split ? (winFocused && split.tabIds.includes(winFocused) ? winFocused : split.tabIds[0]) : (active?.id ?? null)
  const focusedTab = paneTabs.find((t) => t.id === focusedId) ?? null
  const dev = useDevMode(focusedTab)

  // A layout effect, declared before the one that reports: the first commit then reports real slots at once, instead of waiting for the ResizeObserver's first frame.
  useLayoutEffect(
    () =>
      registerSlotCollector((): ContentSlot[] => {
        const out: ContentSlot[] = []
        const { app, windowId } = useStore.getState()
        if (app && !app.settings.onboarded && app.windows[windowId]?.kind === 'main') return out
        const tabs = app?.tabs
        for (const [tabId, el] of slotRefs.current) {
          const t = tabs?.[tabId]
          if (!t || t.crashed || t.failure) continue
          const r = el.getBoundingClientRect()
          if (r.width < 2 || r.height < 2) continue
          out.push({
            tabId,
            rect: { x: r.x, y: r.y, width: r.width, height: r.height },
            radius: radiusRef.current
          })
        }
        return out
      }),
    []
  )

  const paneKey = paneTabs.map((t) => `${t.id}:${t.crashed || t.failure ? 1 : 0}`).join(',')
  useLayoutEffect(() => {
    // Changing sidebar sides moves the panes without triggering ResizeObserver.
    reportSlots()
  }, [active?.id, paneKey, split?.id, split?.direction, dev, RADIUS, onboarded, drafting, sidebarPosition])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver(() => reportSlots())
    ro.observe(el)
    const onResize = (): void => reportSlots()
    window.addEventListener('resize', onResize)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [])

  const splitShown = !!split && paneTabs.length > 1

  return (
    <div className="oa-round flex h-full w-full flex-col" style={{ borderRadius: RADIUS }}>
      {dev && focusedTab && <DevToolbar tab={focusedTab} />}
      <div ref={containerRef} className="relative min-h-0 w-full flex-1">
        {!active && !drafting && <EmptyState />}
        {splitShown ? (
          <SplitLayout split={split} tabs={paneTabs} focusedId={focusedId} slotRefs={slotRefs} />
        ) : (
          active && (
            <div
              ref={(el) => {
                slotRefs.current.clear()
                if (el) slotRefs.current.set(active.id, el)
              }}
              data-slot={active.id}
              className="absolute inset-0"
              style={{ borderRadius: RADIUS }}
            >
              <PaneSurface tab={active} split={false} />
            </div>
          )
        )}
        {dragging && active && (
          <>
            <DropZone id="split:left" label="Split Left" style={{ left: 0, top: 0, width: '30%', height: '100%' }} />
            <DropZone id="split:right" label="Split Right" style={{ right: 0, top: 0, width: '30%', height: '100%' }} />
            <DropZone id="split:top" label="Split Top" style={{ left: '30%', top: 0, width: '40%', height: '30%' }} />
            <DropZone id="split:bottom" label="Split Bottom" style={{ left: '30%', bottom: 0, width: '40%', height: '30%' }} />
          </>
        )}
      </div>
    </div>
  )
}
