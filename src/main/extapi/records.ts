import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { searchUrl } from '@shared/urls'
import { profileHistory } from '../history'
import { forgetCertificateExceptions } from '../certificateExceptions'
import { forgetLocalStorage } from '../siteData'
import { clearWebNotifications } from '../webNotifications'
import { store } from '../store'
import { tabs } from '../tabs'
import type { ExtApi } from './core'
import type { TabsApi } from './tabs'

/**
 * What the browser remembers, as extensions see it: chrome.history, topSites, bookmarks, readingList, browsingData and
 * search.
 *
 * Arc has no bookmarks and no reading list in its window, and neither has OpenArc. As in Arc the stores are there all
 * the same, for extensions: a bookmark manager or a sync extension works on a tree that only extensions show.
 */

type Json = Record<string, unknown>

interface BookmarkNode {
  id: string
  parentId?: string
  title: string
  url?: string
  dateAdded: number
  dateGroupModified?: number
  dateLastUsed?: number
  folderType?: string
}
interface BookmarkStore {
  next: number
  nodes: Record<string, BookmarkNode>
  children: Record<string, string[]>
}
interface ReadingEntry {
  url: string
  title: string
  hasBeenRead: boolean
  creationTime: number
  lastUpdateTime: number
}

const ROOT_ERROR = "Can't modify the root bookmark folders."
const NO_BOOKMARK = "Can't find bookmark for id."

