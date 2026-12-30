import { sidebarHidden } from '@shared/sidebar'
import { create } from 'zustand'
import { motionValue } from 'motion/react'
import type { ContentSlot, WindowKind } from '@shared/types'
import { invoke, on } from './api'
import { activeSpaceIdOf, confirmSpace, useStore } from './store'

interface LayoutStore {
  /** Page snapshots shown while live views are hidden for an animation. */
  shots: Record<string, string> | null
  /** CSS size of each page when it was captured; snapshots render 1:1 so they slide, never scale. */
  shotSizes: Record<string, { width: number; height: number }>
  animating: boolean
  dragging: boolean
  /** Sidebar width while its edge is being dragged; saved to settings on release. */
  resizeWidth: number | null
}

export const useLayout = create<LayoutStore>(() => ({ shots: null, shotSizes: {}, animating: false, dragging: false, resizeWidth: null }))

/** macOS window corner radius: Tahoe (26) rounds windows more than earlier versions. */
const WINDOW_RADIUS = (window.openarc?.macVersion ?? 0) >= 26 ? 16 : 10

/** Gap between the window edge and the page card, sidebar shown or hidden (tuned live with the user). */
export function pageGap(collapsed: boolean, fullscreen: boolean, gap = 7): number {
  return collapsed && fullscreen ? 0 : gap
}

/** The page card's corner radius; smaller on older macOS, whose window corners are tighter. */
export function pageRadius(collapsed: boolean, fullscreen: boolean, _gap = 7, radius?: number): number {
  if (collapsed && fullscreen) return 0
  return radius ?? (WINDOW_RADIUS >= 16 ? 10 : 8)
}

export function usePageRadius(): number {
  const collapsed = useStore((s) => sidebarHidden(s.app?.windows[s.windowId]))
  const fullscreen = useStore((s) => s.fullscreen)
  const gap = useStore((s) => s.app?.settings.frameGap)
  const radius = useStore((s) => s.app?.settings.frameRadius)
  return pageRadius(collapsed, fullscreen, gap, radius)
}

/** Around the unpinned sidebar, over a page and in a blank Space alike. Dark Spaces recorded 25 to 28% white. Light ones are unmeasured. */
export function sidebarOutline(kind?: WindowKind): string {
  return kind === 'incognito' ? '#56585a' : 'rgb(255 255 255 / 27%)'
}

export const SIDEBAR_MIN_WIDTH = 180
export const SIDEBAR_MAX_WIDTH = 420

export function useSidebarWidth(): number {
  const saved = useStore((s) => s.app?.settings.sidebarWidth ?? 242)
  return useLayout((s) => s.resizeWidth) ?? saved
}

/** A live finger position or the Space strip's animation timeline. */
export type SpaceFade = { from: number; to: number; timing: KeyframeAnimationOptions; slide: Animation; offsetPercent: () => number }
export const spaceProgress = motionValue<number | SpaceFade>(0)

export function switchSpace(spaceId: string, swipeRemaining?: number): void {
  const s = useStore.getState()
  const win = s.app?.windows[s.windowId]
  const active = activeSpaceIdOf(s)
  if (!s.app || !win || active === spaceId) return
  // Sample the visible strip before optimistic selection starts the next slide.
  let slideRemaining = swipeRemaining
  const progress = spaceProgress.get()
  const moving = typeof progress !== 'number' || s.app.spaces[progress]?.id !== active
  if (win.sidebarCollapsed && slideRemaining === undefined && moving) {
    // An unpainted floating list has a numeric origin but no animation yet.
    const target = s.app.spaces.findIndex(space => space.id === spaceId)
    const offset = typeof progress === 'number' ? -progress * 100 : progress.offsetPercent()
    if (target >= 0) slideRemaining = offset + target * 100
  }
  const request = { spaceId }
  useStore.setState({ spaceOverride: request })
  invoke('space.activate', { spaceId, source: swipeRemaining === undefined ? 'sidebar' : 'swipe', slideRemaining }).then(
    revision => confirmSpace(request, revision),
    () => confirmSpace(request, null)
  )
}

let collect: (() => ContentSlot[]) | null = null
let lastSent = ''
let marked = false

export function registerSlotCollector(fn: () => ContentSlot[]): () => void {
  collect = fn
  const off = on('layoutRequested', () => reportSlots(true))
  return () => {
    off()
    if (collect === fn) collect = null
  }
}

