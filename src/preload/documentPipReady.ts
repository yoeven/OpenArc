import { ipcRenderer } from 'electron'
import { reportDisplayCapture } from './liveState'

if (process.isMainFrame && location.protocol === 'blob:') reportDisplayCapture()

// Only the committed blob receives this request. The opener populates it after requestWindow resolves.
if (process.isMainFrame) ipcRenderer.once('document-pip-observe', () => {
  if (location.protocol !== 'blob:') return
  let frame = 0
  let fallback = 0
  const timer = window.setTimeout(stop, 5000)
  function stop(): void {
    observer.disconnect()
    window.clearTimeout(timer)
    window.clearTimeout(fallback)
    cancelAnimationFrame(frame)
    document.removeEventListener('load', check, true)
    window.removeEventListener('pagehide', stop)
  }
  function populated(): boolean {
    const body = document.body
    if (!body) return false
    // A stylesheet, hidden controls or an empty full-size mount point don't make a usable call panel.
    const visible = (el: Element): boolean => el.checkVisibility({ visibilityProperty: true })
    return (visible(body) && !!body.innerText.trim()) ||
      Array.from(body.querySelectorAll('video, canvas, img, svg, button, iframe, input, [role="button"]')).some(visible) ||
      Array.from(body.children).some(el => !!el.shadowRoot && visible(el))
  }
  function painted(): void {
    window.clearTimeout(fallback)
    cancelAnimationFrame(frame)
    frame = 0
    if (!populated()) return
    stop()
    ipcRenderer.send('document-pip-painted')
  }
  const check = (): void => {
    if (frame || !populated()) return
    // A hidden panel can be waiting for showInactive() to get its first frame.
    fallback = window.setTimeout(painted, 150)
    frame = requestAnimationFrame(() => { frame = requestAnimationFrame(painted) })
  }
  const observer = new MutationObserver(check)
  window.addEventListener('pagehide', stop)
  document.addEventListener('load', check, true)
  observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true })
  check()
})
