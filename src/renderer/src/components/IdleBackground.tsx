import { useStore } from '../lib/store'

/** Arc dims an inactive window to a flat colour, at the moment macOS stops blending the desktop into it. */
export function IdleBackground(): React.JSX.Element {
  const focused = useStore((s) => s.focused)
  return <div className="pointer-events-none absolute inset-0 transition-opacity duration-200" style={{ background: 'var(--oa-idle-bg)', opacity: focused ? 0 : 1 }} />
}
