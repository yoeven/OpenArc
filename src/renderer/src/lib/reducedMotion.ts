import { useSyncExternalStore } from 'react'

// Motion's hook snapshots the preference at mount. The sidebar can stay mounted for days.
const query = matchMedia('(prefers-reduced-motion: reduce)')
export const prefersReducedMotion = (): boolean => query.matches
export const onReducedMotionChange = (notify: () => void): (() => void) => {
  query.addEventListener('change', notify)
  return () => query.removeEventListener('change', notify)
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(onReducedMotionChange, prefersReducedMotion)
}
