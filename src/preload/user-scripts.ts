import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { installChromeObject } from './chromeObject'
import { runRegisteredScript } from './scopedScripts'

/**
 * Runs the scripts extensions registered with chrome.userScripts (Tampermonkey, Violentmonkey) in the frames they
 * match. Loaded into a profile's pages only while one of its extensions holds the `userScripts` permission; the
 * scripts for this document are asked for once, before the page's own scripts run. The browser side is
 * `src/main/extapi/userScripts.ts`.
 */

interface Injection {
  ext: string
  world: 'MAIN' | 'USER_SCRIPT'
  worldNum: number
  runAt: 'document_start' | 'document_end' | 'document_idle'
  code: string[]
  messaging: boolean
  csp?: string
  name: string
}
interface Outcome {
  result?: unknown
  error?: string
}

const clean = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** What a script world with messaging is given: its side of chrome.runtime.sendMessage and chrome.runtime.connect. */
const dynamicIds = new Map<string, string>()
const ports = new Set<() => void>()
const pageHidden = (event: PageTransitionEvent): void => {
  // A cached document keeps its JS world and message endpoints even after leaving the frame.
  if (event.isTrusted) for (const disconnect of [...ports]) disconnect()
}
const bridgeFor = (ext: string): Record<string, unknown> => ({
  id: ext,
  dynamicId: dynamicIds.get(ext) ?? dynamicIds.set(ext, crypto.randomUUID()).get(ext),
  send: (message: unknown) =>
    ipcRenderer.invoke('openarc-user-script-message', ext, message).then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, error: clean(err) })
    ),
  connect: (name: string, onMessage: (message: unknown) => void, onDisconnect: () => void) => {
    const { port1, port2 } = new MessageChannel()
    let open = true
    const disconnect = (): void => close(true)
    const close = (tell: boolean): void => {
      if (!open) return
      open = false
      ports.delete(disconnect)
      if (!ports.size) window.removeEventListener('pagehide', pageHidden)
      port1.onmessage = null
      port1.removeEventListener('close', disconnect)
      port1.close()
      if (tell) onDisconnect()
    }
    port1.onmessage = ({ data }) => data.closed ? disconnect() : onMessage(data.message)
    port1.addEventListener('close', disconnect)
    if (!ports.size) window.addEventListener('pagehide', pageHidden)
    ports.add(disconnect)
    try {
      ipcRenderer.postMessage('openarc-user-script-connect', { extensionId: ext, name: String(name ?? '') }, [port2])
    } catch (err) {
      close(false)
      port2.close()
      throw err
    }
    return {
      post: (message: unknown) => {
        if (open) port1.postMessage(message)
      },
      close: () => close(false)
    }
  }
})

