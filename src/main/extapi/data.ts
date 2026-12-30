import { app, shell, WebContentsView, type Session, type WebContents } from 'electron'
import { existsSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, normalize, sep } from 'node:path'
import { registrableDomain } from '@shared/domains'
import { downloadClaims, downloadItem, downloadUiHidden, downloadWatchers, uniquePath, type DownloadClaim, type DownloadHandle } from '../profiles'
import { requestHub, type BeforeSendHeadersDetails } from '../requestHub'
import { store } from '../store'
import { duringUserGesture, type ExtApi } from './core'
import { openDownload } from '../downloadSecurity'
import { prepareExtensionDownload } from '../networkAccess'
import type { TabsApi } from './tabs'

/**
 * chrome.cookies and chrome.downloads.
 *
 * Cookies are the session's, shown to an extension only for the sites it has host access to (as Chrome does).
 * Downloads are OpenArc's own (src/main/profiles.ts), given Chrome's numeric ids and its DownloadItem shape, and
 * remembered across launches as Chrome's download history is.
 */

type Json = Record<string, unknown>

interface Rec {
  id: number
  /** OpenArc's id for the download. */
  uid: string
  url: string
  finalUrl: string
  referrer: string
  /** The file's full path; empty until it is decided. */
  filename: string
  mime: string
  startTime: string
  endTime?: string
  state: 'in_progress' | 'interrupted' | 'complete'
  paused: boolean
  canResume: boolean
  error?: string
  bytesReceived: number
  totalBytes: number
  fileSize: number
  exists: boolean
  byExtensionId?: string
  byExtensionName?: string
}
interface Asked {
  url: string
  extension: Electron.Extension
  options: { filename?: string; conflictAction?: string; saveAs?: boolean }
  resolve(id: number): void
  reject(err: Error): void
  timer: NodeJS.Timeout
  /** An unattached WebContentsView can be collected even while its page is still referenced. */
  loader?: { view: WebContentsView; page: WebContents }
  release?: () => void
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** The request headers Chromium keeps for itself (net::HttpUtil::IsSafeHeader). */
const UNSAFE_HEADERS = new Set(['accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'access-control-request-private-network', 'connection', 'content-length', 'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer', 'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'user-agent', 'via'])
const METHOD_OVERRIDES = ['x-http-method', 'x-http-method-override', 'x-method-override']
function unsafeHeader(name: string, value: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith('proxy-') || lower.startsWith('sec-') || UNSAFE_HEADERS.has(lower)) return true
  return METHOD_OVERRIDES.includes(lower) && value.split(',').some((method) => ['CONNECT', 'TRACE', 'TRACK'].includes(method.trim().toUpperCase()))
}

/** What Chrome maps the common file extensions to (net/base/mime_util), for a server that says only `application/octet-stream`. */
const MIME_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain', text: 'text/plain', html: 'text/html', htm: 'text/html', shtml: 'text/html', css: 'text/css', csv: 'text/csv', xml: 'text/xml', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', xhtml: 'application/xhtml+xml', wasm: 'application/wasm',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mpeg', m4a: 'audio/x-m4a', wav: 'audio/wav', flac: 'audio/flac', oga: 'audio/ogg', opus: 'audio/ogg',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', ogm: 'video/ogg', ogg: 'audio/ogg', mov: 'video/quicktime', avi: 'video/x-msvideo',
  woff: 'application/font-woff', woff2: 'application/font-woff2', apk: 'application/vnd.android.package-archive', crx: 'application/x-chrome-extension'
}
const GENERIC_MIMES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/unknown', 'unknown/unknown'])
/** Chrome reports the type the target file's extension means when the server said only "bytes". */
function downloadMime(served: string, filename: string): string {
  if (!GENERIC_MIMES.has(served.toLowerCase())) return served
  const dot = filename.lastIndexOf('.')
  const mapped = dot >= 0 ? MIME_BY_EXTENSION[filename.slice(dot + 1).toLowerCase()] : undefined
  return mapped ?? served
}

const pendingDownloadSaves = new Set<() => void>()

export function flushExtensionDownloads(): void {
  for (const flush of pendingDownloadSaves) flush()
}

