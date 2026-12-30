import type { EventMap } from '@shared/actions'
import { invoke, on } from '../lib/api'
import { spaceProgress } from '../lib/layout'
import { useStore } from '../lib/store'

const SWIPE_COMMIT = 16
const WHEEL_IDLE = 250
const MOMENTUM_IDLE = 1000

type SidebarRelease = Extract<EventMap['sidebarPhase'], object>
let pendingRelease: SidebarRelease | undefined

// A shortcut originates in main, outside the renderer that owns the moving strip.
// The sample and window patch travel independently and may arrive in either order.
let handoff: { revision: number; position?: number; fallback?: number; resume?: (position: number) => void } | undefined
on('sidebarMeasure', ({ revision, read, fallback }) => {
  handoff = undefined
  if (!read) {
    handoff = { revision, fallback }
    return
  }
  const { app, windowId } = useStore.getState()
  if ((app?.windows[windowId]?.spaceRevision ?? 0) + 1 !== revision) return
  const progress = spaceProgress.get()
  const position = typeof progress === 'number' ? progress : -progress.offsetPercent() / 100
  void invoke('sidebar.slidePosition', { revision, position })
})

on('sidebarSlide', ({ revision, position }) => {
  if (handoff?.revision !== revision || handoff.position !== undefined) return
  handoff.position = position
  handoff.resume?.(position)
})

export function sidebarHandoff(revision?: number) {
  return handoff && handoff.revision === revision ? handoff : undefined
}

export function takeSidebarRelease(spaceId?: string): SidebarRelease | undefined {
  const pending = pendingRelease
  pendingRelease = undefined
  return pending && pending.spaceId === spaceId ? pending : undefined
}

// Library and Sidebar overlap during their exit animations. The touch belongs to
// this renderer, even when its first wheel target has already unmounted.
function createGesture() {
  let releasePull: (() => void) | undefined
  let dx = 0
  let dy = 0
  let tracking = false
  let locked = false
  let touching = false
  let momentum = false
  let blurred = false
  let lastActivity = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const activityGap = (): number => {
    const now = performance.now()
    const gap = now - lastActivity
    lastActivity = now
    return gap
  }

  const reset = (): void => {
    clearTimeout(timer)
    if (tracking && !locked) releasePull?.()
    releasePull = undefined
    dx = dy = 0
    tracking = locked = false
  }

  const end = (withMomentum = false): void => {
    touching = false
    momentum = withMomentum
    reset()
    // A relayed wheel can arrive just after a lift, loss of focus or momentum-end.
    locked = true
    if (!momentum) timer = setTimeout(reset, WHEEL_IDLE)
  }

  on('sidebarPhase', phase => {
    if (typeof phase === 'object' && phase.source === 'sidebar') {
      pendingRelease = phase
      return
    }
    const gap = activityGap()
    if (phase === 'commit' || typeof phase === 'object') {
      pendingRelease = phase === 'commit' ? undefined : phase
      locked = true
      if (!touching && !momentum) {
        clearTimeout(timer)
        timer = setTimeout(reset, WHEEL_IDLE)
      }
      return
    }
    if (phase === 'begin') {
      // MayBegin and Began can describe one touch. A new begin after quiet
      // recovers a lost end without timing out fingers held on the trackpad.
      if (!touching || gap >= WHEEL_IDLE) {
        pendingRelease = undefined
        reset()
      }
      touching = true
      momentum = false
      return
    }
    end(phase === 'momentum-begin')
  })

  on('windowFocus', focused => {
    // A phase queued during blur can lose its matching end to a popup.
    if (!focused || (blurred && (touching || momentum))) end()
    blurred = !focused
  })

  return (event: WheelEvent, pull: (dx: number) => void, release: () => void, commit: (direction: 1 | -1) => void): void => {
    if (event.ctrlKey || event.metaKey) return
    const gap = activityGap()
    if (momentum) {
      // A missing momentum-end must not block a mouse without native phases.
      if (gap < MOMENTUM_IDLE) return
      momentum = false
      reset()
    }
    if (!touching) {
      clearTimeout(timer)
      timer = setTimeout(reset, WHEEL_IDLE)
    }
    if (locked) return
    dx += event.deltaX
    dy += event.deltaY
    if (!tracking && Math.abs(dx) + Math.abs(dy) < 4) return
    // The first few horizontal pixels can be jitter at the start of a vertical scroll.
    if (dy !== 0 && Math.abs(dx) <= Math.abs(dy) * 1.15) {
      releasePull?.()
      releasePull = undefined
      tracking = false
      locked = true
      return
    }
    tracking = true
    releasePull = release
    pull(dx)
    if (Math.abs(dx) < SWIPE_COMMIT) return
    locked = true
    releasePull = undefined
    commit(dx > 0 ? 1 : -1)
  }
}

let gesture: ReturnType<typeof createGesture> | undefined

export function watchSidebarSwipe(el: HTMLElement, pull: (dx: number) => void, release: () => void, commit: (direction: 1 | -1) => void): () => void {
  const handle = gesture ??= createGesture()
  const wheel = (event: WheelEvent): void => handle(event, pull, release, commit)
  el.addEventListener('wheel', wheel, { passive: true })
  return () => el.removeEventListener('wheel', wheel)
}
