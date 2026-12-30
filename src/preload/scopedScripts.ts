import { contextBridge, ipcRenderer, webFrame } from 'electron'

interface Packet {
  childToken?: string
  world: number
  name: string
  ext: string
  channel?: string
  delivery?: string
  manifest?: Record<string, unknown>
  code: string[]
  css?: string[]
  remove?: boolean
  user?: boolean
}

interface Binding {
  channel?: string
  receive?: Receive
}
type Send = (json: string) => Promise<{ value?: string; error?: string }>
type Receive = (json: string) => Promise<string>
const documentState = () => ({ sheets: new Map<string, string>(), worlds: new Map<number, Binding>() })
// Registered and one-off scripts enter through different preloads in the same isolated context.
// Share the binding there so both use the same world, even after a grant is refreshed.
const stateKey = Symbol.for('openarc.scopedScripts')
const local = globalThis as typeof globalThis & { [stateKey]?: ReturnType<typeof documentState> }
const main = process.contextIsolated && typeof window !== 'undefined' ? local[stateKey] ??= documentState() : documentState()
const children = new Map<string, ReturnType<typeof documentState>>()

// Transferred as source to the extension's isolated world. The channel stays in the preload.
function identify(id: string, manifest?: string): void {
  const target = globalThis as unknown as { chrome?: Record<string, unknown>; __openarcSend?: Send; __openarcListen?: (receive: Receive) => void }
  const chrome = target.chrome ??= {}
  const runtime: Record<string, unknown> = { id, getURL: (file: string) => new URL(file, 'chrome-extension://' + id + '/').href }
  if (manifest) runtime.getManifest = () => JSON.parse(manifest)
  if (target.__openarcListen) {
    type Listener = (message: unknown, sender: unknown, respond: (value?: unknown) => void) => unknown
    const listeners = new Set<Listener>()
    runtime.onMessage = {
      addListener(listener: Listener) {
        if (typeof listener !== 'function') throw new TypeError('Expected a listener function.')
        listeners.add(listener)
      },
      removeListener(listener: Listener) { listeners.delete(listener) },
      hasListener: (listener: Listener) => listeners.has(listener),
      hasListeners: () => listeners.size > 0
    }
    target.__openarcListen(json => new Promise<string>(resolve => {
      if (!listeners.size) return resolve('null')
      const { message, sender } = JSON.parse(json)
      let later = false
      const fail = (error: unknown): void => resolve(JSON.stringify({ error: error instanceof Error ? error.message : 'Message listener failed.' }))
      const respond = (value?: unknown): void => {
        try {
          resolve(JSON.stringify({ value: value ?? null }))
        } catch {
          fail(new Error('Could not serialize message.'))
        }
      }
      for (const listener of [...listeners]) {
        try {
          const result = listener(message, sender, respond)
          if (result === true) later = true
          else if (result && typeof (result as Promise<unknown>).then === 'function') {
            later = true
            Promise.resolve(result).then(respond, fail)
          }
        } catch (error) {
          fail(error)
        }
      }
      // A listener that handled the message without replying still precludes native redelivery.
      if (!later) resolve('{}')
    }))
  }
  const send = target.__openarcSend
  if (send) runtime.sendMessage = (...args: unknown[]) => {
    const callback = typeof args.at(-1) === 'function' ? args.pop() as (reply?: unknown) => void : undefined
    const explicit = args.length > 2 || (args.length === 2 && (args[0] == null || args[0] === id || /^[a-p]{32}$/.test(String(args[0]))))
    const receiver = explicit ? args.shift() : undefined
    if (!args.length || args.length > 2) throw new TypeError('Invalid arguments to runtime.sendMessage')
    const reply = async (): Promise<unknown> => {
      if (receiver != null && receiver !== id) throw new Error('Could not establish connection. Receiving end does not exist.')
      const result = await send(JSON.stringify(args[0] ?? null))
      if (result.error) throw new Error(result.error)
      return result.value === undefined ? undefined : JSON.parse(result.value)
    }
    if (!callback) return reply()
    void reply().then(callback, (error: Error) => {
      runtime.lastError = { message: error.message }
      try {
        callback()
      } finally {
        delete runtime.lastError
      }
    })
  }
  Object.defineProperty(chrome, 'runtime', { value: runtime, configurable: true, enumerable: true, writable: true })
  Object.defineProperty(chrome, 'extension', { value: { inIncognitoContext: false }, configurable: true, enumerable: true, writable: true })
}

