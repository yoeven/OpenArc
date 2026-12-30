import type { Session } from 'electron'

/**
 * Electron gives a session one listener per `webRequest` event; registering a second replaces the first. OpenArc has
 * several users of them (HTTPS-First, third-party cookie blocking, browser identity, extensions), so they
 * register here as named stages instead. Stages run in the order below. A request stage that cancels or redirects
 * ends the chain; header stages each see the headers the one before left.
 *
 * In a live session an event has an Electron listener only while it has a stage, and when every stage names the URLs it is for, only
 * those requests are handed over: the others never leave the network service.
 */

type BeforeRequestDetails = Electron.OnBeforeRequestListenerDetails
export type BeforeSendHeadersDetails = Electron.OnBeforeSendHeadersListenerDetails
type HeadersReceivedDetails = Electron.OnHeadersReceivedListenerDetails

type Maybe<T> = T | void | Promise<T | void>
interface Stages {
  beforeRequest: (details: BeforeRequestDetails) => Maybe<{ cancel?: boolean; redirectURL?: string }>
  beforeSendHeaders: (details: BeforeSendHeadersDetails) => Maybe<{ cancel?: boolean; requestHeaders?: Record<string, string> }>
  headersReceived: (details: HeadersReceivedDetails) => Maybe<{ cancel?: boolean; responseHeaders?: Record<string, string[]>; statusLine?: string }>
  sendHeaders: (details: Electron.OnSendHeadersListenerDetails) => void
  responseStarted: (details: Electron.OnResponseStartedListenerDetails) => void
  beforeRedirect: (details: Electron.OnBeforeRedirectListenerDetails) => void
  completed: (details: Electron.OnCompletedListenerDetails) => void
  errorOccurred: (details: Electron.OnErrorOccurredListenerDetails) => void
}
export type RequestEvent = keyof Stages

const ORDER = ['https-first', 'threats', 'local-network', 'identity', 'cookies', 'extensions']

interface RequestHub {
  dispose(mode?: 'detach' | 'cancel'): void
  /** Sets (or with null removes) the named stage. Each stage must still check its own scope when others widen it. */
  set<E extends RequestEvent>(event: E, name: string, stage: Stages[E] | null, urls?: string[], types?: Electron.WebRequestFilter['types']): void
}

const hubs = new WeakMap<Session, RequestHub>()
// Electron pins sessions until shutdown. Reject late registrations without retaining each hub's maps and closures.
const retiredHub: RequestHub = { dispose() {}, set() {} }
// closeAllConnections can leave a keepalive socket open. Reject its response before it can set cookies.
function cancelRequest(_details: unknown, callback: (response: { cancel: true }) => void): void {
  callback({ cancel: true })
}

