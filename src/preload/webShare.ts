import { contextBridge, ipcRenderer } from 'electron'
import { tabInit } from './tabInit'

/** The page requests the macOS share sheet through a per-document bridge. File sharing is unsupported. */
export function provideWebShare(): void {
  if (window.top !== window || !window.isSecureContext || !/^https?:$/.test(location.protocol) || 'share' in navigator) return
  const request = 'oa-share-' + crypto.randomUUID()
  const reply = `${request}-reply`
  const blocked = tabInit().webShareBlocked
  if (!blocked) {
    // Electron exposes transient activation for inspection but cannot consume it on behalf of the shim.
    let used = false
    const reset = (event: Event): void => {
      if (!used || !event.isTrusted) return
      if (event instanceof KeyboardEvent && event.key === 'Escape') return
      if (event instanceof PointerEvent && (event.type === 'pointerdown') !== (event.pointerType === 'mouse')) return
      used = false
    }
    window.addEventListener('keydown', reset, true)
    window.addEventListener('pointerdown', reset, true)
    window.addEventListener('pointerup', reset, true)
    window.addEventListener(request, async e => {
      let id = 0
      let error = ''
      try {
        const message = JSON.parse(String((e as CustomEvent).detail))
        id = message.id
        if (!navigator.userActivation.isActive || used) error = 'NotAllowedError'
        else {
          used = true
          // Blink consumes the gesture even when the data fails validation.
          const data = message.data
          if (!data) error = 'TypeError'
          else if (data.title?.length > 16 * 1024 || data.text?.length > 1024 * 1024 || data.url?.length > 2 * 1024 * 1024) error = 'NotAllowedError'
          else if (!await ipcRenderer.invoke('web-share', data)) error = 'AbortError'
        }
      } catch {
        error = 'AbortError'
      }
      window.dispatchEvent(new CustomEvent(reply, { detail: JSON.stringify({ id, error }) }))
    })
  }
  contextBridge.executeInMainWorld({ func: installWebShare, args: [request, reply, blocked] })
}

/** Runs in the page's main world; must be self-contained. */
function installWebShare(request: string, reply: string, blocked: boolean): void {
  if ('share' in navigator) return
  let seq = 0
  let pending: { id: number; resolve: () => void; reject: (e: unknown) => void } | undefined
  window.addEventListener(reply, e => {
    const { id, error } = JSON.parse(String((e as CustomEvent).detail)) as { id: number; error: string }
    if (!pending || id !== pending.id) return
    if (error === 'TypeError') pending.reject(new TypeError('No valid share data supplied.'))
    else if (error) pending.reject(new DOMException(error === 'AbortError' ? 'Share canceled' : 'Permission denied', error))
    else pending.resolve()
    pending = undefined
  })
  const normalize = (data?: ShareData): ShareData | null => {
    if (!data) return null
    const { title, text, url, files } = data
    if (files?.length || (url === undefined && text === undefined && title === undefined)) return null
    const result: ShareData = {}
    if (url !== undefined) {
      let parsed: URL
      try {
        parsed = new URL(url, document.baseURI)
      } catch {
        return null
      }
      if (!/^https?:$/.test(parsed.protocol)) return null
      result.url = parsed.href
    }
    if (title !== undefined) result.title = String(title)
    if (text !== undefined) result.text = String(text)
    return result
  }
  Object.defineProperty(Navigator.prototype, 'canShare', {
    configurable: true,
    writable: true,
    value: (data?: ShareData): boolean => !blocked && !!normalize(data)
  })
  Object.defineProperty(Navigator.prototype, 'share', {
    configurable: true,
    writable: true,
    value: async (data?: ShareData): Promise<void> => {
      if (blocked) throw new DOMException('Permission denied', 'NotAllowedError')
      if (pending) throw new DOMException('An earlier share has not yet completed.', 'InvalidStateError')
      if (!navigator.userActivation.isActive) throw new DOMException('Must be handling a user gesture to perform a share request.', 'NotAllowedError')
      const payload = normalize(data)
      const id = ++seq
      return new Promise((resolve, reject) => {
        pending = { id, resolve, reject }
        window.dispatchEvent(new CustomEvent(request, { detail: JSON.stringify({ id, data: payload }) }))
      })
    }
  })
}
