import { contextBridge, ipcRenderer } from 'electron'
import { watchMeetCall } from './meetPip'
import { DOCUMENT_PIP_FEATURE } from '@shared/pip'

/**
 * Document picture in picture (Google Meet's call pop-out). Electron ships the page API, but its
 * `requestWindow()` always rejects with "Internal error: no window": the window is created by Chrome's browser layer,
 * which Electron doesn't have. This replaces `requestWindow()` with one that opens a same-origin popup, which the
 * main process turns into the floating call window (pip.ts).
 */
export function provideDocumentPip(): void {
  if (window.top !== window || location.protocol === 'openarc:' || process.platform !== 'darwin') return
  const eventName = `oa-dpip-${Math.random().toString(36).slice(2)}`
  contextBridge.executeInMainWorld({ func: installDocumentPip, args: [eventName, DOCUMENT_PIP_FEATURE] })
  ipcRenderer.on('document-pip-ready', (_event, url: string) => window.dispatchEvent(new CustomEvent(eventName + '-ready', { detail: url })))
  window.addEventListener(eventName + '-handler', (event) => ipcRenderer.send('document-pip-handler', (event as CustomEvent).detail === true))
  if (location.origin === 'https://meet.google.com') watchMeetCall()
  // Chrome asks a page with a live camera or microphone to pop out when its tab is left; so does the main process.
  ipcRenderer.on('document-pip-auto', () => window.dispatchEvent(new CustomEvent(eventName)))
}

