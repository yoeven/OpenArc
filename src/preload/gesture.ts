import { ipcRenderer } from 'electron'

/**
 * Tells the browser the user clicked or typed here. Chrome lets an extension make some calls only "during a user
 * gesture" (chrome.permissions.request from a button on its options page, chrome.sidePanel.open after a click a content
 * script passed on), and that gesture is the page's; OpenArc's side of those calls is `duringUserGesture` in
 * `src/main/extapi/core.ts`. At most once a second.
 */
export function reportUserGestures(): void {
  let last = 0
  const report = (event: Event): void => {
    if (!event.isTrusted || Date.now() - last < 1000) return
    last = Date.now()
    ipcRenderer.send('openarc-user-gesture', navigator.userActivation.isActive && !(event instanceof KeyboardEvent && event.key === 'Escape'))
  }
  window.addEventListener('pointerdown', report, true)
  window.addEventListener('keydown', report, true)
}

/** Out-of-process child frames don't send input-event to the top-level WebContents. */
export function reportFrameActivation(): void {
  if (process.isMainFrame) return
  const activate = (event: PointerEvent | KeyboardEvent): void => {
    if (!event.isTrusted || !navigator.userActivation.isActive) return
    if (event instanceof KeyboardEvent) {
      if (event.key === 'Escape') return
    } else if ((event.pointerType === 'mouse') !== (event.type === 'pointerdown')) return
    ipcRenderer.send('openarc-frame-activation')
  }
  window.addEventListener('pointerdown', activate, true)
  window.addEventListener('pointerup', activate, true)
  window.addEventListener('keydown', activate, true)
}
