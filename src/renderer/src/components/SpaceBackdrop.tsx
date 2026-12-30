import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { resolveTheme, type ResolvedTheme } from '@shared/theme'
import { spaceProgress, type SpaceFade } from '../lib/layout'
import { useStore } from '../lib/store'
import { IdleBackground } from './IdleBackground'

const subscribe = (change: () => void) => spaceProgress.on('change', change)
const layerCount = (): number => {
  const p = spaceProgress.get()
  if (typeof p === 'number') return 2
  return Math.max(2, Math.ceil(Math.max(p.from, p.to)) - Math.floor(Math.min(p.from, p.to)) + 1)
}

const opacityAt = (position: number, index: number): number => Math.max(0, 1 - Math.abs(position - index))

function animateTint(layer: HTMLElement, index: number, { from, to, timing, slide }: SpaceFade): Animation {
  // Only the two themes on either side of the moving strip contribute. Offsets
  // are in strip coordinates so the same easing works in either direction.
  const frames: Keyframe[] = [{ offset: 0, opacity: opacityAt(from, index) }]
  const step = Math.sign(to - from)
  for (const point of [index - step, index, index + step]) {
    const offset = (point - from) / (to - from)
    if (offset > 0 && offset < 1) frames.push({ offset, opacity: opacityAt(point, index) })
  }
  frames.push({ offset: 1, opacity: opacityAt(to, index) })
  const animation = layer.animate(frames, timing)
  if (slide.startTime !== null) animation.startTime = slide.startTime
  return animation
}

/** Blend in an isolated group. Normal alpha compositing of two half-visible
 * tints leaks extra desktop through the middle of every swipe. */
export function SpaceBackdrop({ floating = false }: { floating?: boolean }): React.JSX.Element {
  const spaces = useStore(s => s.app?.windows[s.windowId]?.kind === 'main' ? s.app.spaces : undefined)
  const systemDark = useStore(s => s.systemDark)
  const preview = useStore(s => s.themePreview)
  const count = useSyncExternalStore(subscribe, layerCount)
  const layers = useRef<HTMLDivElement>(null)
  const running = useRef<{ fade: SpaceFade; animations: Animation[] } | null>(null)

  useLayoutEffect(() => {
    const group = layers.current
    if (!group || !spaces?.length) return
    const cache = new Map<number, ResolvedTheme>()
    const last: number[] = []
    const paint = (progress: number | SpaceFade): void => {
      const fade = typeof progress === 'number' ? null : progress
      if (running.current && running.current.fade !== fade) {
        for (const animation of running.current.animations) animation.cancel()
        running.current = null
      }
      // A long jump temporarily mounts the crossed themes before the first paint.
      if (layerCount() > group.childElementCount) return
      const p = Math.min(spaces.length - 1, Math.max(0, typeof progress === 'number' ? progress : progress.to))
      const start = Math.floor(Math.min(p, fade?.from ?? p))
      // Theme edits repaint the layers without restarting an in-flight slide.
      const next = fade && !running.current ? { fade, animations: [] as Animation[] } : null
      if (next) running.current = next
      // Even and odd indices keep their layers when the finger crosses a boundary.
      for (let slot = 0; slot < group.childElementCount; slot++) {
        const layer = group.children[slot] as HTMLElement
        const index = slot >= 2 ? start + slot : start % 2 === slot ? start : start + 1
        const weight = opacityAt(p, index)
        layer.style.opacity = String(weight)
        if (next) next.animations.push(animateTint(layer, index, next.fade))
        if ((!weight && !fade) || index >= spaces.length || last[slot] === index) continue
        last[slot] = index
        let theme = cache.get(index)
        if (!theme) {
          const space = spaces[index]
          theme = resolveTheme((preview?.spaceId === space.id && preview.theme) || space.theme, systemDark)
          cache.set(index, theme)
        }
        layer.style.background = floating ? theme.background : theme.windowBackground
        layer.style.setProperty('--oa-idle-bg', theme.idleBackground ?? 'transparent')
        layer.style.setProperty('--oa-grain', String(theme.grain))
      }
    }
    paint(spaceProgress.get())
    return spaceProgress.on('change', paint)
  }, [spaces, systemDark, preview, floating, count])

  if (!spaces?.length) return (
    <div className="pointer-events-none absolute inset-0" style={{ background: floating ? 'var(--oa-bg)' : 'var(--oa-window-bg)' }}>
      {!floating && <IdleBackground />}
    </div>
  )
  return (
    <div ref={layers} data-space-backdrop className="pointer-events-none absolute inset-0 isolate" aria-hidden>
      {Array.from({ length: count }, (_, slot) => (
        <div key={slot} className="absolute inset-0" style={{ mixBlendMode: 'plus-lighter' }}>
          {!floating && <IdleBackground />}
          <div className="oa-grain" />
        </div>
      ))}
    </div>
  )
}
