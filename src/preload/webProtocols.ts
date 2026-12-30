import { contextBridge, ipcRenderer } from 'electron'

type ProtocolAPI = Navigator & { unregisterProtocolHandler?: (scheme: string, url: string) => void }

export function provideWebProtocols(): void {
  if (!window.isSecureContext || !/^https?:$/.test(location.protocol)) return
  const api = navigator as ProtocolAPI
  if (typeof api.registerProtocolHandler !== 'function' || typeof api.unregisterProtocolHandler !== 'function') return
  const eventName = 'oa-web-protocol-' + crypto.randomUUID()
  let used: AbortController | undefined
  window.addEventListener(eventName, event => {
    try {
      const data = (event as CustomEvent).detail
      if (typeof data !== 'string' || data.length > 65536) return
      const [scheme, template, remove] = JSON.parse(data)
      if (typeof scheme !== 'string' || typeof template !== 'string' || typeof remove !== 'boolean' || scheme.length > 64 || template.length > 8192) return
      if (!remove && (used || !navigator.userActivation.isActive)) return
      const url = new URL(template, document.baseURI)
      if (url.origin !== location.origin || url.username || url.password || url.href.length > 8192 || !url.href.includes('%s')) return
      // A page can dispatch its own events. Recheck with Blink in the isolated world.
      if (remove) api.unregisterProtocolHandler!(scheme, url.href)
      else {
        api.registerProtocolHandler(scheme, url.href)
        // Only install input listeners on documents that actually request a handler.
        used = new AbortController()
        const reset = (e: Event): void => {
          if (!e.isTrusted || (e instanceof KeyboardEvent && e.key === 'Escape')) return
          if (e instanceof PointerEvent && (e.type === 'pointerdown') !== (e.pointerType === 'mouse')) return
          used?.abort()
          used = undefined
        }
        for (const type of ['keydown', 'pointerdown', 'pointerup']) window.addEventListener(type, reset, { capture: true, signal: used.signal })
      }
      ipcRenderer.send('web-protocol-request', scheme.toLowerCase(), url.href, remove)
    } catch {
      // Blink rejected this request or the document went away.
    }
  })
  contextBridge.executeInMainWorld({ func: observeWebProtocols, args: [eventName] })
}

// Electron exposes Blink's validating methods but has no protocol registration delegate.
function observeWebProtocols(eventName: string): void {
  const apply = Reflect.apply
  const dispatch = window.dispatchEvent.bind(window)
  const serialize = JSON.stringify
  const Message = CustomEvent
  for (const name of ['registerProtocolHandler', 'unregisterProtocolHandler'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, name)
    if (!descriptor?.configurable || typeof descriptor.value !== 'function') continue
    const value = new Proxy(descriptor.value, {
      apply(native, receiver, args) {
        if (receiver !== navigator || args.length < 2) return apply(native, receiver, args)
        // Web IDL converts each argument once. Let Blink throw its native DOMException.
        const scheme = `${args[0]}`
        const url = `${args[1]}`
        const result = apply(native, receiver, [scheme, url])
        if (scheme.length <= 64 && url.length <= 8192) {
          dispatch(new Message(eventName, { detail: serialize([scheme, url, name === 'unregisterProtocolHandler']) }))
        }
        return result
      }
    })
    Object.defineProperty(Navigator.prototype, name, { ...descriptor, value })
  }
}