function connect(world: number, binding: Binding): void {
  const send: Send = async json => {
    if (!binding.channel || typeof json !== 'string') return { error: 'Extension context invalidated.' }
    try {
      const value = await ipcRenderer.invoke('openarc-scoped-message', binding.channel, JSON.parse(json))
      return { value: JSON.stringify(value) }
    } catch (error) {
      return { error: String((error as Error).message).replace(/^Error invoking remote method 'openarc-scoped-message': (Error: )?/, '') }
    }
  }
  contextBridge.exposeInIsolatedWorld(world, '__openarcSend', send)
  contextBridge.exposeInIsolatedWorld(world, '__openarcListen', (receive: Receive) => {
    if (!binding.receive && typeof receive === 'function') binding.receive = receive
  })
  window.addEventListener('pagehide', event => {
    if (!event.isTrusted || !binding.channel) return
    const channel = binding.channel
    binding.channel = undefined
    ipcRenderer.send('openarc-scoped-release', channel)
  })
}

async function run(item: Packet): Promise<unknown> {
  const { world, childToken } = item
  const frame = childToken ? webFrame.findFrameByToken(childToken) : webFrame
  if (!frame || (childToken && frame.frameToken !== childToken)) throw new Error('The target frame no longer exists.')
  let state = main
  if (childToken) {
    if (!children.has(childToken)) {
      for (const token of children.keys()) if (!webFrame.findFrameByToken(token)) children.delete(token)
      children.set(childToken, documentState())
    }
    state = children.get(childToken)!
  }
  const { sheets, worlds } = state
  if (item.delivery !== undefined) {
    const binding = worlds.get(world)
    if (!binding?.receive || !binding.channel || binding.channel !== item.channel) throw new Error('Extension context invalidated.')
    return JSON.parse(await binding.receive(item.delivery))
  }
  const origin = item.user ? 'user' : 'author'
  for (const css of item.css ?? []) {
    const key = [item.ext, origin, css].join('\n')
    const previous = sheets.get(key)
    if (item.remove) {
      if (previous) frame.removeInsertedCSS(previous)
      sheets.delete(key)
    } else if (!previous) sheets.set(key, frame.insertCSS(css, { cssOrigin: origin }))
  }
  if (!item.code.length) return
  if (world) {
    const channel = childToken ? undefined : item.channel
    const existing = worlds.get(world)
    if (existing) {
      if (channel) existing.channel = channel
    } else {
      const binding = { channel }
      frame.setIsolatedWorldInfo(world, { name: item.name })
      if (channel) connect(world, binding)
      const manifest = JSON.stringify(item.manifest)
      const code = `(${identify.toString()})(${JSON.stringify(item.ext)}, ${JSON.stringify(manifest)})`
      void frame.executeJavaScriptInIsolatedWorld(world, [{ code }]).catch(() => {})
      worlds.set(world, binding)
    }
  }
  // Dispatch the complete approved list synchronously. Do not wait on a returned promise between files.
  let last: Promise<unknown> | undefined
  for (const code of item.code) {
    last?.catch(() => {})
    last = world ? frame.executeJavaScriptInIsolatedWorld(world, [{ code }]) : frame.executeJavaScript(code)
  }
  return last
}

export function runRegisteredScript(token: string): void {
  const item = ipcRenderer.sendSync('openarc-extension-registered', token) as Packet | null
  if (item) void run(item).catch(error => console.error(error))
}

export function acceptScopedScripts(): void {
  ipcRenderer.on('openarc-extension-run', (_event, token: string) => {
    const done = (outcome: { result?: unknown; error?: string }): void => ipcRenderer.send('openarc-extension-finished', token, outcome)
    const item = ipcRenderer.sendSync('openarc-extension-pull', token) as Packet | null
    if (!item) return done({ error: 'The extension no longer has access to this page.' })
    run(item).then(result => {
      try {
        done({ result: result === undefined ? undefined : JSON.parse(JSON.stringify(result)) })
      } catch {
        done({})
      }
    }, error => done({ error: String(error?.message ?? error) }))
  })
}
