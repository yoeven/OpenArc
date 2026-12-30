import { useEffect, useRef } from 'react'
import { invoke } from '../lib/api'
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, useLayout } from '../lib/layout'
import { useStore } from '../lib/store'

const HANDLE_WIDTH = 8

/**
 * Drag handle on the sidebar's inner edge. Docked, it sits inside the sidebar's padding because the page view
 * covers everything past the edge; floating, it straddles the edge inside the overlay's shadow margin.
 */
export function SidebarResizer({ right, width, floating = false, inset = 0 }: { right: boolean; width: number; floating?: boolean; inset?: number }): React.JSX.Element {
  const cancelDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelDrag.current?.(), [])

  const startDrag = (e: React.PointerEvent): void => {
    if (e.button !== 0 || cancelDrag.current) return
    e.preventDefault()
    e.stopPropagation()
    // The right-side overlay moves its origin when it expands to cover the window.
    const startX = e.screenX
    const pointer = e.pointerId
    const startW = width
    let latest = startW
    const cursor = document.body.style.cursor
    document.body.style.cursor = 'col-resize'
    // The hover sidebar's overlay is only as wide as the sidebar until the drag ends.
    if (floating) invoke('sidebar.resizing', { active: true })
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointer) return
      latest = Math.round(Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, startW + (right ? startX - ev.screenX : ev.screenX - startX))))
      useLayout.setState({ resizeWidth: latest })
    }
    const finish = async (commit: boolean): Promise<void> => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', abort)
      document.body.style.cursor = cursor
      cancelDrag.current = null
      try {
        if (commit) {
          await invoke('sidebar.setWidth', { width: latest })
          // The reply arrives before the patch that carries the new width.
          useStore.setState(s => s.app ? { app: { ...s.app, settings: { ...s.app.settings, sidebarWidth: latest } } } : s)
        }
      } finally {
        if (!cancelDrag.current) {
          useLayout.setState({ resizeWidth: null })
          if (floating) invoke('sidebar.resizing', { active: false })
        }
      }
    }
    const abort = (): void => void finish(false)
    const cancel = (ev: PointerEvent): void => { if (ev.pointerId === pointer) abort() }
    const up = (ev: PointerEvent): void => { if (ev.pointerId === pointer) void finish(true) }
    cancelDrag.current = abort
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', abort)
  }
  const offset = width + inset - (floating ? HANDLE_WIDTH / 2 : HANDLE_WIDTH)
  return (
    <div
      className="no-drag absolute top-0 z-10 h-full"
      style={{ [right ? 'right' : 'left']: offset, width: HANDLE_WIDTH, cursor: 'col-resize' }}
      onPointerDown={startDrag}
      onDoubleClick={() => invoke('sidebar.setWidth', { width: 242 })}
    />
  )
}
