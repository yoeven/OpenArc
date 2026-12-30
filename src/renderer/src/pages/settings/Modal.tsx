import { useLayoutEffect, useRef } from 'react'

interface ModalProps {
  title: string
  onClose: () => void
  children: React.ReactNode
  className: string
  style: React.CSSProperties
}

/** Use the top layer so scrolling a short sheet and tabbing between controls cannot reach the page behind it. */
export function Modal({ title, onClose, children, className, style }: ModalProps): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.setAttribute('closedby', 'any')
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className={`no-drag fixed overscroll-contain border-0 [overflow-wrap:anywhere] ${className}`}
      style={style}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.defaultPrevented) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }}
    >
      {children}
    </dialog>
  )
}
