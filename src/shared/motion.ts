// Normalised scale sampled at 60 Hz. The preview and its controls move together.
export const PEEK_IN = [0.5, 0.52, 0.567, 0.662, 0.751, 0.825, 0.882, 0.925, 0.954, 0.974, 0.988, 0.995, 0.999, 1.001, 1.002, 1.002, 1.001, 1.001, 1]
export const PEEK_OUT = [1, 0.97, 0.882, 0.782, 0.688, 0.613, 0.556, 0.528, 0.513, 0.505, 0.5, 0.5, 0.5]
export const PEEK_EXIT_MS = (PEEK_OUT.length - 1) * 1000 / 60
export const PEEK_RADIUS = 8

// Arc on Default, 17 Dec. The 218 pt page edge moved 52, 93, 128, 157 … pt
// on consecutive display frames. Interpolate between samples on faster displays.
const DOCK = [0, 52, 93, 128, 157, 178, 194, 205, 212, 217, 218]
export const SIDEBAR_DOCK_MS = 90
const follow = (samples: number[]) => (progress: number): number => {
  const at = Math.max(0, Math.min(1, progress)) * (samples.length - 1)
  const i = Math.min(Math.floor(at), samples.length - 2)
  return (samples[i] + (samples[i + 1] - samples[i]) * (at - i)) / samples[samples.length - 1]
}
export const sidebarProgress = follow(DOCK)

// Stock Arc, 22 Oct 2026 recording 12.00.14 PM at 13.65 and 23.63 s. Travel of the 246 pt
// hover sidebar's inner edge in half points at 60 Hz, starting with its shadow past the window edge.
const REVEAL = [0, 132, 258, 364, 438, 485, 510, 522, 526, 526, 524, 522, 522, 520, 519, 518]
const CONCEAL = [0, 38, 155, 279, 380, 451, 493, 518]
export const SIDEBAR_REVEAL_IN_MS = (REVEAL.length - 1) * 1000 / 60
export const SIDEBAR_REVEAL_OUT_MS = (CONCEAL.length - 1) * 1000 / 60
export const revealProgress = follow(REVEAL)
export const concealProgress = follow(CONCEAL)
const linear = (samples: number[]): string => `linear(${samples.map(v => v / samples[samples.length - 1]).join(',')})`
export const REVEAL_EASING = linear(REVEAL)
export const CONCEAL_EASING = linear(CONCEAL)

// Site Controls shrinking back into its pointer, same recording at 23.1 s. Its opacity follows the scale.
const POPOVER_EXIT = [0, 0.076, 0.177, 0.298, 0.39, 0.475, 0.583, 0.676, 0.758, 0.822, 0.873, 0.915, 1]
export const POPOVER_EXIT_MS = (POPOVER_EXIT.length - 1) * 1000 / 60
export const popoverExitProgress = follow(POPOVER_EXIT)