/** Runs in the page's main world; must be self-contained. */
function installDocumentPip(eventName: string, feature: string): void {
  type Options = { width?: number; height?: number; preferInitialWindowPlacement?: boolean; disallowReturnToOpener?: boolean }
  const api = (window as unknown as { documentPictureInPicture?: EventTarget }).documentPictureInPicture
  const proto = (window as unknown as { DocumentPictureInPicture?: { prototype: object } }).DocumentPictureInPicture?.prototype
  if (!api || !proto) return
  let current: Window | null = null
  const openWindow = window.open
  const live = (): Window | null => (current && !current.closed ? current : null)

  // The underlying Electron popup reports browser display mode. Keep this adaptation in the child only.
  const installDisplayMode = (child: Window): void => {
    const doc = child.document
    const query = (value: string): string => value.replace(/\(\s*display-mode\s*:\s*(picture-in-picture|browser)\s*\)/gi,
      (_, mode: string) => mode.toLowerCase() === 'picture-in-picture' ? '(min-width: 0px)' : '(width < 0px)')
    const match = child.matchMedia.bind(child)
    child.matchMedia = (value) => {
      const original = String(value)
      const translated = query(original)
      const result = match(translated)
      if (translated !== original) Object.defineProperty(result, 'media', { value: original, configurable: true })
      return result
    }
    const update = (media: MediaList): void => {
      const before = media.mediaText
      const after = query(before)
      if (before !== after) media.mediaText = after
    }
    const apply = (rules: CSSRuleList): void => {
      for (const rule of Array.from(rules)) {
        if (rule.type === CSSRule.MEDIA_RULE) update((rule as CSSMediaRule).media)
        if (rule.type !== CSSRule.STYLE_RULE && 'cssRules' in rule) apply((rule as CSSGroupingRule).cssRules)
      }
    }
    const style = (el: Element): void => {
      if (el.ownerDocument !== doc || !el.isConnected) return
      const sheet = (el as HTMLStyleElement | HTMLLinkElement).sheet
      if (!sheet) return
      if (sheet.media.length) update(sheet.media)
      if (el.localName === 'style' && !/display-mode/i.test(el.textContent || '')) return
      try {
        apply(sheet.cssRules)
      } catch {
        // Cross-origin stylesheets are opaque.
      }
    }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target.nodeName === 'STYLE') style(record.target as Element)
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue
          if (node.nodeName === 'STYLE' || node.nodeName === 'LINK') style(node as Element)
          else if (node.hasChildNodes()) (node as Element).querySelectorAll('style,link[rel="stylesheet"]').forEach(style)
        }
      }
    })
    observer.observe(doc, { childList: true, subtree: true })
    doc.addEventListener('load', (event) => {
      if ((event.target as Element)?.nodeName === 'LINK') style(event.target as Element)
    }, true)
    child.addEventListener('pagehide', () => observer.disconnect(), { once: true })
  }

  const requestWindow = async (options?: Options): Promise<Window> => {
    // A late second request must not close a window whose activation has already been consumed.
    const previous = live()
    const width = Number(options?.width ?? 0)
    const height = Number(options?.height ?? 0)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0 || !!width !== !!height) {
      throw new RangeError('Picture-in-picture width and height must both be positive or both be omitted.')
    }
    const features = ['popup', feature]
    if (width && height) features.push(`width=${Math.round(width)}`, `height=${Math.round(height)}`)
    if (options?.preferInitialWindowPlacement) features.push(feature + '-initial')
    if (options?.disallowReturnToOpener) features.push(feature + '-no-return')
    // A real picture-in-picture document is in standards mode and resolves URLs against its opener; about:blank is
    // in quirks mode, and document.write is blocked on sites that enforce Trusted Types.
    const base = document.baseURI.replace(/&/g, '&amp;').replace(/"/g, '%22')
    const blank = URL.createObjectURL(new Blob([`<!DOCTYPE html><html><head><base href="${base}"></head><body></body></html>`], { type: 'text/html' }))
    const child = openWindow.call(window, blank, '_blank', features.join(','))
    if (!child) {
      URL.revokeObjectURL(blank)
      throw new DOMException('Document Picture-in-Picture window could not be opened.', 'NotAllowedError')
    }
    previous?.close()
    current = child
    const committed = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean): void => {
        window.removeEventListener(eventName + '-ready', ready)
        clearTimeout(timeout)
        resolve(ok)
      }
      const ready = (event: Event): void => {
        if ((event as CustomEvent).detail !== blank) return
        try {
          finish(!child.closed && child.location.href === blank && !!child.document.body)
        } catch {
          finish(false)
        }
      }
      const timeout = setTimeout(() => finish(false), 3000)
      window.addEventListener(eventName + '-ready', ready)
    })
    URL.revokeObjectURL(blank)
    if (!committed || child.closed) {
      if (current === child) current = null
      if (!child.closed) child.close()
      throw new DOMException('Document Picture-in-Picture window was closed.', 'AbortError')
    }
    child.addEventListener('pagehide', () => {
      if (current === child) current = null
    })
    installDisplayMode(child)
    const EnterEvent = (window as unknown as { DocumentPictureInPictureEvent?: new (name: string, init: { window: Window }) => Event }).DocumentPictureInPictureEvent
    const event = EnterEvent ? new EnterEvent('enter', { window: child }) : Object.defineProperty(new Event('enter'), 'window', { value: child })
    api.dispatchEvent(event)
    return child
  }

  Object.defineProperty(proto, 'requestWindow', {
    configurable: true,
    writable: true,
    value: function (options?: Options) {
      return requestWindow(options)
    }
  })
  Object.defineProperty(proto, 'window', { configurable: true, get: live })
  window.addEventListener('pagehide', () => live()?.close())

  const session = navigator.mediaSession
  let enter: ((details: { action: string; enterPictureInPictureReason: string }) => void) | null = null
  if (session) {
    const set = session.setActionHandler
    session.setActionHandler = function (this: MediaSession, action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
      const isEnter = (action as string) === 'enterpictureinpicture'
      if (isEnter) {
        enter = handler as typeof enter
        window.dispatchEvent(new CustomEvent(eventName + '-handler', { detail: !!enter }))
      }
      try {
        return set.call(this, action, handler)
      } catch (err) {
        if (!isEnter) throw err
      }
    }
  }
  window.addEventListener(eventName, () => {
    if (enter && !live()) enter({ action: 'enterpictureinpicture', enterPictureInPictureReason: 'contentoccluded' })
  })
}
