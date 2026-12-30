import { declaredPermissions } from '../extensionAccess'
import { requestHub } from '../requestHub'
import { matchesAny, type ExtApi } from './core'

// Chromium enforces the published host list on every fetch, including in workers. For an approved
// optional host, allow only the requesting extension's origin to read this particular HTTP response.
// The original request still goes through Chromium's CSP, cookie, redirect and network policies.
export function setupOptionalHosts(api: ExtApi, granted: (id: string) => string[]): void {
  const { ses } = api
  const hub = requestHub(ses)
  const name = 'extension-optional-hosts'
  const urls = ['https://*/*', 'http://*/*']
  const allowed = new Map<string, (url: string) => boolean>()
  const pending = new Map<number, { id: string; url: string }>()
  const finish = ({ id }: { id: number }): void => { pending.delete(id) }
  const owner = (details: Electron.OnBeforeRequestListenerDetails | Electron.OnHeadersReceivedListenerDetails): string | undefined => {
    if (api.disposed || details.resourceType !== 'xhr' || !/^https?:\/\//.test(details.url)) return
    const id = /^chrome-extension:\/\/([a-p]{32})$/.exec(details.initiatorOrigin ?? '')?.[1]
    if (id && allowed.get(id)?.(details.url)) return id
  }
  const before = (details: Electron.OnBeforeRequestListenerDetails): void => {
    // A redirect reuses the request ID. A grant for its source says nothing about the destination.
    finish(details)
    const id = owner(details)
    if (!id) return
    if (pending.size >= 4096) pending.delete(pending.keys().next().value!)
    pending.set(details.id, { id, url: details.url })
  }
  const headers = (details: Electron.OnHeadersReceivedListenerDetails): { responseHeaders: Record<string, string[]> } | undefined => {
    const request = pending.get(details.id)
    finish(details)
    if (!request || request.url !== details.url || request.id !== owner(details)) return
    const responseHeaders = { ...details.responseHeaders }
    for (const key of Object.keys(responseHeaders)) {
      if (/^access-control-allow-(origin|credentials)$/i.test(key)) delete responseHeaders[key]
    }
    responseHeaders['Access-Control-Allow-Origin'] = [details.initiatorOrigin!]
    responseHeaders['Access-Control-Allow-Credentials'] = ['true']
    return { responseHeaders }
  }
  let watching = false
  const sync = (): void => {
    const wanted = allowed.size > 0
    if (watching === wanted) return
    watching = wanted
    hub.set('beforeRequest', name, wanted ? before : null, urls, ['xhr'])
    hub.set('headersReceived', name, wanted ? headers : null, urls, ['xhr'])
    hub.set('completed', name, wanted ? finish : null, urls, ['xhr'])
    hub.set('errorOccurred', name, wanted ? finish : null, urls, ['xhr'])
  }
  const refresh = (id: string, extension?: Electron.Extension): void => {
    allowed.delete(id)
    for (const [key, request] of pending) if (request.id === id) pending.delete(key)
    const origins = granted(id)
    if (extension && origins.length) {
      const required = declaredPermissions(extension).origins
      allowed.set(id, url => matchesAny(origins, url) && !matchesAny(required, url) && api.canAccess(extension, url))
    }
    sync()
  }
  const load = (_event: Electron.Event, extension: Electron.Extension): void => refresh(extension.id, extension)
  const unload = (_event: Electron.Event, extension: Electron.Extension): void => refresh(extension.id)
  ses.extensions.on('extension-loaded', load)
  ses.extensions.on('extension-unloaded', unload)
  api.onAccessChanged(id => {
    if (id) refresh(id, api.extension(id))
    else for (const ext of ses.extensions.getAllExtensions()) refresh(ext.id, ext)
  })
  api.onDispose(() => {
    ses.extensions.off('extension-loaded', load)
    ses.extensions.off('extension-unloaded', unload)
    pending.clear()
    allowed.clear()
    sync()
  })
}
