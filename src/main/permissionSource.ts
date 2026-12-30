import type { WebContents, WebFrameMain } from 'electron'

export function livePermissionFrame(wc: WebContents, frame: WebFrameMain): boolean {
  if (wc.isDestroyed() || wc.isCrashed() || frame.isDestroyed() || frame.detached) return false
  return frame === wc.mainFrame || frame.top === wc.mainFrame
}

/** Electron supplies the requesting URL, but no frame id. Never pick arbitrarily between siblings. */
export function permissionFrame(wc: WebContents, details: Electron.PermissionRequest, origin: string): WebFrameMain | undefined {
  const main = wc.mainFrame
  if (details.isMainFrame) return livePermissionFrame(wc, main) && (main.origin === origin || origin === 'null') ? main : undefined
  const url = URL.parse(details.requestingUrl)
  if (!url || origin === 'null' || url.origin !== origin) return
  // An origin-only request cannot distinguish a root document from another same-origin sibling.
  const frames = main.framesInSubtree.filter(f => f !== main && livePermissionFrame(wc, f) && f.origin === origin && (url.href === origin + '/' || f.url === url.href))
  if (frames.length === 1) return frames[0]
}

interface Pending {
  frame: WebFrameMain
  cancel: () => void
}

const watchers = new WeakMap<WebContents, ReturnType<typeof watchPage>>()

function watchPage(wc: WebContents) {
  const pending = new Set<Pending>()
  const embedded = new Set<Pending>()
  let timer: NodeJS.Timeout | undefined
  const main = wc.mainFrame
  function remove(entry: Pending): void {
    if (!pending.delete(entry)) return
    embedded.delete(entry)
    if (timer && !embedded.size) {
      clearInterval(timer)
      timer = undefined
    }
    if (pending.size) return
    watchers.delete(wc)
    wc.off('did-start-navigation', navigate)
    wc.off('render-process-gone', lost)
    wc.off('destroyed', lost)
  }
  function cancel(entry: Pending): void {
    if (!pending.has(entry)) return
    remove(entry)
    entry.cancel()
  }
  // Drain queued requests before dismissing the visible one, which advances the queue.
  function lost(): void {
    for (const entry of [...pending].reverse()) cancel(entry)
  }
  function navigate(event: Electron.WebContentsDidStartNavigationEventParams): void {
    if (event.isSameDocument) return
    if (event.isMainFrame) return lost()
    for (const entry of [...embedded].reverse()) {
      if (!livePermissionFrame(wc, entry.frame)) {
        cancel(entry)
        continue
      }
      for (let frame: WebFrameMain | null = entry.frame; frame && frame !== main; frame = frame.parent) {
        if (frame === event.frame) {
          cancel(entry)
          break
        }
      }
    }
  }
  wc.on('did-start-navigation', navigate)
  wc.once('render-process-gone', lost)
  wc.once('destroyed', lost)
  return (entry: Pending) => {
    pending.add(entry)
    if (entry.frame !== main) embedded.add(entry)
    // Removing an iframe from the DOM has no WebFrameMain event. Poll only while a subframe is waiting.
    if (!timer && embedded.size) {
      timer = setInterval(() => {
        for (const p of [...embedded].reverse()) if (!livePermissionFrame(wc, p.frame)) cancel(p)
      }, 500)
      timer.unref()
    }
    return () => remove(entry)
  }
}

/** Site prompts, native consent, device choosers and screen pickers share one listener set per page. */
export function watchPermissionSource(wc: WebContents, frame: WebFrameMain, cancel: () => void): () => void {
  let watch = watchers.get(wc)
  if (!watch) {
    watch = watchPage(wc)
    watchers.set(wc, watch)
  }
  return watch({ frame, cancel })
}