export function setupData(api: ExtApi, tabsApi: TabsApi): void {
  const { ses } = api
  const handle: ExtApi['handle'] = (name, callback) => {
    const permission = name.split('.')[0]
    api.handle(name, (event, ...args) => {
      if (!api.has(event.extension, permission)) throw new Error(`Missing ${permission} permission`)
      return callback(event, ...args)
    })
  }
  const sendDownload = (name: string, ...args: unknown[]): void => api.sendEach(name, (extension) => api.has(extension, 'downloads') ? args : null)

  // -------------------------------------------------------------------------
  // cookies
  // -------------------------------------------------------------------------

  api.own('cookies.')
  const cookieOut = (c: Electron.Cookie): Json => ({
    name: c.name,
    value: c.value,
    domain: c.domain ?? '',
    hostOnly: !!c.hostOnly,
    path: c.path ?? '/',
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    sameSite: c.sameSite ?? 'unspecified',
    session: !!c.session,
    ...(!c.session && c.expirationDate !== undefined ? { expirationDate: c.expirationDate } : {}),
    storeId: '0'
  })
  const cookieUrl = (c: Electron.Cookie): string => `${c.secure ? 'https' : 'http'}://${(c.domain ?? '').replace(/^\./, '')}${c.path ?? '/'}`
  const checked = (extension: Electron.Extension, details: { url?: string; storeId?: string } | undefined): string => {
    const url = details?.url
    if (typeof url !== 'string' || !/^(https?|file|wss?):/i.test(url) || !URL.canParse(url)) throw new Error(`Invalid url: "${url}".`)
    if (details!.storeId !== undefined && details!.storeId !== '0') throw new Error(`Invalid cookie store id: "${details!.storeId}".`)
    if (!api.canAccess(extension, url)) throw new Error(`No host permissions for cookies at url: "${url}".`)
    return url
  }
  /** Chrome's order: the longest path first, then the oldest. */
  const byPath = (a: Electron.Cookie, b: Electron.Cookie): number => (b.path ?? '').length - (a.path ?? '').length
  handle('cookies.get', async ({ extension }, details: { url?: string; name?: string; storeId?: string }) => {
    const url = checked(extension, details)
    const found = (await ses.cookies.get({ url, name: details.name ?? '' })).filter((c) => c.name === (details.name ?? '')).sort(byPath)
    return found.length ? cookieOut(found[0]) : null
  })
  handle('cookies.getAll', async ({ extension }, details: { url?: string; name?: string; domain?: string; path?: string; secure?: boolean; session?: boolean; storeId?: string } = {}) => {
    if (details.storeId !== undefined && details.storeId !== '0') throw new Error(`Invalid cookie store id: "${details.storeId}".`)
    if (details.url !== undefined && !URL.canParse(details.url)) throw new Error(`Invalid url: "${details.url}".`)
    const filter: Electron.CookiesGetFilter = {}
    if (details.url !== undefined) filter.url = details.url
    if (details.name !== undefined) filter.name = details.name
    if (details.domain !== undefined) filter.domain = details.domain
    if (details.path !== undefined) filter.path = details.path
    if (details.secure !== undefined) filter.secure = details.secure
    if (details.session !== undefined) filter.session = details.session
    const wanted = details.domain?.replace(/^\./, '').toLowerCase()
    return (await ses.cookies.get(filter))
      .filter((c) => {
        const domain = (c.domain ?? '').replace(/^\./, '').toLowerCase()
        if (wanted !== undefined && domain !== wanted && !domain.endsWith(`.${wanted}`)) return false
        if (details.name !== undefined && c.name !== details.name) return false
        if (details.path !== undefined && c.path !== details.path) return false
        return api.canAccess(extension, cookieUrl(c))
      })
      .sort(byPath)
      .map(cookieOut)
  })
  handle('cookies.set', async ({ extension }, details: { url?: string; name?: string; value?: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expirationDate?: number; storeId?: string }) => {
    const url = checked(extension, details)
    const name = details.name ?? ''
    try {
      await ses.cookies.set({
        url,
        name,
        value: details.value ?? '',
        ...(details.domain !== undefined ? { domain: details.domain } : {}),
        ...(details.path !== undefined ? { path: details.path } : {}),
        ...(details.secure !== undefined ? { secure: details.secure } : {}),
        ...(details.httpOnly !== undefined ? { httpOnly: details.httpOnly } : {}),
        ...(details.expirationDate !== undefined ? { expirationDate: details.expirationDate } : {}),
        ...(details.sameSite !== undefined ? { sameSite: details.sameSite as 'unspecified' | 'no_restriction' | 'lax' | 'strict' } : {})
      })
    } catch {
      throw new Error(`Failed to parse or set cookie named "${name}".`)
    }
    const found = (await ses.cookies.get({ url, name })).filter((c) => c.name === name && (details.path === undefined || c.path === details.path)).sort(byPath)
    return found.length ? cookieOut(found[0]) : null
  })
  handle('cookies.remove', async ({ extension }, details: { url?: string; name?: string; storeId?: string }) => {
    const url = checked(extension, details)
    await ses.cookies.remove(url, details.name ?? '')
    return { url, name: details.name ?? '', storeId: '0' }
  })
  handle('cookies.getAllCookieStores', () => [{ id: '0', tabIds: tabsApi.ids() }])
  handle('cookies.getPartitionKey', (_event, details: { tabId?: number; frameId?: number } = {}) => {
    if (typeof details.tabId !== 'number') throw new Error('Either documentId or tabId must be specified.')
    tabsApi.tab(details.tabId)
    const wc = tabsApi.contents(details.tabId)
    const site = (url: string): string => {
      const parsed = URL.canParse(url) ? new URL(url) : null
      return parsed && /^https?:$/.test(parsed.protocol) ? `${parsed.protocol}//${registrableDomain(url)}` : ''
    }
    if (!wc) return { partitionKey: {} }
    const frames = wc.mainFrame.framesInSubtree
    const frame = !details.frameId ? wc.mainFrame : frames.find((f) => f.frameTreeNodeId === details.frameId)
    if (!frame) throw new Error('Invalid frameId.')
    const top = site(wc.mainFrame.url)
    let crossSite = false
    for (let f: Electron.WebFrameMain | null = frame; f; f = f.parent) if (site(f.url) !== top) crossSite = true
    return { partitionKey: top ? { topLevelSite: top, hasCrossSiteAncestor: crossSite } : {} }
  })
  const CAUSES: Record<string, string> = { inserted: 'explicit', 'inserted-no-change-overwrite': 'overwrite', 'inserted-no-value-change-overwrite': 'overwrite', 'expired-overwrite': 'expired_overwrite' }
  ses.cookies.on('changed', (_event, cookie, cause, removed) => {
    if (!api.listened('cookies.onChanged')) return
    const info = { removed, cookie: cookieOut(cookie), cause: CAUSES[cause] ?? cause }
    const url = cookieUrl(cookie)
    api.sendEach('cookies.onChanged', (extension) => (api.has(extension, 'cookies') && api.canAccess(extension, url) ? [info] : null))
  })

  // -------------------------------------------------------------------------
  // downloads
  // -------------------------------------------------------------------------

  const kept = api.file<{ next: number; items: Rec[] }>('extension-downloads.json', { next: 1, items: [] })
  const recs = new Map<number, Rec>()
  // Extensions get a live ID immediately, but a Save sheet has no file to restore.
  const awaitingPath = new WeakSet<Rec>()
  for (const rec of kept.data.items) {
    // Persisted history has no live Electron DownloadItem to resume.
    if (rec.state === 'in_progress') Object.assign(rec, { state: 'interrupted', error: 'CRASH' })
    rec.canResume = false
    rec.paused = false
    recs.set(rec.id, rec)
  }
  let saving: NodeJS.Timeout | null = null
  const flush = (): void => {
    pendingDownloadSaves.delete(flush)
    if (!saving) return
    clearTimeout(saving)
    saving = null
    if (api.disposed) return
    try {
      kept.data.items = [...recs.values()].filter(rec => !awaitingPath.has(rec)).slice(-300)
      kept.save()
    } catch {
      console.warn('Could not save extension download history')
    }
  }
  const save = (): void => {
    if (api.disposed || saving) return
    pendingDownloadSaves.add(flush)
    saving = setTimeout(flush, 500)
  }
  const forget = (rec: Rec): void => {
    if (!recs.delete(rec.id)) return
    sendDownload('downloads.onErased', rec.id)
    save()
  }
  const handles = new Map<number, DownloadHandle>()
  const present = (rec: Rec): Json => {
    const { uid: _uid, ...rest } = rec
    return { ...rest, incognito: false, danger: 'safe' }
  }
  const SILENT = new Set(['bytesReceived', 'estimatedEndTime', 'uid', 'id'])
  /** Changes a record and tells the extensions what changed, as `downloads.onChanged` does. */
  const change = (rec: Rec, patch: Partial<Rec>): void => {
    if (api.disposed || !recs.has(rec.id)) return
    const delta: Json = { id: rec.id }
    for (const [key, value] of Object.entries(patch) as [keyof Rec, unknown][]) {
      if (rec[key] === value) continue
      if (!SILENT.has(key)) delta[key] = { ...(rec[key] !== undefined ? { previous: rec[key] } : {}), ...(value !== undefined ? { current: value } : {}) }
      if (value === undefined) delete rec[key]
      else (rec as unknown as Json)[key] = value
    }
    if (Object.keys(delta).length > 1) {
      sendDownload('downloads.onChanged', delta)
      save()
    }
  }
  const downloadsDir = (): string => store.state.settings.downloadPath ?? app.getPath('downloads')
  /** A path below the downloads folder for a name an extension gave, or null when it would leave the folder. */
  const inside = (name: unknown): string | null => {
    if (typeof name !== 'string' || !name || name.includes('\0') || isAbsolute(name) || /^[a-z]:/i.test(name)) return null
    if (name.split(sep).includes('..') || name === '.' || name.endsWith(sep + '.')) return null
    const clean = normalize(name)
    if (clean.startsWith('..') || clean.endsWith(sep)) return null
    return clean
  }
  const placed = (name: string, conflict: string | undefined): string => {
    const target = join(downloadsDir(), name)
    if (conflict === 'overwrite') return target
    const cut = target.lastIndexOf(sep)
    return uniquePath(target.slice(0, cut), target.slice(cut + 1))
  }

  // Chrome sends a download an extension starts with the fetch metadata of a cross-site navigation.
  const hub = requestHub(ses)
  const asked: Asked[] = []
  const downloadHeaders = (details: BeforeSendHeadersDetails): { requestHeaders: Record<string, string> } | undefined => {
    if (details.resourceType !== 'other' || !asked.some(({ loader }) => loader && !loader.page.isDestroyed() && loader.page.id === details.webContentsId)) return
    const requestHeaders = { ...details.requestHeaders }
    for (const name of Object.keys(requestHeaders)) if (name.toLowerCase().startsWith('sec-fetch-')) delete requestHeaders[name]
    requestHeaders['Sec-Fetch-Site'] = 'cross-site'
    requestHeaders['Sec-Fetch-Mode'] = 'navigate'
    requestHeaders['Sec-Fetch-Dest'] = 'empty'
    return { requestHeaders }
  }

  // An unscoped header listener would otherwise send every site's subresources through main.
  const takeRequest = (index: number): void => {
    const [request] = asked.splice(index, 1)
    clearTimeout(request.timer)
    request.release?.()
    request.release = undefined
    if (!asked.length) {
      hub.set('beforeSendHeaders', 'extension-downloads', null)
    }
  }
  const closeLoader = (request: Asked): void => {
    const page = request.loader?.page
    request.loader = undefined
    if (page && !page.isDestroyed()) page.close()
  }
  const fail = (request: Asked, error = new Error('NETWORK_FAILED')): void => {
    const at = asked.indexOf(request)
    if (at < 0) return
    takeRequest(at)
    request.reject(error)
    closeLoader(request)
  }
  const claimed = new WeakMap<Electron.DownloadItem, Asked>()
  const claim = (from: Session, item: Electron.DownloadItem, source: WebContents | null): DownloadClaim | undefined => {
    if (from !== ses) return undefined
    const chain = item.getURLChain()
    const at = asked.findIndex((a) => a.loader ? a.loader.page === source : !source && (a.url === chain[0] || a.url === item.getURL()))
    if (at < 0) return undefined
    const request = asked[at]
    const name = !request.options.saveAs && inside(request.options.filename)
    let path: string | undefined
    try {
      if (name) path = placed(name, request.options.conflictAction)
    } catch {
      fail(request, new Error('FILE_FAILED'))
      return { cancel: true }
    }
    takeRequest(at)
    claimed.set(item, request)
    const page = request.loader?.page
    // The request is on its way: nothing is left to rewrite. The page stays until the file is in, then goes.
    if (page && !page.isDestroyed()) {
      if (page.debugger.isAttached()) page.debugger.detach()
      item.once('done', () => closeLoader(request))
    }
    if (request.options.saveAs) return { ask: true }
    return {
      path,
      onSaveFailed() {
        if (!claimed.delete(item)) return
        request.reject(new Error('FILE_FAILED'))
        closeLoader(request)
      }
    }
  }
  api.track(downloadClaims, claim)

  const suggestions = new Map<string, { left: Set<string>; picked: { filename?: string; conflictAction?: string } | null; done(): void }>()
  api.onDispose(() => {
    for (const suggestion of suggestions.values()) suggestion.done()
  })
  let tokens = 0
  handle('downloads.suggest', ({ extension }, token: string, suggestion: { filename?: string; conflictAction?: string } | null) => {
    const wait = suggestions.get(token)
    if (!wait || !wait.left.delete(extension.id)) return
    if (suggestion && typeof suggestion === 'object' && inside(suggestion.filename)) wait.picked = suggestion
    if (!wait.left.size) wait.done()
  })

  const watch = (from: Session, handle: DownloadHandle): void => {
    if (from !== ses) return
    const { item } = handle
    const request = claimed.get(item)
    claimed.delete(item)
    const chain = item.getURLChain()
    const interrupted = item.getState() === 'interrupted'
    const rec: Rec = {
      id: kept.data.next++,
      uid: handle.id,
      url: chain[0] ?? item.getURL(),
      finalUrl: item.getURL(),
      referrer: '',
      filename: '',
      mime: downloadMime(item.getMimeType(), item.getFilename()),
      startTime: new Date(item.getStartTime() * 1000).toISOString(),
      state: interrupted ? 'interrupted' : 'in_progress',
      ...(interrupted ? { error: 'NETWORK_FAILED' } : {}),
      paused: !interrupted && item.isPaused(),
      canResume: item.canResume(),
      bytesReceived: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes() || -1,
      fileSize: item.getTotalBytes() || -1,
      exists: true,
      ...(request ? { byExtensionId: request.extension.id, byExtensionName: request.extension.name } : {})
    }
    if (!handle.path()) awaitingPath.add(rec)
    recs.set(rec.id, rec)
    handles.set(rec.id, handle)
    save()
    sendDownload('downloads.onCreated', present(rec))
    request?.resolve(rec.id)

    // The name: extensions that listen for onDeterminingFilename may give another one, below the downloads folder.
    const listening = handle.path() ? api.listening('downloads.onDeterminingFilename').filter((id) => {
      const extension = api.extension(id)
      return extension && api.has(extension, 'downloads')
    }) : []
    const deciding = !listening.length
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const token = `${++tokens}`
          const timer = setTimeout(() => wait.done(), 5000)
          const wait = {
            left: new Set(listening),
            picked: null as { filename?: string; conflictAction?: string } | null,
            done: (): void => {
              clearTimeout(timer)
              suggestions.delete(token)
              const name = wait.picked && inside(wait.picked.filename)
              // History may have been cleared before the store broadcasts the removal.
              if (name && !api.disposed && recs.has(rec.id) && store.state.downloads.some(d => d.id === rec.uid)) {
                try {
                  if (item.getState() !== 'cancelled' && item.getState() !== 'interrupted') handle.moveTo(placed(name, wait.picked!.conflictAction))
                } catch {
                  // An unusable extension suggestion leaves the original destination intact.
                }
              }
              resolve()
            }
          }
          suggestions.set(token, wait)
          sendDownload('downloads.onDeterminingFilename', token, { ...present(rec), filename: item.getFilename() })
        })
    let named = false
    const name = (): void => {
      if (named || api.disposed || !recs.has(rec.id) || !handle.path()) return
      named = true
      awaitingPath.delete(rec)
      change(rec, { filename: handle.path() })
    }
    void deciding.then(name)

    const read = (): Partial<Rec> => ({
      finalUrl: item.getURL(),
      mime: downloadMime(item.getMimeType(), handle.path() || item.getFilename()),
      paused: item.isPaused(),
      canResume: item.canResume(),
      bytesReceived: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes() || -1,
      fileSize: item.getTotalBytes() || -1
    })
    item.on('updated', (_e, state) => {
      // Asked where to save: the path is there once the user has picked it.
      if (!listening.length) name()
      // Resumable interruptions arrive as updates. Keep the live handle until done.
      if (state === 'interrupted') change(rec, { ...read(), state: 'interrupted', paused: false, error: 'NETWORK_FAILED' })
      else if (rec.state === 'interrupted') change(rec, { ...read(), state: 'in_progress', error: undefined })
      else change(rec, read())
    })
    item.once('done', (_e, state) => {
      void Promise.all([deciding, handle.finalizing]).then(() => {
        handles.delete(rec.id)
        if (api.disposed || !recs.has(rec.id)) return
        name()
        const endTime = new Date().toISOString()
        if (state === 'completed') change(rec, { ...read(), filename: handle.path(), totalBytes: item.getReceivedBytes(), fileSize: item.getReceivedBytes(), paused: false, canResume: false, endTime, state: 'complete', error: undefined })
        else change(rec, { ...read(), paused: false, canResume: false, endTime, state: 'interrupted', error: state === 'cancelled' ? 'USER_CANCELED' : 'NETWORK_FAILED' })
        const hadNoPath = awaitingPath.delete(rec)
        if (state === 'cancelled' && hadNoPath) forget(rec)
      })
    })
  }
  api.track(downloadWatchers, watch)

  /** Records whose download the user cleared from OpenArc's list are gone for extensions too. */
  let lastDownloads = store.state.downloads
  api.onDispose(store.onChange(() => {
    if (store.state.downloads === lastDownloads) return
    lastDownloads = store.state.downloads
    if (!recs.size) return
    const live = new Set(lastDownloads.map((d) => d.id))
    for (const rec of recs.values()) {
      // A Save sheet has no row yet. A completed file awaiting a name still has a handle.
      if (live.has(rec.uid) || awaitingPath.has(rec) || downloadItem(rec.uid)) continue
      forget(rec)
    }
  }))
  api.onDispose(() => {
    if (saving) clearTimeout(saving)
    pendingDownloadSaves.delete(flush)
  })

  const byId = (id: unknown): Rec => {
    const rec = typeof id === 'number' ? recs.get(id) : undefined
    if (!rec) throw new Error('Invalid downloadId')
    return rec
  }
  const time = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'string' ? (/^\d+$/.test(value) ? Number(value) : Date.parse(value)) : NaN)
  const search = (query: Json = {}): Rec[] => {
    const regex = (source: unknown): RegExp | null => {
      try {
        return typeof source === 'string' ? new RegExp(source) : null
      } catch {
        throw new Error('Invalid regular expression')
      }
    }
    const urlRegex = regex(query.urlRegex)
    const finalUrlRegex = regex(query.finalUrlRegex)
    const filenameRegex = regex(query.filenameRegex)
    const terms = Array.isArray(query.query) ? query.query.filter((t): t is string => typeof t === 'string' && !!t).map((t) => t.toLowerCase()) : []
    const EXACT = ['url', 'finalUrl', 'filename', 'mime', 'state', 'paused', 'error', 'bytesReceived', 'totalBytes', 'fileSize', 'startTime', 'endTime'] as const
    const target = typeof query.id === 'number' ? recs.get(query.id) : undefined
    const candidates = query.id == null ? [...recs.values()] : target ? [target] : []
    let out = candidates.filter((rec) => {
      for (const key of EXACT) if (query[key] !== undefined && query[key] !== null && rec[key] !== query[key]) return false
      if (query.danger !== undefined && query.danger !== 'safe') return false
      if (urlRegex && !urlRegex.test(rec.url)) return false
      if (finalUrlRegex && !finalUrlRegex.test(rec.finalUrl)) return false
      if (filenameRegex && !filenameRegex.test(rec.filename)) return false
      if (terms.length) {
        const text = `${rec.url}\n${rec.finalUrl}\n${rec.filename}`.toLowerCase()
        for (const term of terms) if (term.startsWith('-') ? text.includes(term.slice(1)) : !text.includes(term)) return false
      }
      if (query.startedBefore !== undefined || query.startedAfter !== undefined) {
        const started = Date.parse(rec.startTime)
        if (query.startedBefore !== undefined && !(started < time(query.startedBefore))) return false
        if (query.startedAfter !== undefined && !(started > time(query.startedAfter))) return false
      }
      if (query.endedBefore !== undefined || query.endedAfter !== undefined) {
        const ended = rec.endTime ? Date.parse(rec.endTime) : NaN
        if (query.endedBefore !== undefined && !(ended < time(query.endedBefore))) return false
        if (query.endedAfter !== undefined && !(ended > time(query.endedAfter))) return false
      }
      if (typeof query.totalBytesGreater === 'number' && !(rec.totalBytes > query.totalBytesGreater)) return false
      if (typeof query.totalBytesLess === 'number' && !(rec.totalBytes < query.totalBytesLess)) return false
      // Check for external deletion only after the in-memory filters, before filtering by exists.
      if (rec.state === 'complete' && rec.exists && rec.filename && !existsSync(rec.filename)) change(rec, { exists: false })
      return query.exists == null || rec.exists === query.exists
    })
    const order = Array.isArray(query.orderBy) && query.orderBy.length ? (query.orderBy as string[]) : ['-startTime']
    out = out.sort((a, b) => {
      for (const word of order) {
        const down = word.startsWith('-')
        const key = (down ? word.slice(1) : word) as keyof Rec
        const x = a[key] ?? ''
        const y = b[key] ?? ''
        if (x !== y) return (x < y ? -1 : 1) * (down ? -1 : 1)
      }
      return b.id - a.id
    })
    return out.slice(0, typeof query.limit === 'number' && query.limit > 0 ? query.limit : 1000)
  }

  /**
   * Electron starts a download with a plain GET. A request with a method or a body goes out through a hidden page of
   * its own, where the DevTools protocol rewrites it on its way: Chromium's download of it is the same one, sent as asked.
   */
  const sendThroughPage = async (request: Asked, url: string, method: string, body: string | undefined, headers: Record<string, string>): Promise<void> => {
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true } })
    const wc = view.webContents
    request.loader = { view, page: wc }
    const debug = wc.debugger
    let releaseNetwork: (() => void) | undefined
    const failed = (): void => fail(request)
    let first = true
    const message = async (_event: Electron.Event, name: string, params: { requestId?: string }): Promise<void> => {
      if (name === 'Fetch.requestPaused') {
        // A redirect's next request is Chromium's to make: it keeps the method and the body, or drops them, by the status.
        const rewrite = first ? { method, ...(body !== undefined ? { postData: Buffer.from(body, 'utf8').toString('base64') } : {}) } : {}
        first = false
        try {
          await debug.sendCommand('Fetch.continueRequest', { requestId: params.requestId, ...rewrite })
        } catch {
          failed()
        }
      } else if (name === 'Network.loadingFailed') failed()
    }
    wc.once('destroyed', failed)
    wc.once('render-process-gone', failed)
    request.release = () => {
      releaseNetwork?.()
      wc.off('destroyed', failed)
      wc.off('render-process-gone', failed)
      debug.off('message', message)
      debug.off('detach', failed)
    }
    await wc.loadURL('about:blank')
    if (!asked.includes(request)) return
    debug.attach('1.3')
    debug.on('message', message)
    debug.once('detach', failed)
    await debug.sendCommand('Network.enable')
    if (!asked.includes(request)) return
    await debug.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
    if (!asked.includes(request)) return
    releaseNetwork = prepareExtensionDownload(wc, request.url, target => {
      const extension = !api.disposed && api.extension(request.extension.id)
      return !!extension && api.has(extension, 'downloads') && api.canAccess(extension, target)
    })
    wc.downloadURL(url, Object.keys(headers).length ? { headers } : undefined)
  }
  let pendingOpen: { id: string } | undefined
  const canOpen = (id: string): boolean => {
    const extension = !api.disposed && api.extension(id)
    return !!extension && api.has(extension, 'downloads') && api.has(extension, 'downloads.open')
  }
  const abandon = (id?: string): void => {
    if (!id || pendingOpen?.id === id) pendingOpen = undefined
    for (const request of [...asked]) {
      if (id && request.extension.id !== id) continue
      fail(request, new Error('USER_CANCELED'))
    }
  }
  api.onDispose(abandon)
  api.onForget(abandon)
  api.onAccessChanged(id => {
    if (pendingOpen && (!id || pendingOpen.id === id) && !canOpen(pendingOpen.id)) pendingOpen = undefined
    for (const request of [...asked]) {
      if (id && request.extension.id !== id) continue
      const extension = api.extension(request.extension.id)
      if (!extension || !api.has(extension, 'downloads')) abandon(request.extension.id)
    }
  })

  const INVOCATION = "Error in invocation of downloads.download(downloads.DownloadOptions options, optional function callback): Error at parameter 'options': "
  handle('downloads.download', ({ extension }, options: { url?: string; filename?: string; conflictAction?: string; saveAs?: boolean; method?: string; headers?: { name: string; value: string }[]; body?: string } = {}) => {
    // What Chrome's bindings refuse before the call is made.
    const list = options.headers ?? []
    if (!Array.isArray(list)) throw new Error(`${INVOCATION}Error at property 'headers': Invalid type: expected array, found ${typeof list}.`)
    list.forEach((header, i) => {
      const at = `${INVOCATION}Error at property 'headers': Error at index ${i}: `
      if (!header || typeof header !== 'object') throw new Error(`${at}Invalid type: expected object, found ${header === null ? 'null' : typeof header}.`)
      const extra = Object.keys(header).find((key) => key !== 'name' && key !== 'value')
      if (extra) throw new Error(`${at}Unexpected property: '${extra}'.`)
      for (const key of ['name', 'value'] as const) {
        if (header[key] === undefined) throw new Error(`${at}Missing required property '${key}'.`)
        if (typeof header[key] !== 'string') throw new Error(`${at}Error at property '${key}': Invalid type: expected string, found ${typeof header[key]}.`)
      }
    })
    if (options.method !== undefined && options.method !== 'GET' && options.method !== 'POST') throw new Error(`${INVOCATION}Error at property 'method': Value must be one of GET, POST.`)
    if (options.body !== undefined && typeof options.body !== 'string') throw new Error(`${INVOCATION}Error at property 'body': Invalid type: expected string, found ${typeof options.body}.`)

    const url = options.url
    if (typeof url !== 'string' || !URL.canParse(url) || !/^(https?|ftp|file|data|blob):/i.test(url)) throw new Error('Invalid URL')
    if (options.filename !== undefined && !inside(options.filename)) throw new Error('Invalid filename')
    const headers: Record<string, string> = {}
    for (const { name, value } of list) {
      if (!HEADER_NAME.test(name)) throw new Error('Invalid request header name')
      if (unsafeHeader(name, value)) throw new Error('Unsafe request header name')
      if (/[\0\r\n]/.test(value)) throw new Error('Invalid request header value')
      headers[name] = value
    }
    const method = options.method ?? 'GET'
    return new Promise<number>((resolve, reject) => {
      const request: Asked = {
        url: new URL(url).href,
        extension,
        options: { filename: options.filename, conflictAction: options.conflictAction, saveAs: options.saveAs },
        resolve,
        reject,
        timer: setTimeout(() => fail(request), 60000)
      }
      asked.push(request)
      if (asked.length === 1) hub.set('beforeSendHeaders', 'extension-downloads', downloadHeaders)
      // A session-level download names no initiator, so its Sec-Fetch-Site would be "none"; Chrome sends an
      // extension's download as a cross-site navigation, which the hidden page's matches. Blob URLs belong to the
      // page that made them and other schemes carry no fetch metadata: those go the direct way.
      if (method === 'GET' && options.body === undefined && !/^https?:/i.test(url)) {
        try {
          ses.downloadURL(url, Object.keys(headers).length ? { headers } : undefined)
        } catch {
          fail(request)
        }
        return
      }
      sendThroughPage(request, url, method, options.body, headers).catch((err: Error) => fail(request, new Error(`OpenArc could not send the request: ${err.message}`)))
    })
  })
  handle('downloads.search', (_event, query: Json) => search(query ?? {}).map(present))
  handle('downloads.pause', (_event, id: number) => {
    const rec = byId(id)
    const item = downloadItem(rec.uid)
    if (rec.state !== 'in_progress' || !item) throw new Error('Download must be in progress')
    item.pause()
    change(rec, { paused: true, canResume: true })
  })
  handle('downloads.resume', (_event, id: number) => {
    const rec = byId(id)
    const item = downloadItem(rec.uid)
    if (!item || !(rec.paused || item.canResume())) throw new Error('DownloadItem.canResume must be true')
    item.resume()
    if (item.getState() === 'progressing') change(rec, { state: 'in_progress', error: undefined, paused: false, canResume: false })
  })
  handle('downloads.cancel', (_event, id: number) => {
    const rec = byId(id)
    if (handles.has(rec.id)) downloadItem(rec.uid)?.cancel()
  })
  handle('downloads.getFileIcon', async (_event, id: number, options?: { size?: number }) => {
    const rec = byId(id)
    if (!rec.filename) throw new Error('Filename not yet determined')
    return (await app.getFileIcon(rec.filename, { size: options?.size === 16 ? 'small' : 'normal' })).toDataURL()
  })
  const finished = (id: number): Rec => {
    const rec = byId(id)
    if (rec.state !== 'complete') throw new Error('Download must be complete')
    return rec
  }
  handle('downloads.open', async ({ extension }, id: number) => {
    if (!api.has(extension, 'downloads.open')) throw new Error('Missing downloads.open permission')
    if (!duringUserGesture(ses, extension.id)) throw new Error('This function must be called during a user gesture')
    const rec = finished(id)
    if (pendingOpen) throw new Error('Another download is waiting for confirmation')
    const path = rec.filename
    const request = { id: extension.id }
    pendingOpen = request
    try {
      const failed = await openDownload(path, {
        session: ses, url: rec.finalUrl, mimeType: rec.mime, extension: extension.name || extension.id,
        current: () => pendingOpen === request && canOpen(extension.id) && recs.get(id) === rec && rec.exists && rec.filename === path
      })
      if (failed) throw new Error(failed)
    } finally {
      if (pendingOpen === request) pendingOpen = undefined
    }
  })
  handle('downloads.show', (_event, id: number) => {
    const rec = byId(id)
    if (rec.filename) shell.showItemInFolder(rec.filename)
  })
  handle('downloads.showDefaultFolder', () => void shell.openPath(downloadsDir()))
  handle('downloads.erase', (_event, query: Json) => {
    const gone = search(query ?? {})
    for (const rec of gone) {
      recs.delete(rec.id)
      if (handles.delete(rec.id)) downloadItem(rec.uid)?.cancel()
    }
    if (gone.length) {
      const uids = new Set(gone.map((rec) => rec.uid))
      store.update((s) => (s.downloads = s.downloads.filter((d) => !uids.has(d.id))))
      store.retireBackup()
      for (const rec of gone) sendDownload('downloads.onErased', rec.id)
      save()
    }
    return gone.map((rec) => rec.id)
  })
  handle('downloads.removeFile', (_event, id: number) => {
    const rec = finished(id)
    if (!rec.exists || !existsSync(rec.filename)) {
      change(rec, { exists: false })
      throw new Error('Download file already deleted')
    }
    try {
      unlinkSync(rec.filename)
    } catch {
      throw new Error('Unable to remove file')
    }
    change(rec, { exists: false })
  })
  handle('downloads.acceptDanger', (_event, id: number) => {
    byId(id)
    // OpenArc marks no download as dangerous.
    throw new Error('Download must be dangerous')
  })
  const showNotices = ({ extension }: { extension: Electron.Extension }, enabled: boolean): void => void (enabled ? downloadUiHidden.delete(extension.id) : downloadUiHidden.add(extension.id))
  handle('downloads.setShelfEnabled', (event, enabled: boolean) => showNotices(event, enabled !== false))
  handle('downloads.setUiOptions', (event, options: { enabled?: boolean } = {}) => showNotices(event, options.enabled !== false))
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    abandon(extension.id)
    downloadUiHidden.delete(extension.id)
  })
}
