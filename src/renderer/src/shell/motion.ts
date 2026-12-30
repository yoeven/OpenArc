import { POPOVER_EXIT_MS, popoverExitProgress, SIDEBAR_DOCK_MS, sidebarProgress } from '@shared/motion'
import type { Transition } from 'motion/react'

// Timings measured from the reference recordings (see reference/design-tokens.md).

export const springs = {
  /** Sidebar dock/undock and content resize. */
  sidebar: { duration: SIDEBAR_DOCK_MS / 1000, ease: sidebarProgress } satisfies Transition,
  /** Space swipe release. */
  space: { type: 'spring', stiffness: 300, damping: 32, mass: 1 } satisfies Transition,
  download: { type: 'spring', stiffness: 420, damping: 34, mass: 0.9 } satisfies Transition,
  /** Fit to ArcMod's permission card at 80, 129, 203 and 305 ms from the site request. */
  permission: { type: 'spring', stiffness: 404, damping: 32, mass: 1, restDelta: 0.001, restSpeed: 0.01 } satisfies Transition,
  /** List reorder / insert. */
  list: { type: 'spring', stiffness: 600, damping: 45 } satisfies Transition
}

export const eases = {
  commandClose: { duration: 0.08, ease: 'easeIn' } satisfies Transition,
  popover: { duration: 0.14, ease: [0.2, 0.8, 0.2, 1] } satisfies Transition,
  popoverExit: { duration: POPOVER_EXIT_MS / 1000, ease: popoverExitProgress } satisfies Transition,
  archive: { duration: 0.22, ease: [0.4, 0, 0.2, 1] } satisfies Transition,
  fade: { duration: 0.15, ease: 'easeOut' } satisfies Transition
}

/** Duration the shell waits before swapping page snapshots back to live views. */
export const SIDEBAR_ANIMATION_MS = SIDEBAR_DOCK_MS + 5
