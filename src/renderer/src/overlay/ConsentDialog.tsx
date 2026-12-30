import { useLayoutEffect, useRef } from 'react'
import { motion, useIsPresent, type HTMLMotionProps } from 'motion/react'

/** Focus the question unless the picker has its own initial control. Only native clicks grant consent. */
export function ConsentDialog({ className, onKeyDown, ...props }: HTMLMotionProps<'div'>): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const present = useIsPresent()
  useLayoutEffect(() => {
    const panel = ref.current
    if (present && panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true })
  }, [present, props['aria-busy']])

  return (
    <motion.div
      role="dialog"
      aria-modal="true"
      {...props}
      ref={ref}
      inert={!present}
      tabIndex={-1}
      className={className + ' outline-none'}
      onKeyDownCapture={e => {
        // Holding Enter or confirming IME input must never accept the next queued request.
        if ((e.repeat || e.nativeEvent.isComposing || e.keyCode === 229) && ['Enter', ' ', 'Escape'].includes(e.key)) {
          e.preventDefault()
          e.stopPropagation()
        }
      }}
      onKeyDown={e => {
        onKeyDown?.(e)
        if (e.defaultPrevented || e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return
        const controls = [...e.currentTarget.querySelectorAll<HTMLElement>(':is(button,input):enabled:not([tabindex="-1"])')]
        const index = controls.indexOf(document.activeElement as HTMLElement)
        e.preventDefault()
        if (!controls.length) return e.currentTarget.focus()
        const next = index < 0 ? (e.shiftKey ? controls.length - 1 : 0) : (index + (e.shiftKey ? -1 : 1) + controls.length) % controls.length
        controls[next].focus()
      }}
    />
  )
}