// Sent to the script's world as source text: it may only use what it declares itself.
function installMessaging(): void {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const g = globalThis as any
  const link = g.__openarcUserScripts
  if (!link) return
  const plain = (v: unknown): unknown => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
  const makeEvent = (): { api: Record<string, unknown>; fire: (...args: unknown[]) => void } => {
    const listeners = new Set<(...args: unknown[]) => void>()
    return {
      api: { addListener: (f: any) => void listeners.add(f), removeListener: (f: any) => void listeners.delete(f), hasListener: (f: any) => listeners.has(f), hasListeners: () => listeners.size > 0 },
      fire: (...args) => {
        for (const f of [...listeners]) {
          try {
            f(...args)
          } catch (err) {
            console.error(err)
          }
        }
      }
    }
  }
  // What Chrome 152 gives a user script world with messaging: sendMessage and connect, the two events (which nothing in
  // Chrome sends to: tabs.sendMessage and tabs.connect reach content scripts only), the id and the enums.
  const runtime: any = {
    id: link.id,
    dynamicId: link.dynamicId,
    onMessage: makeEvent().api,
    onConnect: makeEvent().api,
    ContextType: { BACKGROUND: 'BACKGROUND', DEVELOPER_TOOLS: 'DEVELOPER_TOOLS', OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT', POPUP: 'POPUP', SIDE_PANEL: 'SIDE_PANEL', TAB: 'TAB' },
    OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
    OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
    PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', RISCV64: 'riscv64', X86_32: 'x86-32', X86_64: 'x86-64' },
    PlatformNaclArch: { ARM: 'arm', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
    PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
    RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' },
    sendMessage: (...args: any[]) => {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
      // (extensionId?, message, options?): a script's messages only ever go to its own extension.
      const message = args.length >= 2 && args[0] === link.id ? args[1] : args[0]
      const reply = link.send(plain(message)).then((r: any) => {
        if (!r.ok) throw new Error(r.error)
        return r.value
      })
      if (!callback) return reply
      reply.then(callback, (err: Error) => {
        runtime.lastError = { message: err.message }
        try {
          callback()
        } finally {
          delete runtime.lastError
        }
      })
      return undefined
    },
    connect: (...args: any[]) => {
      const info = args.find((a) => a && typeof a === 'object') ?? {}
      const onMessage = makeEvent()
      const onDisconnect = makeEvent()
      const port: any = { name: String(info.name ?? ''), sender: undefined, onMessage: onMessage.api, onDisconnect: onDisconnect.api }
      let open = true
      const connection = link.connect(
        port.name,
        (message: unknown) => onMessage.fire(message, port),
        () => {
          open = false
          onDisconnect.fire(port)
        }
      )
      port.postMessage = (message: unknown) => {
        if (!open) throw new Error('Attempting to use a disconnected port object')
        connection.post(plain(message))
      }
      port.disconnect = () => {
        open = false
        connection.close()
      }
      return port
    }
  }
  const chrome = g.chrome && typeof g.chrome === 'object' ? g.chrome : {}
  try {
    // Over whatever is there: a page an extension lists in externally_connectable has the web page's chrome.runtime in
    // every world, whose sendMessage wants an extension id and reaches onMessageExternal, not onUserScriptMessage.
    Object.defineProperty(chrome, 'runtime', { value: runtime, configurable: true, enumerable: true, writable: true })
    if (g.chrome !== chrome) Object.defineProperty(g, 'chrome', { value: chrome, configurable: true, enumerable: true, writable: true })
  } catch (err) {
    console.error(err)
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

const prepared = new Set<number>()
function prepare(item: Injection): void {
  if (item.world === 'MAIN' || prepared.has(item.worldNum)) return
  prepared.add(item.worldNum)
  try {
    // An origin is required with a policy; the page's own keeps the script's requests what they would be in Chrome.
    webFrame.setIsolatedWorldInfo(item.worldNum, { name: item.name, ...(item.csp ? { csp: item.csp, securityOrigin: location.origin === 'null' ? `chrome-extension://${item.ext}` : location.origin } : {}) })
  } catch (err) {
    console.error(err)
  }
  // chrome.csi and chrome.loadTimes, which every world has in Chrome.
  void webFrame.executeJavaScriptInIsolatedWorld(item.worldNum, [{ code: `(${installChromeObject.toString()})(false)` }]).catch((err) => console.error(err))
  if (!item.messaging) return
  try {
    contextBridge.exposeInIsolatedWorld(item.worldNum, '__openarcUserScripts', bridgeFor(item.ext))
    void webFrame.executeJavaScriptInIsolatedWorld(item.worldNum, [{ code: `(${installMessaging.toString()})()` }])
  } catch (err) {
    console.error(err)
  }
}

/** Runs an injection's sources in order; resolves with what the last one evaluates to. */
async function run(item: Injection): Promise<unknown> {
  prepare(item)
  let result: unknown
  for (const code of item.code) {
    result = await (item.world === 'MAIN' ? webFrame.executeJavaScript(code) : webFrame.executeJavaScriptInIsolatedWorld(item.worldNum, [{ code }]))
  }
  return result
}
type Plan = Injection | { registration: string; runAt: Injection['runAt'] }
const runAll = (list: Plan[]): void => {
  for (const item of list) {
    if ('registration' in item) runRegisteredScript(item.registration)
    else run(item).catch((err) => console.error(err))
  }
}

if (/^(https?|file|ftp):$/.test(location.protocol)) {
  let list: Plan[] = []
  try {
    list = ipcRenderer.sendSync('openarc-user-scripts', location.href, process.isMainFrame) ?? []
  } catch {
    // The browser side is gone.
  }
  const at = (when: Injection['runAt']): Plan[] => list.filter((item) => item.runAt === when)
  runAll(at('document_start'))
  const end = at('document_end')
  const idle = at('document_idle')
  if (end.length || idle.length) {
    const ready = (): void => {
      runAll(end)
      if (!idle.length) return
      // Chrome's "idle": when the page has loaded, or 200 ms after its document is parsed, whichever is first.
      let ran = false
      const go = (): void => {
        if (ran) return
        ran = true
        runAll(idle)
      }
      if (document.readyState === 'complete') go()
      else {
        window.addEventListener('load', go, { once: true })
        setTimeout(go, 200)
      }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true })
    else ready()
  }

  // chrome.userScripts.execute
  ipcRenderer.on('openarc-user-script-run', (_event, token: string, item: Injection) => {
    const done = (outcome: Outcome): void => ipcRenderer.send('openarc-user-script-ran', token, outcome)
    run(item).then(
      (result) => {
        try {
          done({ result: result === undefined ? undefined : JSON.parse(JSON.stringify(result)) })
        } catch {
          done({})
        }
      },
      (err) => done({ error: clean(err) })
    )
  })
}
