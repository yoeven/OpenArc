import { ipcRenderer } from 'electron'
import { tabInit } from './tabInit'

/** Horizontal pull (px) needed before releasing navigates, like Chrome/Arc's history swipe. */
const DEFAULT_THRESHOLD = 260
const MIN_DIRECTION_DELTA = 3
/** Fallback idle timeout for non-trackpad scroll wheels (or momentum without an end event). */
const IDLE_MS = 110
/** Brief window after fingers lift to let a fast flick's momentum begin before cancelling. */
const MOMENTUM_GRACE_MS = 45
/** After a swipe ends, the rest of its momentum is ignored until scrolling has been quiet this long. */
const COOLDOWN_MS = 260

type ScrollPhase = 'begin' | 'end' | 'cancel' | 'momentum-begin' | 'momentum-end'

/**
 * Chrome's two-finger history swipe, which Electron leaves out on macOS: horizontal trackpad scrolling that
 * the page can't use pulls an arrow in from the edge; releasing past the threshold goes back or forward.
 * macOS trackpad touch phases (from native/windows.m) keep the gesture alive while fingers pause/hold halfway,
 * and trigger or cancel the moment fingers lift. Also maps the mouse's side buttons to back/forward.
 */
export function provideSwipeNavigation(): void {
  window.addEventListener(
    'mouseup',
    (e) => {
      if (!e.isTrusted) return
      if (e.button === 3) ipcRenderer.send('swipe-nav', { progress: 1.25, done: true })
      else if (e.button === 4) ipcRenderer.send('swipe-nav', { progress: -1.25, done: true })
    },
    true
  )

  // Compositor scrolling can reach the edge before the passive wheel listener sees the first tick.
  const scrolled = new WeakMap<EventTarget, number>()
  const pendingEdge = new WeakMap<EventTarget, number>()
  document.addEventListener('scroll', event => {
    if (!event.target || !event.isTrusted) return
    const now = performance.now()
    scrolled.set(event.target, now)
    // The corresponding scroll event can also arrive *after* the last wheel.
    const pending = pendingEdge.get(event.target)
    if (pending === undefined) return
    pendingEdge.delete(event.target)
    if (now - pending > IDLE_MS) return
    if (process.isMainFrame) wheel(0, 0, undefined, true)
    else ipcRenderer.send('swipe-frame-wheel', 0, 0, true)
  }, { capture: true, passive: true })

  const recentlyScrolled = (el: EventTarget): boolean => {
    const moved = scrolled.get(el)
    return moved !== undefined && performance.now() - moved < IDLE_MS
  }

  // Listen in the bubble phase in both cases. A canvas or editor can consume a wheel
  // at the target without moving a scroll container, including inside an iframe.
  // A single accumulator in the top frame owns the native touch phases.
  if (!process.isMainFrame) {
    window.addEventListener(
      'wheel',
      (e) => {
        if (!e.isTrusted || e.ctrlKey || e.deltaMode !== 0) return
        ipcRenderer.send('swipe-frame-wheel', e.deltaX, e.deltaY, e.defaultPrevented || pageCanScroll(e))
      },
      { passive: true }
    )
    return
  }
  const THRESHOLD = tabInit().swipeThreshold || DEFAULT_THRESHOLD
  let state: 'idle' | 'tracking' | 'scrolling' | 'cooldown' = 'idle'
  let dir: 1 | -1 | 0 = 0
  let dx = 0
  let dy = 0
  let peak = 0
  let falling = 0
  let lastEvent = 0
  let touchActive = false
  let momentumActive = false
  let idle: ReturnType<typeof setTimeout> | null = null
  let endWait: ReturnType<typeof setTimeout> | null = null
  let frame = 0

  const clearTimers = (): void => {
    if (idle) clearTimeout(idle)
    idle = null
    if (endWait) clearTimeout(endWait)
    endWait = null
  }

  const progress = (): number => (dir ? dir * Math.max(0, Math.min(1.25, (-dx * dir) / THRESHOLD)) : 0)

  // One update per frame at most: wheel events arrive faster than the arrow can usefully move.
  const update = (): void => {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      if (state === 'tracking') ipcRenderer.send('swipe-nav', { progress: progress(), done: false })
    })
  }

  const finish = (abort = false): void => {
    if (state !== 'tracking') return
    clearTimers()
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    ipcRenderer.send('swipe-nav', { progress: abort ? 0 : progress(), done: true })
    state = 'cooldown'
    dir = 0
    dx = dy = 0
    peak = 0
    falling = 0
    // Leave cooldown once momentum ends or goes quiet.
    if (!momentumActive) idle = setTimeout(() => (state = 'idle'), COOLDOWN_MS)
  }

  const armIdle = (): void => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(
      () => {
        idle = null
        if (state === 'tracking') finish()
        else state = 'idle'
      },
      state === 'tracking' ? IDLE_MS : COOLDOWN_MS
    )
  }

  ipcRenderer.on('swipe-phase', (_event, phase: ScrollPhase) => {
    if (phase === 'begin') {
      // MayBegin and Began are both reported as begin. Only reset on a new touch.
      if (touchActive) return
      if (state === 'tracking' && (endWait || momentumActive)) finish(true)
      touchActive = true
      momentumActive = false
      clearTimers()
      // A new two-finger touch breaks out of post-swipe momentum cooldown immediately.
      if (state === 'cooldown' || state === 'scrolling') state = 'idle'
      return
    }
    if (phase === 'end') {
      touchActive = false
      if (state === 'scrolling') return armIdle()
      if (state !== 'tracking') return
      clearTimers()
      // Past threshold when fingers lift: navigate right away. Otherwise wait briefly in case
      // a brisk flick's momentum is about to start; a slow lift / hold-then-lift cancels cleanly.
      if (Math.abs(dx) >= THRESHOLD) return finish()
      endWait = setTimeout(() => {
        endWait = null
        if (state === 'tracking' && !touchActive && !momentumActive) finish()
      }, MOMENTUM_GRACE_MS)
      return
    }
    if (phase === 'cancel') {
      touchActive = false
      momentumActive = false
      clearTimers()
      if (state === 'tracking') finish(true)
      else state = 'idle'
      return
    }
    if (phase === 'momentum-begin') {
      touchActive = false
      momentumActive = true
      if (endWait) {
        clearTimeout(endWait)
        endWait = null
      }
      if (state === 'tracking') armIdle()
      return
    }
    if (phase === 'momentum-end') {
      momentumActive = false
      clearTimers()
      if (state === 'tracking') finish()
      else state = 'idle'
    }
  })

  const cancelOnLoss = (): void => {
    touchActive = false
    momentumActive = false
    clearTimers()
    if (state === 'tracking') finish(true)
    else state = 'idle'
  }
  window.addEventListener('blur', cancelOnLoss)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelOnLoss()
  })

  /** The page's root scrolls sideways unless html or body hides the overflow (common on sites wider than the window). */
  function rootScrollsX(): boolean {
    const hidden = (el: Element | null): boolean => !!el && /(hidden|clip)/.test(getComputedStyle(el).overflowX)
    return !hidden(document.documentElement) && !hidden(document.body)
  }

  /** A scroll container can also explicitly suppress history navigation at its edge. */
  function pageCanScroll(event: WheelEvent): boolean {
    const { deltaX, deltaY } = event
    if (!deltaX || Math.abs(deltaX) < Math.abs(deltaY)) return false
    const root = document.scrollingElement
    for (const el of event.composedPath()) {
      if (!(el instanceof Element)) continue
      const isRoot = el === root || el === document.documentElement
      const style = getComputedStyle(el)
      if (!isRoot && !/^(auto|scroll|overlay)$/.test(style.overflowX)) continue
      if (style.overscrollBehaviorX === 'contain' || style.overscrollBehaviorX === 'none') return true
      if (el.scrollWidth <= el.clientWidth + 1 || (isRoot && !rootScrollsX())) continue
      const target = isRoot ? document : el
      if (recentlyScrolled(target)) return true
      const left = el.scrollLeft + (style.direction === 'rtl' ? el.scrollWidth - el.clientWidth : 0)
      if (deltaX < 0 ? left > 0 : left + el.clientWidth < el.scrollWidth - 1) return true
      pendingEdge.set(target, performance.now())
    }
    return false
  }

  const wheel = (deltaX: number, deltaY: number, event?: WheelEvent, consumed = false): void => {
    const now = performance.now()
    const gap = now - lastEvent
    lastEvent = now
    if (state === 'cooldown' || state === 'scrolling') {
      if (touchActive || momentumActive) return
      if (gap > COOLDOWN_MS) state = 'idle'
      else return armIdle()
    }
    // A vertical scroll can start with a few sideways pixels, including in a child frame.
    // Once it owns the touch, a sideways tail must not navigate.
    const vertical = Math.abs(dy + deltaY) >= MIN_DIRECTION_DELTA && Math.abs(dy + deltaY) > Math.abs(dx + deltaX)
    if (state === 'tracking' && (vertical || consumed || event?.composedPath().some(el => recentlyScrolled(el) && el instanceof Element && el.scrollWidth > el.clientWidth + 1))) {
      finish(true)
      if (touchActive) {
        clearTimers()
        state = 'scrolling'
      }
      return
    }
    if (state === 'idle') {
      // Post-lift momentum alone never starts a new history swipe.
      if (momentumActive) return
      // Once a carousel consumes the gesture, reaching its edge cannot start history navigation.
      if (vertical || consumed || (event && pageCanScroll(event))) {
        state = 'scrolling'
        if (!touchActive) armIdle()
        return
      }
      if (Math.abs(deltaX) < MIN_DIRECTION_DELTA || Math.abs(deltaX) < Math.abs(deltaY) * 2) return
      state = 'tracking'
      dir = deltaX < 0 ? 1 : -1
    }
    // Clamp to the locked swipe direction so pulling back to cancel stops cleanly at 0 without flipping sides.
    dx += deltaX
    dy += deltaY
    if (dir === 1 && dx > 0) dx = 0
    else if (dir === -1 && dx < 0) dx = 0

    if (touchActive) {
      // Fingers are on the trackpad: never time out or auto-finish while holding halfway or past 100%.
      update()
      return
    }
    if (momentumActive) {
      // Fast flick carried by momentum: trigger immediately once it crosses the threshold.
      if (Math.abs(dx) >= THRESHOLD) return finish()
      armIdle()
      update()
      return
    }
    // Fallback for non-trackpad scroll wheels (no native touch phases).
    armIdle()
    const magnitude = Math.abs(deltaX)
    if (magnitude >= peak) {
      peak = magnitude
      falling = 0
    } else if (magnitude < peak * 0.6 && ++falling >= 5 && Math.abs(dx) >= THRESHOLD) {
      return finish()
    }
    update()
  }
  ipcRenderer.on('swipe-frame-wheel', (_e, x: number, y: number, consumed: boolean) => wheel(x, y, undefined, consumed))
  window.addEventListener(
    'wheel',
    (e) => {
      if (e.isTrusted && !e.ctrlKey && e.deltaMode === 0) wheel(e.deltaX, e.deltaY, e, e.defaultPrevented)
    },
    { passive: true }
  )
}