function currentSlots(): ContentSlot[] {
  return collect?.() ?? []
}

export function reportSlots(force = false): void {
  const { animating, dragging } = useLayout.getState()
  if (animating || dragging) return
  const slots = currentSlots()
  const sig = JSON.stringify(slots)
  if (!force && sig === lastSent) return
  lastSent = sig
  if (slots.length && !marked) {
    marked = true
    performance.mark('oa:slots')
  }
  invoke('layout.slots', { slots })
}

// Neither decoding a page still nor a suspended compositor should block the layout queue.
const frame = (): Promise<void> => new Promise(resolve => {
  const id = requestAnimationFrame(() => {
    clearTimeout(timer)
    resolve()
  })
  const timer = setTimeout(() => {
    cancelAnimationFrame(id)
    resolve()
  }, 100)
})

async function showSnapshots(hold = false): Promise<boolean> {
  const sizes = Object.fromEntries(currentSlots().map((s) => [s.tabId, { width: s.rect.width, height: s.rect.height }]))
  const shots = await invoke('layout.freeze', { hold })
  if (!shots) return false
  const map = Object.fromEntries(shots.filter((s) => s.dataUrl).map((s) => [s.tabId, s.dataUrl]))
  useLayout.setState({ shots: map, shotSizes: sizes, animating: true })
  const ready = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), hold ? 400 : 150)
    const images = Object.values(map).map(src => {
      const img = new Image()
      img.src = src
      return img.decode()
    })
    Promise.all(images).then(() => resolve(true), () => resolve(false)).finally(() => clearTimeout(timer))
  })
  if (!ready) {
    await restoreLive()
    return false
  }
  await frame()
  await invoke('layout.hideViews')
  return true
}

async function restoreLive(): Promise<void> {
  try {
    await frame()
    const slots = currentSlots()
    await invoke('layout.unfreeze', { slots })
    lastSent = JSON.stringify(slots)
  } finally {
    const { shots } = useLayout.getState()
    useLayout.setState({ animating: false })
    // Leave the still for the compositor without blocking a subsequent gesture.
    setTimeout(() => {
      if (useLayout.getState().shots === shots) useLayout.setState({ shots: null, shotSizes: {} })
    }, 40)
    reportSlots()
  }
}

// The main window owns one freeze at a time, including while capturePage is pending.
let pending = Promise.resolve()
function schedule(task: () => Promise<void>): Promise<void> {
  const done = pending.then(task)
  pending = done.catch(() => undefined)
  return done
}

type Change = () => void | Promise<void>
let batch: { changes: Change[]; duration: number; wake?: () => void; done: Promise<void> } | null = null

/** Opening Library with the sidebar collapsed issues two changes during the same capture. */
export function animateLayout(change: Change, durationMs: number): Promise<void> {
  if (batch) {
    batch.changes.push(change)
    batch.duration = Math.max(batch.duration, durationMs)
    batch.wake?.()
    return batch.done
  }
  const changes = [change]
  const done = schedule(async () => {
    try {
      const froze = !useLayout.getState().dragging && !matchMedia('(prefers-reduced-motion: reduce)').matches && await showSnapshots()
      // Retarget the current animation on a second press, reusing the same page images.
      const current = batch!
      do {
        for (const apply of changes.splice(0)) await apply()
        if (froze && !changes.length) await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, current.duration)
          current.wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      } while (changes.length)
    } finally {
      if (batch?.changes === changes) batch = null
      const { animating, dragging } = useLayout.getState()
      if (animating && !dragging) await restoreLive()
    }
  })
  batch = { changes, duration: durationMs, done }
  return done
}

let dragRequested = false

/** Hides live views while a tab is dragged so the drag image and split drop zones stay visible. */
export function beginDragFreeze(): Promise<void> {
  dragRequested = true
  return schedule(async () => {
    if (!dragRequested || useLayout.getState().dragging) return
    try {
      if (await showSnapshots(true)) useLayout.setState({ dragging: true })
    } catch (error) {
      await restoreLive()
      throw error
    }
  })
}

export function endDragFreeze(): Promise<void> {
  dragRequested = false
  return schedule(async () => {
    if (!useLayout.getState().dragging) return
    useLayout.setState({ dragging: false })
    await restoreLive()
  })
}

/** True while a sidebar drag is in progress; rows ignore the pointer-up that ends a drag. */
export const dragFlag = { active: false }