export function requestHub(ses: Session): RequestHub {
  let hub = hubs.get(ses)
  if (hub) return hub
  const stages: { [E in RequestEvent]: Map<string, Stages[E]> } = {
    beforeRequest: new Map(),
    beforeSendHeaders: new Map(),
    headersReceived: new Map(),
    sendHeaders: new Map(),
    responseStarted: new Map(),
    beforeRedirect: new Map(),
    completed: new Map(),
    errorOccurred: new Map()
  }
  const sorted: { [E in RequestEvent]: Stages[E][] } = {
    beforeRequest: [],
    beforeSendHeaders: [],
    headersReceived: [],
    sendHeaders: [],
    responseStarted: [],
    beforeRedirect: [],
    completed: [],
    errorOccurred: []
  }
  const scopes = new Map<string, Electron.WebRequestFilter>()
  const sort = <E extends RequestEvent>(event: E): void => {
    ;(sorted as Record<RequestEvent, unknown[]>)[event] = [...stages[event]]
      .sort(([a], [b]) => (ORDER.indexOf(a) + 1 || ORDER.length + 1) - (ORDER.indexOf(b) + 1 || ORDER.length + 1))
      .map(([, stage]) => stage)
  }
  const isPromise = <T>(v: Maybe<T>): v is Promise<T | void> => !!v && typeof (v as Promise<T | void>).then === 'function'
  const reportFailure = (err: unknown): void => {
    console.warn(`webRequest stage failed: ${err instanceof Error ? err.message : 'unknown error'}`)
  }
  const callSafe = <T>(run: () => Maybe<T>): Maybe<T> => {
    try {
      const out = run()
      return isPromise(out) ? out.catch(reportFailure) : out
    } catch (err) {
      reportFailure(err)
    }
  }

  const install = (event: RequestEvent): void => {
    const on = stages[event].size > 0
    const all = [...stages[event].keys()].map((name) => scopes.get(`${event}:${name}`)!)
    const urls = [...new Set(all.flatMap(scope => scope.urls))]
    const filter: Electron.WebRequestFilter = { urls: urls.includes('<all_urls>') ? ['<all_urls>'] : urls }
    if (all.length && all.every(scope => scope.types?.length)) filter.types = [...new Set(all.flatMap(scope => scope.types!))]
    // With a listener and a filter the call is (filter, listener); otherwise (listener), null taking the listener off.
    type Register = (listener: unknown) => void
    const scoped = (method: string): Register => (listener) => {
      const call = (ses.webRequest as unknown as Record<string, (...args: unknown[]) => void>)[method].bind(ses.webRequest)
      if (listener && (filter.types || filter.urls[0] !== '<all_urls>')) call(filter, listener)
      else call(listener)
    }
    const wr = Object.fromEntries(['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived', 'onSendHeaders', 'onResponseStarted', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'].map((m) => [m, scoped(m)])) as unknown as Electron.WebRequest
    if (event === 'beforeRequest') {
      wr.onBeforeRequest(
        on
          ? (details, callback) => {
              if (disposed === 'cancel') return callback({ cancel: true })
              const list = sorted.beforeRequest
              const step = (i: number): void => {
                for (; i < list.length; i++) {
                  const out = callSafe(() => list[i](details))
                  if (disposed === 'cancel') return callback({ cancel: true })
                  if (isPromise(out)) {
                    void out.then(res => {
                      if (disposed === 'cancel') return callback({ cancel: true })
                      if (res && (res.cancel || res.redirectURL)) callback(res)
                      else step(i + 1)
                    })
                    return
                  }
                  if (out && (out.cancel || out.redirectURL)) return callback(out)
                }
                callback({})
              }
              step(0)
            }
          : null
      )
    } else if (event === 'beforeSendHeaders') {
      wr.onBeforeSendHeaders(
        on
          ? (details, callback) => {
              if (disposed === 'cancel') return callback({ cancel: true })
              const list = sorted.beforeSendHeaders
              let requestHeaders = details.requestHeaders
              let changed = false
              const apply = (out: { cancel?: boolean; requestHeaders?: Record<string, string> } | void): boolean => {
                if (disposed === 'cancel' || out?.cancel) {
                  callback({ cancel: true })
                  return true
                }
                if (out?.requestHeaders) {
                  requestHeaders = out.requestHeaders
                  changed = true
                }
                return false
              }
              const step = (i: number): void => {
                for (; i < list.length; i++) {
                  const out = callSafe(() => list[i](changed ? { ...details, requestHeaders } : details))
                  if (isPromise(out)) {
                    void out.then((res) => (!apply(res) ? step(i + 1) : undefined))
                    return
                  }
                  if (apply(out)) return
                }
                callback(changed ? { requestHeaders } : {})
              }
              step(0)
            }
          : null
      )
    } else if (event === 'headersReceived') {
      wr.onHeadersReceived(
        on
          ? (details, callback) => {
              if (disposed === 'cancel') return callback({ cancel: true })
              const list = sorted.headersReceived
              let responseHeaders = details.responseHeaders
              let statusLine: string | undefined
              let changed = false
              const apply = (out: { cancel?: boolean; responseHeaders?: Record<string, string[]>; statusLine?: string } | void): boolean => {
                if (disposed === 'cancel' || out?.cancel) {
                  callback({ cancel: true })
                  return true
                }
                if (out?.responseHeaders) {
                  responseHeaders = out.responseHeaders
                  changed = true
                }
                if (out?.statusLine) {
                  statusLine = out.statusLine
                  changed = true
                }
                return false
              }
              const step = (i: number): void => {
                for (; i < list.length; i++) {
                  const out = callSafe(() => list[i](changed ? { ...details, responseHeaders, statusLine: statusLine ?? details.statusLine } : details))
                  if (isPromise(out)) {
                    void out.then((res) => (!apply(res) ? step(i + 1) : undefined))
                    return
                  }
                  if (apply(out)) return
                }
                callback(changed ? { responseHeaders, ...(statusLine ? { statusLine } : {}) } : {})
              }
              step(0)
            }
          : null
      )
    } else {
      const fan = <D>(list: () => ((details: D) => void)[]): ((details: D) => void) | null =>
        on
          ? (details) => {
              for (const stage of list()) callSafe(() => stage(details))
            }
          : null
      if (event === 'sendHeaders') wr.onSendHeaders(fan(() => sorted.sendHeaders))
      else if (event === 'responseStarted') wr.onResponseStarted(fan(() => sorted.responseStarted))
      else if (event === 'beforeRedirect') wr.onBeforeRedirect(fan(() => sorted.beforeRedirect))
      else if (event === 'completed') wr.onCompleted(fan(() => sorted.completed))
      else wr.onErrorOccurred(fan(() => sorted.errorOccurred))
    }
  }

  let disposed: 'detach' | 'cancel' | undefined
  hub = {
    dispose: (mode = 'detach') => {
      if (disposed) return
      disposed = mode
      hubs.set(ses, retiredHub)
      for (const event of Object.keys(stages) as RequestEvent[]) {
        const installed = stages[event].size > 0
        stages[event].clear()
        sort(event)
        if (mode === 'cancel' && event === 'beforeRequest') ses.webRequest.onBeforeRequest(cancelRequest)
        else if (mode === 'cancel' && event === 'beforeSendHeaders') ses.webRequest.onBeforeSendHeaders(cancelRequest)
        else if (mode === 'cancel' && event === 'headersReceived') ses.webRequest.onHeadersReceived(cancelRequest)
        else if (installed) install(event)
      }
      scopes.clear()
    },
    set: (event, name, stage, urls, types) => {
      if (disposed) return
      const list = stages[event] as Map<string, unknown>
      const before = `${[...list.keys()].join()}|${JSON.stringify([...list.keys()].map((n) => scopes.get(`${event}:${n}`)))}`
      if (stage) list.set(name, stage)
      else list.delete(name)
      if (stage) scopes.set(`${event}:${name}`, { urls: urls ?? ['<all_urls>'], types })
      else scopes.delete(`${event}:${name}`)
      sort(event)
      if (before !== `${[...list.keys()].join()}|${JSON.stringify([...list.keys()].map((n) => scopes.get(`${event}:${n}`)))}`) install(event)
    }
  }
  hubs.set(ses, hub)
  return hub
}
