import { contextBridge, ipcRenderer } from 'electron'
import { tabInit } from './tabInit'

export function prepareWidevine(): void {
  if (!window.isSecureContext || !/^https?:$/.test(location.protocol) || !navigator.requestMediaKeySystemAccess) return
  if (process.isMainFrame ? !tabInit().installingWidevine : !process.argv.includes('--openarc-installing-widevine')) return
  const policy = (document as Document & { featurePolicy?: { allowsFeature(name: string): boolean } }).featurePolicy
  if (policy && !policy.allowsFeature('encrypted-media')) return
  let pending: Promise<number | false> | undefined
  const wait = async (started: number): Promise<boolean> => {
    // Overlapping queries can straddle installation. Only retry calls begun before it finished.
    const readyAt = await (pending ??= ipcRenderer.invoke('wait-for-widevine').catch(() => false))
    return readyAt !== false && Number.isFinite(started) && started > 0 && started <= readyAt
  }
  try {
    contextBridge.executeInMainWorld({ func: protectEarlyQueries, args: [wait] })
  } catch {
    // A restricted frame may have no main world.
  }
}

// A missing CDM gives the same answer as an unsupported codec. Recheck only capabilities
// after the first install. Never retry a license request, change permissions or reload a page.
function protectEarlyQueries(wait: (started: number) => Promise<boolean>): void {
  const system = 'com.widevine.alpha'
  const now = Date.now
  const apply = Reflect.apply
  const prototype = Navigator.prototype
  const request = prototype.requestMediaKeySystemAccess
  const capabilities = navigator.mediaCapabilities
  const media = capabilities && MediaCapabilities.prototype
  const decode = media?.decodingInfo
  const clone = structuredClone
  const own = Object.getOwnPropertyDescriptor
  const define = Reflect.defineProperty
  let active = true
  const release = (): void => {
    active = false
    if (own(prototype, 'requestMediaKeySystemAccess')?.value === guardedRequest) define(prototype, 'requestMediaKeySystemAccess', { value: request })
    if (guardedDecode && own(media, 'decodingInfo')?.value === guardedDecode) define(media, 'decodingInfo', { value: decode })
  }
  const installed = (started: number): Promise<boolean> => wait(started).finally(release)

  // Defer only plain dictionaries. Do not read one-shot getters again or retain a site's mutable arguments.
  const plain = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value !== 'object') return typeof value !== 'function'
    if (depth > 4 || ![Array.prototype, Object.prototype, null].includes(Object.getPrototypeOf(value))) return false
    return Object.values(Object.getOwnPropertyDescriptors(value)).every(field => 'value' in field && plain(field.value, depth + 1))
  }
  const snapshot = (value: unknown) => {
    try {
      if (plain(value, 0)) return clone(value)
    } catch {
      // A custom converter or proxy belongs to Blink alone.
    }
  }
  const guardedRequest = new Proxy(request, {
    apply(native, receiver, args) {
      if (!active || receiver !== navigator || args[0] !== system) return apply(native, receiver, args)
      const started = now()
      const result = apply(native, receiver, args)
      const configurations = snapshot(args[1])
      if (!Array.isArray(configurations) || !configurations.length) return result
      return result.then((access: MediaKeySystemAccess) => {
        release()
        return access
      }, async (error: DOMException) => {
        if (error?.name !== 'NotSupportedError' || !await installed(started)) throw error
        return apply(native, receiver, [system, configurations])
      })
    }
  })
  const guardedDecode = decode && new Proxy(decode, {
    apply(native, receiver, args) {
      if (!active || receiver !== capabilities) return apply(native, receiver, args)
      const started = now()
      const result = apply(native, receiver, args)
      try {
        const key = own(args[0], 'keySystemConfiguration')?.value
        if (!key || own(key, 'keySystem')?.value !== system) return result
      } catch {
        return result
      }
      const configuration = snapshot(args[0])
      if (!configuration) return result
      return result.then(async (info: MediaCapabilitiesDecodingInfo) => {
        if (info.supported) release()
        return info.supported || !await installed(started) ? info : apply(native, receiver, [configuration])
      })
    }
  })
  prototype.requestMediaKeySystemAccess = guardedRequest
  if (guardedDecode) media.decodingInfo = guardedDecode
}
