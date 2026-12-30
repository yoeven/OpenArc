import { app, BaseWindow, WebContentsView, type View } from 'electron'

// Electron invalidates the entire native window. One attached view covers the shell,
// both panes and any overlays, without contacting a renderer or touching detached tabs.
function repaint(view: View): boolean {
  try {
    if (!view.getVisible()) return false
    if (view instanceof WebContentsView) {
      const wc = view.webContents
      if (wc && !wc.isDestroyed() && !wc.isCrashed()) {
        wc.invalidate()
        return true
      }
    }
    return view.children.some(repaint)
  } catch {
    // This view may also be tearing down. Try the next attached sibling.
    return false
  }
}

export function watchGpuRecovery(): void {
  let queued: NodeJS.Immediate | undefined
  let fallback: NodeJS.Timeout | undefined
  const requestPaint = (): void => {
    if (queued) return
    queued = setImmediate(() => {
      queued = undefined
      for (const win of BaseWindow.getAllWindows()) {
        if (!win.isDestroyed() && win.isVisible() && !win.isMinimized()) repaint(win.contentView)
      }
    }).unref()
  }
  const followUp = (): void => {
    if (!fallback) return
    clearTimeout(fallback)
    fallback = undefined
    requestPaint()
  }
  const lost = (_event: Electron.Event, details: Electron.Details): void => {
    if (details.type !== 'GPU' || details.reason === 'clean-exit') return
    // Chromium owns GPU restart and software fallback. Request a frame now and
    // again after initialization, with one delayed repaint if no update arrives.
    requestPaint()
    clearTimeout(fallback)
    fallback = setTimeout(followUp, 2000).unref()
  }
  app.on('child-process-gone', lost)
  app.on('gpu-info-update', followUp)
  app.once('quit', () => {
    app.off('child-process-gone', lost)
    app.off('gpu-info-update', followUp)
    clearImmediate(queued)
    clearTimeout(fallback)
  })
}