export function setupRecords(api: ExtApi, tabsApi: TabsApi): void {
  const { ses } = api

  // -------------------------------------------------------------------------
  // history
  // -------------------------------------------------------------------------

  const { deleteHistory, historyBetween, historyFor, historyWatchers, mostVisited, originsVisited, recordVisit, visitsFor } = profileHistory(api.profileId)
  const item = (h: { id: number; url: string; title: string; visitedAt: number; visitCount: number }): Json => ({ id: String(h.id), url: h.url, title: h.title, lastVisitTime: h.visitedAt, visitCount: h.visitCount, typedCount: 0 })
  const validUrl = (url: unknown): string => {
    try {
      return new URL(String(url)).href
    } catch {
      throw new Error('Url is invalid.')
    }
  }
  api.handle('history.search', (_event, query: { text?: string; startTime?: number; endTime?: number; maxResults?: number } = {}) =>
    historyBetween({ text: query.text, since: query.startTime ?? Date.now() - 24 * 3600 * 1000, until: query.endTime ?? Number.MAX_SAFE_INTEGER, limit: query.maxResults ?? 100 }).map(item)
  )
  api.handle('history.getVisits', (_event, query: { url?: string } = {}) => {
    const url = validUrl(query.url)
    const entry = historyFor(url) ?? historyFor(String(query.url))
    if (!entry) return []
    return visitsFor(entry.url).map((v, i, all) => ({ id: String(entry.id), visitId: String(v.id), visitTime: v.visitedAt, referringVisitId: i ? String(all[i - 1].id) : '0', transition: v.transition, isLocal: true }))
  })
  api.handle('history.addUrl', (_event, entry: { url?: string } = {}) => recordVisit(validUrl(entry.url), '', null))
  api.handle('history.deleteUrl', (_event, entry: { url?: string } = {}) => deleteHistory({ url: validUrl(entry.url) }))
  api.handle('history.deleteRange', (_event, range: { startTime?: number; endTime?: number } = {}) => deleteHistory({ since: range.startTime ?? 0, until: range.endTime }))
  api.handle('history.deleteAll', () => deleteHistory({ all: true }))
  api.track(historyWatchers.visited, (entry) => api.send(undefined, 'history.onVisited', item(entry)))
  api.track(historyWatchers.removed, (removed) => api.send(undefined, 'history.onVisitRemoved', removed))

  api.handle('topSites.get', () => mostVisited(10).map((h) => ({ url: h.url, title: h.title })))

  // -------------------------------------------------------------------------
  // bookmarks
  // -------------------------------------------------------------------------

  const fresh = (): BookmarkStore => ({
    next: 3,
    nodes: {
      '0': { id: '0', title: '', dateAdded: Date.now() },
      '1': { id: '1', parentId: '0', title: 'Bookmarks Bar', dateAdded: Date.now(), folderType: 'bookmarks-bar' },
      '2': { id: '2', parentId: '0', title: 'Other Bookmarks', dateAdded: Date.now(), folderType: 'other' }
    },
    children: { '0': ['1', '2'], '1': [], '2': [] }
  })
  const marks = api.file<BookmarkStore>('bookmarks.json', fresh())
  if (!marks.data?.nodes?.['0'] || !marks.data.children) marks.data = fresh()
  const node = (id: unknown): BookmarkNode => {
    const found = typeof id === 'string' ? marks.data.nodes[id] : undefined
    if (!found) throw new Error(NO_BOOKMARK)
    return found
  }
  const isFolder = (n: BookmarkNode): boolean => n.url === undefined
  const kids = (id: string): string[] => (marks.data.children[id] ??= [])
  const shown = (n: BookmarkNode, deep = false): Json => ({
    id: n.id,
    ...(n.parentId !== undefined ? { parentId: n.parentId, index: kids(n.parentId).indexOf(n.id) } : {}),
    title: n.title,
    ...(n.url !== undefined ? { url: n.url } : {}),
    dateAdded: n.dateAdded,
    ...(isFolder(n) && n.id !== '0' ? { dateGroupModified: n.dateGroupModified ?? n.dateAdded } : {}),
    ...(n.dateLastUsed ? { dateLastUsed: n.dateLastUsed } : {}),
    ...(n.folderType ? { folderType: n.folderType } : {}),
    syncing: false,
    ...(deep && isFolder(n) ? { children: kids(n.id).map((id) => shown(marks.data.nodes[id], true)) } : {})
  })
  const touched = (folderId: string): void => {
    const folder = marks.data.nodes[folderId]
    if (folder && folder.id !== '0') folder.dateGroupModified = Date.now()
  }
  const everyNode = (): BookmarkNode[] => {
    const out: BookmarkNode[] = []
    const walk = (id: string): void => {
      for (const child of kids(id)) {
        out.push(marks.data.nodes[child])
        if (isFolder(marks.data.nodes[child])) walk(child)
      }
    }
    walk('0')
    return out
  }
  const within = (id: string, ancestor: string): boolean => {
    for (let at: string | undefined = id; at !== undefined; at = marks.data.nodes[at]?.parentId) if (at === ancestor) return true
    return false
  }
  const bookmarkUrl = (url: unknown): string => {
    try {
      return new URL(String(url)).href
    } catch {
      throw new Error('Invalid URL.')
    }
  }
  const drop = (n: BookmarkNode): void => {
    for (const child of [...kids(n.id)]) drop(marks.data.nodes[child])
    delete marks.data.children[n.id]
    delete marks.data.nodes[n.id]
  }
  const removeNode = (id: unknown, tree: boolean): void => {
    const n = node(id)
    if (n.parentId === undefined || n.parentId === '0') throw new Error(ROOT_ERROR)
    if (!tree && isFolder(n) && kids(n.id).length) throw new Error("Can't remove non-empty folder (use recursive to force).")
    const info = { parentId: n.parentId, index: kids(n.parentId).indexOf(n.id), node: shown(n, true) }
    kids(n.parentId).splice(info.index, 1)
    touched(n.parentId)
    drop(n)
    marks.save()
    api.send(undefined, 'bookmarks.onRemoved', n.id, info)
  }

  api.handle('bookmarks.getTree', () => [shown(marks.data.nodes['0'], true)])
  api.handle('bookmarks.getSubTree', (_event, id: string) => [shown(node(id), true)])
  api.handle('bookmarks.get', (_event, ids: string | string[]) => (Array.isArray(ids) ? ids : [ids]).map((id) => shown(node(id))))
  api.handle('bookmarks.getChildren', (_event, id: string) => kids(node(id).id).map((child) => shown(marks.data.nodes[child])))
  api.handle('bookmarks.getRecent', (_event, count: number) => {
    if (!(count >= 1)) throw new Error('Invalid value for numberOfItems.')
    return everyNode().filter((n) => !isFolder(n)).sort((a, b) => b.dateAdded - a.dateAdded).slice(0, count).map((n) => shown(n))
  })
  api.handle('bookmarks.search', (_event, query: string | { query?: string; url?: string; title?: string }) => {
    const wanted = typeof query === 'string' ? { query } : (query ?? {})
    const words = (wanted.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    let url: string | undefined
    if (wanted.url !== undefined) {
      try {
        url = new URL(wanted.url).href
      } catch {
        return []
      }
    }
    return everyNode()
      .filter((n) => {
        if (url !== undefined && n.url !== url) return false
        if (wanted.title !== undefined && n.title !== wanted.title) return false
        const text = `${n.title} ${n.url ?? ''}`.toLowerCase()
        return words.every((word) => text.includes(word))
      })
      .map((n) => shown(n))
  })
  api.handle('bookmarks.create', (_event, details: { parentId?: string; index?: number; title?: string; url?: string } = {}) => {
    const parentId = details.parentId ?? '2'
    const parent = marks.data.nodes[parentId]
    if (!parent) throw new Error("Can't find parent bookmark for id.")
    if (!isFolder(parent)) throw new Error("Parameter 'parentId' does not specify a folder.")
    if (parent.id === '0') throw new Error(ROOT_ERROR)
    const siblings = kids(parent.id)
    const index = details.index ?? siblings.length
    if (!Number.isInteger(index) || index < 0 || index > siblings.length) throw new Error('Index out of bounds.')
    const made: BookmarkNode = { id: String(marks.data.next++), parentId: parent.id, title: details.title ?? '', dateAdded: Date.now() }
    if (details.url !== undefined && details.url !== null) made.url = bookmarkUrl(details.url)
    else {
      made.dateGroupModified = made.dateAdded
      marks.data.children[made.id] = []
    }
    marks.data.nodes[made.id] = made
    siblings.splice(index, 0, made.id)
    touched(parent.id)
    marks.save()
    api.send(undefined, 'bookmarks.onCreated', made.id, shown(made))
    return shown(made)
  })
  api.handle('bookmarks.update', (_event, id: string, changes: { title?: string; url?: string } = {}) => {
    const n = node(id)
    if (n.parentId === undefined || n.parentId === '0') throw new Error(ROOT_ERROR)
    if (changes.url !== undefined && changes.url !== null) {
      if (isFolder(n)) throw new Error("Can't set URL of a bookmark folder.")
      n.url = bookmarkUrl(changes.url)
    }
    if (typeof changes.title === 'string') n.title = changes.title
    marks.save()
    api.send(undefined, 'bookmarks.onChanged', n.id, { title: n.title, ...(n.url !== undefined ? { url: n.url } : {}) })
    return shown(n)
  })
  api.handle('bookmarks.move', (_event, id: string, destination: { parentId?: string; index?: number } = {}) => {
    const n = node(id)
    if (n.parentId === undefined || n.parentId === '0') throw new Error(ROOT_ERROR)
    const parent = destination.parentId !== undefined && destination.parentId !== null ? marks.data.nodes[destination.parentId] : marks.data.nodes[n.parentId]
    if (!parent) throw new Error("Can't find parent bookmark for id.")
    if (!isFolder(parent)) throw new Error("Parameter 'parentId' does not specify a folder.")
    if (parent.id === '0') throw new Error(ROOT_ERROR)
    if (within(parent.id, n.id)) throw new Error("Can't move a folder to its descendant.")
    const oldParentId = n.parentId
    const oldIndex = kids(oldParentId).indexOf(n.id)
    const target = kids(parent.id)
    let index = destination.index ?? target.length
    if (!Number.isInteger(index) || index < 0 || index > target.length) throw new Error('Index out of bounds.')
    // As in Chrome: within one folder the index counts the list as it was before the move.
    if (parent.id === oldParentId && oldIndex < index) index--
    kids(oldParentId).splice(oldIndex, 1)
    kids(parent.id).splice(index, 0, n.id)
    n.parentId = parent.id
    touched(oldParentId)
    touched(parent.id)
    marks.save()
    api.send(undefined, 'bookmarks.onMoved', n.id, { parentId: parent.id, index, oldParentId, oldIndex })
    return shown(n)
  })
  api.handle('bookmarks.remove', (_event, id: string) => removeNode(id, false))
  api.handle('bookmarks.removeTree', (_event, id: string) => removeNode(id, true))

  // -------------------------------------------------------------------------
  // readingList
  // -------------------------------------------------------------------------

  const reading = api.file<ReadingEntry[]>('reading-list.json', [])
  if (!Array.isArray(reading.data)) reading.data = []
  const readingUrl = (url: unknown): string => {
    let parsed: URL
    try {
      parsed = new URL(String(url))
    } catch {
      throw new Error('URL is not supported.')
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('URL is not supported.')
    return parsed.href
  }
  api.handle('readingList.query', (_event, info: Partial<ReadingEntry> = {}) => {
    const url = info.url !== undefined ? readingUrl(info.url) : undefined
    return reading.data.filter((e) => (url === undefined || e.url === url) && (info.title === undefined || e.title === info.title) && (info.hasBeenRead === undefined || e.hasBeenRead === info.hasBeenRead))
  })
  api.handle('readingList.addEntry', (_event, entry: Partial<ReadingEntry> = {}) => {
    const url = readingUrl(entry.url)
    if (reading.data.some((e) => e.url === url)) throw new Error('Duplicate URL.')
    const now = Date.now()
    const made: ReadingEntry = { url, title: String(entry.title ?? ''), hasBeenRead: !!entry.hasBeenRead, creationTime: now, lastUpdateTime: now }
    reading.data.push(made)
    reading.save()
    api.send(undefined, 'readingList.onEntryAdded', made)
  })
  api.handle('readingList.removeEntry', (_event, info: { url?: string } = {}) => {
    const url = readingUrl(info.url)
    const at = reading.data.findIndex((e) => e.url === url)
    if (at < 0) throw new Error('URL not found.')
    const [gone] = reading.data.splice(at, 1)
    reading.save()
    api.send(undefined, 'readingList.onEntryRemoved', gone)
  })
  api.handle('readingList.updateEntry', (_event, info: { url?: string; title?: string; hasBeenRead?: boolean } = {}) => {
    const url = readingUrl(info.url)
    if (info.title === undefined && info.hasBeenRead === undefined) throw new Error('At least one of `title` or `hasBeenRead` must be provided.')
    const entry = reading.data.find((e) => e.url === url)
    if (!entry) throw new Error('URL not found.')
    if (info.title !== undefined) entry.title = String(info.title)
    if (info.hasBeenRead !== undefined) entry.hasBeenRead = !!info.hasBeenRead
    entry.lastUpdateTime = Date.now()
    reading.save()
    api.send(undefined, 'readingList.onEntryUpdated', entry)
  })

  // -------------------------------------------------------------------------
  // browsingData
  // -------------------------------------------------------------------------

  type DataTypes = Record<string, boolean | undefined>
  type ClearType = 'cookies' | 'cache' | 'fileSystems' | 'indexedDB' | 'localStorage' | 'serviceWorkers' | 'webSQL' | 'backgroundFetch' | 'downloads'
  const CLEARABLE: Record<string, ClearType[]> = {
    cookies: ['cookies'],
    cache: ['cache'],
    fileSystems: ['fileSystems'],
    indexedDB: ['indexedDB'],
    localStorage: ['localStorage'],
    serviceWorkers: ['serviceWorkers', 'backgroundFetch'],
    webSQL: ['webSQL']
  }
  const LEGACY_STORAGE: Record<string, 'cachestorage'> = { cacheStorage: 'cachestorage' }

  // Electron removes site data for all time only. For "since" each kind of data is removed for what is known to be newer:
  // cookies by the time they were made, site storage for the sites visited since then, and the cache as a whole.
  const cookieTimes = new Map<string, number>()
  const cookieKey = (c: { domain?: string; path?: string; name: string }): string => `${c.domain ?? ''}\n${c.path ?? ''}\n${c.name}`
  ses.cookies.on('changed', (_event, cookie, cause, removed) => {
    if (removed) {
      if (cause !== 'overwrite') cookieTimes.delete(cookieKey(cookie))
    } else cookieTimes.set(cookieKey(cookie), Date.now())
  })
  const started = Date.now()
  /** Chromium counts microseconds from 1601. */
  const CHROME_EPOCH_OFFSET_MS = 11644473600000
  const cookiesMadeSince = async (since: number): Promise<Electron.Cookie[]> => {
    const made = new Map<string, number>(cookieTimes)
    const root = ses.storagePath
    if (since < started && root && isAbsolute(root)) {
      // Cookies from earlier runs: their dates are in Chromium's own store.
      try {
        await ses.cookies.flushStore()
        const file = [join(root, 'Network', 'Cookies'), join(root, 'Cookies')].find((path) => existsSync(path))
        if (file) {
          const db = new DatabaseSync(file, { readOnly: true })
          try {
            for (const row of db.prepare('SELECT host_key, path, name, creation_utc FROM cookies').all() as { host_key: string; path: string; name: string; creation_utc: number | bigint }[]) {
              const key = `${row.host_key}\n${row.path}\n${row.name}`
              if (!made.has(key)) made.set(key, Number(row.creation_utc) / 1000 - CHROME_EPOCH_OFFSET_MS)
            }
          } finally {
            db.close()
          }
        }
      } catch (err) {
        console.warn(`Cookie dates not read: ${(err as Error).message}`)
      }
    }
    return (await ses.cookies.get({})).filter((cookie) => (made.get(cookieKey(cookie)) ?? 0) >= since)
  }
  const removeCookie = (cookie: Electron.Cookie): Promise<void> => {
    const host = (cookie.domain ?? '').replace(/^\./, '')
    return ses.cookies.remove(`http${cookie.secure ? 's' : ''}://${host}${cookie.path ?? '/'}`, cookie.name).catch(() => undefined)
  }
  const originOf = (value: string): string => {
    try {
      const { origin } = new URL(value)
      if (origin !== 'null') return origin
    } catch {
      // Falls through.
    }
    throw new Error(`Invalid origin: ${value}`)
  }
  const removeData = async (options: { since?: number; origins?: string[]; excludeOrigins?: string[]; originTypes?: Json } = {}, types: DataTypes = {}): Promise<void> => {
    const wanted = Object.keys(types ?? {}).filter((k) => types[k])
    if (options?.origins?.length && options?.excludeOrigins?.length) throw new Error('Only one of `origins` and `excludeOrigins` may be specified.')
    const origins = options?.origins?.map(originOf)
    const excludeOrigins = options?.excludeOrigins?.map(originOf)
    const since = options?.since && options.since > 0 ? options.since : 0
    const dataTypes = wanted.flatMap((k) => CLEARABLE[k] ?? [])
    const legacy = wanted.filter((k) => LEGACY_STORAGE[k]).map((k) => LEGACY_STORAGE[k])
    const allowed = (origin: string): boolean => (origins ? origins.includes(origin) : !excludeOrigins?.includes(origin))
    const stored = dataTypes.filter((t) => t !== 'cookies' && t !== 'cache')
    const visited = new Set<string>()
    if (since && (stored.length || legacy.length)) {
      // The same request can delete the only visits identifying a closed site.
      const include = (origin: string): void => {
        if (/^https?:/.test(origin) && allowed(origin)) visited.add(origin)
      }
      for (const origin of originsVisited(since)) include(origin)
      for (const wc of tabs.allWebContents()) {
        if (wc.session === ses && !wc.isDestroyed()) include(URL.parse(wc.getURL())?.origin ?? '')
      }
    }
    if (wanted.includes('history') && !origins && !excludeOrigins) {
      await deleteHistory(since ? { since } : { all: true })
      forgetCertificateExceptions(ses)
    }
    if (wanted.includes('downloads') && !origins && !excludeOrigins) {
      store.update((s) => void (s.downloads = s.downloads.filter((d) => (d.profileId ?? 'default') !== api.profileId || d.state === 'progressing' || d.state === 'paused' || d.canResume || (since > 0 && d.startedAt < since))))
      store.retireBackup()
    }
    if (!since) {
      if (dataTypes.length) await ses.clearData({ dataTypes, ...(origins ? { origins } : excludeOrigins ? { excludeOrigins } : {}) })
      if (dataTypes.includes('serviceWorkers')) await clearWebNotifications(ses, origins || excludeOrigins ? allowed : undefined)
      if (dataTypes.includes('localStorage')) forgetLocalStorage(ses, allowed)
      if (legacy.length) {
        if (origins) for (const origin of origins) await ses.clearStorageData({ origin, storages: legacy })
        else if (!excludeOrigins) await ses.clearStorageData({ storages: legacy })
      }
      return
    }
    if (dataTypes.includes('cookies')) {
      for (const cookie of await cookiesMadeSince(since)) {
        const host = (cookie.domain ?? '').replace(/^\./, '')
        if (allowed(`https://${host}`) || allowed(`http://${host}`)) await removeCookie(cookie)
      }
    }
    if (dataTypes.includes('cache')) await ses.clearData({ dataTypes: ['cache'], ...(origins ? { origins } : excludeOrigins ? { excludeOrigins } : {}) })
    if (visited.size && stored.length) {
      await ses.clearData({ dataTypes: stored, origins: [...visited] })
      if (stored.includes('serviceWorkers')) await clearWebNotifications(ses, origin => visited.has(origin))
      if (stored.includes('localStorage')) forgetLocalStorage(ses, origin => visited.has(origin))
    }
    if (legacy.length) for (const origin of visited) await ses.clearStorageData({ origin, storages: legacy })
  }
  api.handle('browsingData.remove', (_event, options, types: DataTypes) => removeData(options, types))
  for (const [method, type] of Object.entries({ removeCache: 'cache', removeCookies: 'cookies', removeDownloads: 'downloads', removeHistory: 'history', removeLocalStorage: 'localStorage', removeIndexedDB: 'indexedDB', removeServiceWorkers: 'serviceWorkers', removeCacheStorage: 'cacheStorage', removeFileSystems: 'fileSystems', removeWebSQL: 'webSQL' })) {
    api.handle(`browsingData.${method}`, (_event, options) => removeData(options, { [type]: true }))
  }
  // Things OpenArc doesn't keep: there is nothing to remove.
  for (const method of ['removeFormData', 'removePasswords', 'removeAppcache', 'removePluginData']) api.handle(`browsingData.${method}`, () => undefined)
  api.handle('browsingData.settings', () => {
    const kinds = ['appcache', 'cache', 'cacheStorage', 'cookies', 'downloads', 'fileSystems', 'formData', 'history', 'indexedDB', 'localStorage', 'passwords', 'pluginData', 'serviceWorkers', 'webSQL']
    return { options: { since: 0, originTypes: { unprotectedWeb: true } }, dataToRemove: Object.fromEntries(kinds.map((k) => [k, false])), dataRemovalPermitted: Object.fromEntries(kinds.map((k) => [k, true])) }
  })

  // -------------------------------------------------------------------------
  // search
  // -------------------------------------------------------------------------

  api.handle('search.query', (event, query: { text?: string; disposition?: string; tabId?: number } = {}) => {
    if (!query.text) throw new Error('Empty text parameter.')
    if (query.disposition !== undefined && query.disposition !== null && typeof query.tabId === 'number') throw new Error("Cannot set both 'disposition' and 'tabId'.")
    const url = searchUrl(query.text, store.state.settings.searchEngine)
    if (query.disposition === 'NEW_WINDOW' || query.disposition === 'NEW_TAB') {
      // Extension-created tabs and windows already select a Space in the calling profile.
      const create = api.handlerFor(query.disposition === 'NEW_WINDOW' ? 'windows.create' : 'tabs.create')
      if (!create) throw new Error('Unable to open a search tab.')
      return void create(event, { url })
    }
    const tab = typeof query.tabId === 'number' ? tabsApi.tab(query.tabId) : tabsApi.activeIn(event)
    if (!tab) throw new Error('No active tab.')
    const page = tabs.ensureView(tab.id).webContents
    if (page.isDestroyed() || page.session !== ses) throw new Error('No active tab.')
    void page.loadURL(url)
  })
}
