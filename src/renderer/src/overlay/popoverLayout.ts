import { useMemo } from 'react'
import { useIsPresent } from 'motion/react'
import { useReducedMotion } from '../lib/reducedMotion'
import { eases, springs } from '../shell/motion'
import type { Rect } from '@shared/types'

// The opener lives in another WebContentsView and only sends its bounds when it opens.
// Keep its distance from the nearer edge in CSS, including the first frame of a native resize.
function offset(value: number, length: number, viewport: number, unit: 'vw' | 'vh'): string {
  const position = value > viewport / 2 ? `100${unit} - ${viewport - value}px` : `${value}px`
  return `clamp(0px, ${position}, 100${unit} - ${length}px)`
}

export function usePopoverLayout(source?: Rect) {
  return useMemo(() => {
    if (!source) return null
    const x = offset(source.x, source.width, window.innerWidth, 'vw')
    const y = offset(source.y, source.height, window.innerHeight, 'vh')
    const center = `calc(${x} + ${source.width / 2}px)`
    return {
      y,
      center,
      middle: `calc(${y} + ${source.height / 2}px)`,
      fromBottom: source.y > window.innerHeight * 0.55,
      left: (width: number, align: 'start' | 'center' = 'center') =>
        `clamp(8px, ${align === 'start' ? x : `${center} - ${width / 2}px`}, 100vw - ${width + 8}px)`,
      below: (gap: number) => `calc(${y} + ${source.height + gap}px)`,
      above: (gap: number) => `calc(100vh - ${y} + ${gap}px)`
    }
  }, [source])
}

export function besideSidebar(right: boolean, sidebarWidth: number, width: number) {
  const offset = `clamp(8px, ${sidebarWidth + 12}px, calc(100vw - ${width + 8}px))`
  return right ? { right: offset } : { left: offset }
}

/** With a pointer the card grows out of its tip and shrinks back into it, as recorded for Site Controls and the theme picker. */
export function usePopoverMotion(pointer = false, scale = 0.96) {
  const reduced = useReducedMotion()
  const present = useIsPresent()
  if (pointer && !reduced) return {
    inert: !present,
    initial: { opacity: 0, scale: 0 },
    animate: { opacity: 1, scale: 1, transition: springs.permission },
    exit: { opacity: 0, scale: 0, transition: eases.popoverExit }
  }
  return {
    inert: !present,
    initial: reduced ? false as const : { opacity: 0, scale },
    animate: { opacity: 1, scale: 1, transition: reduced ? { duration: 0 } : eases.popover },
    exit: { opacity: 0, scale: reduced ? 1 : 0.98, transition: reduced ? { duration: 0 } : eases.commandClose }
  }
}
