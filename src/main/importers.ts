import { app, dialog, shell, type BaseWindow, type Session } from 'electron'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { profileHistory } from './history'
import type { ActionPayload, ActionResult } from '@shared/actions'
import { COMMANDS_BY_ID } from '@shared/commands'
import { ARC_DEFAULT_THEME } from '@shared/theme'
import type { AppState, Folder, Profile, Settings, Space, SpaceTheme, Tab } from '@shared/types'
import { countChromiumCookies, countChromiumPasswords, deriveChromiumKey, readChromiumCookies, readChromiumPasswords } from './chromiumCrypto'
import { readOpenTabs, type OpenTab } from './chromiumSession'
import { rebuildMenu } from './menu'
import { nativeWindows } from './nativeWindows'
import { importPasswords } from './passwordVault'
import type { ExtensionImportSheet } from './extensions'
import { extensionManagerFor, extensionsLoadingFor, profileSession } from './profiles'
import { hasChromiumSiteStorage, savePendingSessionCookies, stageStorageImports } from './storageImport'
import { newTab, store, uid } from './store'
import { isolatedTestVault } from './vaultIsolation'

type Source = ActionPayload<'app.import'>['source']
type ChromiumSource = ActionPayload<'app.importProfiles'>['source']

const isolatedImport = app.commandLine.hasSwitch('oa-isolated-test') && app.commandLine.hasSwitch('user-data-dir')
const home = isolatedImport ? join(app.getPath('userData'), 'home') : app.getPath('home')
const ARC_SOURCES = {
  arc: { root: join(home, 'Library/Application Support/Arc'), domain: 'company.thebrowser.Browser', directory: 'arcDirectory', peer: 'arcModDirectory' },
  arcmod: { root: join(home, 'Library/Application Support/ArcMod'), domain: 'company.thebrowser.Browser.mod', directory: 'arcModDirectory', peer: 'arcDirectory' }
} as const
type ArcSource = keyof typeof ARC_SOURCES
const SAFARI_DIR = join(home, 'Library/Safari')
const SAFARI_BOOKMARKS = join(SAFARI_DIR, 'Bookmarks.plist')
const SAFARI_HISTORY = join(SAFARI_DIR, 'History.db')
const CHROMIUM_DIRS: Record<ChromiumSource, string> = {
  chrome: join(home, 'Library/Application Support/Google/Chrome'),
  brave: join(home, 'Library/Application Support/BraveSoftware/Brave-Browser'),
  edge: join(home, 'Library/Application Support/Microsoft Edge')
}

// macOS 27 refuses other apps the Chrome, Brave and Edge folders without showing a prompt. The folder itself still answers lstat.
function sourceBlocked(source: ChromiumSource): boolean {
  try {
    readdirSync(CHROMIUM_DIRS[source])
    return false
  } catch (err) {
    return accessDenied(err)
  }
}

/** Ask for a protected browser folder. Choosing it in the system panel is the user's consent, and System Settings covers Macs where that isn't enough. */
export async function requestImportAccess(source: ChromiumSource, parent?: BaseWindow): Promise<ActionResult<'app.importAccess'>> {
  if (!Object.hasOwn(CHROMIUM_DIRS, source) || !sourceBlocked(source)) return { granted: true }
  const root = CHROMIUM_DIRS[source]
  const name = NAMES[source]
  const folder = basename(root)
  if (!parent || parent.isDestroyed()) return { granted: false, error: `macOS is protecting ${name}’s data. Open a regular window and try again.` }
  const selection = await dialog.showOpenDialog(parent, {
    defaultPath: root,
    buttonLabel: 'Allow Access',
    message: `macOS protects ${name}’s data. To import it, keep the “${folder}” folder open and click Allow Access.`,
    properties: ['openDirectory']
  })
  if (selection.canceled || !selection.filePaths[0]) return { granted: false, error: `Nothing was imported. OpenArc needs your permission to read ${name}’s data.` }
  const real = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  if (real(selection.filePaths[0]) !== real(root)) return { granted: false, error: `That isn’t ${name}’s data folder. Try again and keep the “${folder}” folder open.` }
  if (!sourceBlocked(source)) return { granted: true }
  if (parent.isDestroyed()) return { granted: false, error: `macOS is still protecting ${name}’s data.` }
  const { response } = await dialog.showMessageBox(parent, {
    message: `macOS is still protecting ${name}’s data`,
    detail: `In Privacy & Security, open Files & Folders and allow OpenArc to use ${name}’s data. If it isn’t listed, turn on OpenArc under Full Disk Access. Then reopen OpenArc and import again.`,
    buttons: ['Open System Settings', 'Cancel'],
    defaultId: 0,
    cancelId: 1
  })
  if (response === 0) void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders').catch(() => {})
  return { granted: false, error: `Allow OpenArc to use ${name}’s data in System Settings > Privacy & Security, then reopen OpenArc and import again.` }
}

/** Only enumerate on explicit user action. Never send account identifiers or full filesystem paths to the picker. */
export function importProfiles(source: ChromiumSource): ActionResult<'app.importProfiles'> {
  if (!Object.hasOwn(CHROMIUM_DIRS, source)) return []
  const root = CHROMIUM_DIRS[source]
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return []
  const file = join(root, 'Local State')
  const local = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readJson(file) : {}
  const cache = at(local, 'profile.info_cache') as Record<string, { name?: string; is_omitted?: boolean; is_ephemeral?: boolean }> | undefined
  const listed = !!cache && typeof cache === 'object' && Object.keys(cache).length > 0
  const rows: ActionResult<'app.importProfiles'> = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const id = entry.name
    if (!entry.isDirectory() || !/^(Default|Profile \d+)$/.test(id)) continue
    const info = cache?.[id]
    if ((listed && !info) || info?.is_omitted || info?.is_ephemeral) continue
    const files = ['Bookmarks', 'AccountBookmarks', 'History', 'History-wal'].map(name => lstatSync(join(root, id, name), { throwIfNoEntry: false }))
    if (files.some(stat => stat && !stat.isFile()) || !files.slice(0, 3).some(Boolean)) continue
    const name = typeof info?.name === 'string' ? info.name.trim().replace(/\s+/g, ' ') : ''
    rows.push({ id, name: name || id })
  }
  const names = new Map<string, number>()
  for (const { name } of rows) names.set(name, (names.get(name) ?? 0) + 1)
  for (const row of rows) if (names.get(row.name)! > 1) row.name += ` (${row.id})`
  return rows.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
}

interface BookmarkNode {
  guid?: string
  type: 'url' | 'folder'
  name: string
  url?: string
  children?: BookmarkNode[]
  /** The bookmarks bar. Its contents go straight into the pinned section. */
  bar?: boolean
}

/** Chrome stores times as microseconds since 1601-01-01; the query divides to ms first, since µs exceed JS's safe integers. */
const chromeMsToEpochMs = (t: number): number => Math.round(t - 11_644_473_600_000)
/** Safari stores times as seconds since 2001-01-01. */
const safariTimeToMs = (t: number): number => Math.round((t + 978_307_200) * 1000)

function* sqliteRows<T>(file: string, sql: string): Generator<T> {
  const dir = mkdtempSync(join(app.getPath('temp'), 'openarc-import-'))
  const tmp = join(dir, 'snapshot.sqlite')
  try {
    if (!importFile(file)) throw new Error('Unavailable browser data')
    copyFileSync(file, tmp)
    // A running browser may have committed visits only in the WAL. SQLite rebuilds its own shared-memory index here.
    try {
      if (!lstatSync(file + '-wal').isFile()) throw new Error('Unavailable browser data')
      copyFileSync(file + '-wal', tmp + '-wal')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const db = new DatabaseSync(tmp, { readOnly: true })
    try {
      for (const row of db.prepare(sql).iterate()) yield row as T
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Chrome keeps bookmarks saved to a signed-in account in a second file with the same root folders. */
function chromiumBookmarks(dir: string): { nodes: BookmarkNode[]; failed: boolean } {
  const roots = new Map<string, BookmarkNode>()
  let failed = false
  for (const name of ['Bookmarks', 'AccountBookmarks']) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { roots: Record<string, BookmarkNode> }
      for (const [key, root] of Object.entries(data.roots)) {
        if (!root || typeof root !== 'object' || !Array.isArray(root.children) || !root.children.length) continue
        roots.set(key, { ...root, bar: key === 'bookmark_bar', children: [...(roots.get(key)?.children ?? []), ...root.children] })
      }
    } catch {
      failed = true
    }
  }
  return { nodes: [...roots.values()], failed }
}

function chromiumHistory(dir: string): { url: string; title: string; visitedAt: number; visitCount: number }[] {
  const file = join(dir, 'History')
  if (!existsSync(file)) return []
  const rows = sqliteRows<{ url: string; title: string; last_visit_ms: number; visit_count: number }>(
    file,
    'SELECT url, title, last_visit_time / 1000 AS last_visit_ms, visit_count FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT 20000'
  )
  return Array.from(rows, (r) => ({ url: r.url, title: r.title, visitedAt: chromeMsToEpochMs(r.last_visit_ms), visitCount: r.visit_count }))
}

interface SafariNode {
  WebBookmarkType?: string
  WebBookmarkUUID?: string
  Title?: string
  URLString?: string
  URIDictionary?: { title?: string }
  Children?: SafariNode[]
}

function safariBookmarks(): BookmarkNode[] {
  const plutil = (format: string, input: string | Buffer): string => execFileSync('plutil', ['-convert', format, '-o', '-', '-'], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  // Safari stores dates and binary sync data here. Neither can be converted to JSON.
  const json = plutil('json', plutil('xml1', readFileSync(SAFARI_BOOKMARKS)).replace(/<(date|data)>[^<]*<\/\1>/g, '<string></string>'))
  const convert = (n: SafariNode): BookmarkNode | null => {
    if (n.WebBookmarkType === 'WebBookmarkTypeLeaf' && n.URLString) return { type: 'url', guid: n.WebBookmarkUUID, name: n.URIDictionary?.title ?? n.URLString, url: n.URLString }
    if (n.WebBookmarkType === 'WebBookmarkTypeList') {
      const children = (n.Children ?? []).map(convert).filter((c): c is BookmarkNode => !!c)
      if (!children.length || n.Title === 'com.apple.ReadingList') return null
      return { type: 'folder', guid: n.WebBookmarkUUID, name: n.Title === 'BookmarksBar' ? 'Favorites Bar' : n.Title === 'BookmarksMenu' ? 'Bookmarks Menu' : n.Title ?? 'Folder', children, bar: n.Title === 'BookmarksBar' }
    }
    return null
  }
  const root = convert(JSON.parse(json) as SafariNode)
  return root?.children ?? []
}

function safariHistory(): { url: string; title: string; visitedAt: number; visitCount: number }[] {
  const rows = sqliteRows<{ url: string; title: string | null; visit_time: number; visit_count: number }>(
    SAFARI_HISTORY,
    `SELECT i.url AS url, v.title AS title, MAX(v.visit_time) AS visit_time, i.visit_count AS visit_count
     FROM history_items i JOIN history_visits v ON v.history_item = i.id GROUP BY i.id ORDER BY visit_time DESC LIMIT 20000`
  )
  return Array.from(rows, (r) => ({ url: r.url, title: r.title ?? '', visitedAt: safariTimeToMs(r.visit_time), visitCount: r.visit_count }))
}

function webUrl(url: unknown): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url) && URL.canParse(url)
}

/** Earlier versions kept every bookmark in one folder. Its rows take the folder's place in the sidebar. */
function unwrapFolder(s: AppState, folder: Folder): void {
  const rows = (parentId: string | null): (Tab | Folder)[] => [
    ...Object.values(s.tabs).filter(t => t.spaceId === folder.spaceId && t.location === 'pinned' && t.windowScope === null && t.folderId === parentId),
    ...Object.values(s.folders).filter(f => f.spaceId === folder.spaceId && f.parentId === parentId)
  ].sort((a, b) => a.order - b.order)
  const children = rows(folder.id)
  const next = rows(folder.parentId).find(row => row.order > folder.order)?.order ?? folder.order + children.length + 1
  children.forEach((row, i) => {
    row.order = folder.order + (next - folder.order) * (i + 1) / (children.length + 1)
    if ('url' in row) row.folderId = folder.parentId
    else row.parentId = folder.parentId
  })
  delete s.folders[folder.id]
}

/**
 * Bookmarks become pinned tabs and their folders become pinned folders. The bookmarks bar opens out into the pinned section, and so
 * does any other root when it is the only one. Repeat imports add what is new without changing local titles, order or navigation.
 */
function addBookmarks(nodes: BookmarkNode[], spaceId: string, profileId: string, sourceKey: string, favicon: (url: string) => string | null = () => null): number {
  let count = 0
  const nameOf = (node: BookmarkNode): string => typeof node.name === 'string' && node.name ? node.name : 'Folder'
  const identify = (node: BookmarkNode): string => typeof node.guid === 'string' && node.guid ? 'id:' + node.guid : 'name:' + nameOf(node)
  store.action(() => store.update((s) => {
    const roots = new Set(nodes)
    const own = (importSource: string): Folder | undefined => Object.values(s.folders).find(f => f.spaceId === spaceId && f.parentId === null && f.importSource === importSource)
    // A renamed folder is the user's own and keeps receiving new bookmarks.
    let wrapper = own(sourceKey)
    if (wrapper?.name.startsWith('Imported from ') && !wrapper.customIcon) {
      unwrapFolder(s, wrapper)
      wrapper = undefined
      for (const node of nodes) {
        const bar = node.bar && own(`${sourceKey}/0/root:${identify(node)}`)
        if (bar && bar.name === nameOf(node) && !bar.customIcon) unwrapFolder(s, bar)
      }
    }
    const folders = new Map<string, Folder>()
    const pins = new Map<string, Tab>()
    const imported = new Set<string>()
    const orders = new Map<string | null, number>()
    const remember = (id: string | null, order: number): void => { orders.set(id, Math.max(orders.get(id) ?? 0, order + 1)) }
    for (const folder of Object.values(s.folders)) {
      if (folder.spaceId !== spaceId) continue
      remember(folder.parentId, folder.order)
      if (folder.importSource) folders.set(`${folder.parentId}:${folder.importSource}`, folder)
    }
    const all = Object.values(s.tabs).filter(tab => tab.profileId === profileId && tab.windowScope === null)
    const fromSource = (id?: string): boolean => !!id?.startsWith(sourceKey + '/')
    // A pin can have moved to another folder or Space since this Space last imported from the source.
    const repeat = !!wrapper || [...folders.values()].some(f => fromSource(f.importSource)) || all.some(t => t.spaceId === spaceId && arcItemIds(t).some(fromSource))
    for (const tab of all) {
      if (repeat || tab.spaceId === spaceId) for (const id of arcItemIds(tab)) imported.add(id)
      if (tab.spaceId !== spaceId || tab.location !== 'pinned') continue
      remember(tab.folderId, tab.order)
      const url = tab.savedUrl ?? tab.url
      if (webUrl(url)) {
        pins.set(`${tab.folderId}:${new URL(url).href}`, tab)
        if (!tab.favicon && arcItemIds(tab).some(fromSource)) tab.favicon = favicon(url)
      }
    }

    const openedOut = (node: BookmarkNode, key: string): boolean => {
      if (!roots.has(node)) return false
      if (wrapper) return key === wrapper.importRoot
      if (folders.has(`null:${key}`)) return false
      // A lone root from an earlier import stays opened out when the browser fills another one.
      return !!node.bar || nodes.length === 1 || node.children!.some(child => child?.type === 'folder'
        ? folders.has(`null:${sourceKey}/0/${identify(child)}`)
        : webUrl(child?.url) && pins.has(`null:${new URL(child.url).href}`) && arcItemIds(pins.get(`null:${new URL(child.url).href}`)!).some(fromSource))
    }
    const merge = (list: BookmarkNode[], parentId: string | null, depth: number): void => {
      const occurrences = new Map<string, number>()
      const pending = list.slice().reverse()
      while (pending.length) {
        const node = pending.pop()!
        if (node?.type === 'url' && webUrl(node.url)) {
          const itemId = typeof node.guid === 'string' && node.guid ? `${sourceKey}/${node.guid}` : undefined
          if (itemId && imported.has(itemId)) continue
          const key = `${parentId}:${new URL(node.url).href}`
          const match = pins.get(key)
          if (match) {
            if (itemId) linkItem(match, itemId)
            continue
          }
          const title = typeof node.name === 'string' && node.name.trim() ? node.name : node.url
          const tab = newTab({ profileId, spaceId, arcItemId: itemId, url: node.url, title, customTitle: title === node.url ? null : title, favicon: favicon(node.url), location: 'pinned', folderId: parentId, order: orders.get(parentId) ?? 0, savedUrl: node.url, savedTitle: title })
          s.tabs[tab.id] = tab
          pins.set(key, tab)
          remember(parentId, tab.order)
          count++
        } else if (node?.type === 'folder' && Array.isArray(node.children) && node.children.length) {
          const source = (roots.has(node) ? 'root:' : '') + identify(node)
          const index = occurrences.get(source) ?? 0
          occurrences.set(source, index + 1)
          const key = `${sourceKey}/${index}/${source}`
          if (depth > 6 || openedOut(node, key)) {
            for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i])
            continue
          }
          const existing = folders.get(`${parentId}:${key}`)
          const id = existing?.id ?? uid()
          const before = count
          merge(node.children, id, depth + 1)
          if (existing || count === before) continue
          const order = orders.get(parentId) ?? 0
          s.folders[id] = { id, spaceId, parentId, name: nameOf(node), open: false, order, importSource: key }
          remember(parentId, order)
        }
      }
    }
    merge(nodes, wrapper?.id ?? null, 0)
  }))
  return count
}

/** Open tabs join Today without loading, and pinned ones join the pinned section. Tabs the Space already shows are matched one for one. */
function addOpenTabs(open: OpenTab[], spaceId: string, profileId: string, favicon: (url: string) => string | null): number {
  let count = 0
  store.action(() => store.update(s => {
    const today = new Map<string, number>()
    const pins = new Set<string>()
    const orders = { today: 0, pinned: 0 }
    for (const folder of Object.values(s.folders)) if (folder.spaceId === spaceId && !folder.parentId) orders.pinned = Math.max(orders.pinned, folder.order + 1)
    for (const tab of Object.values(s.tabs)) {
      if (tab.spaceId !== spaceId || tab.windowScope !== null || tab.location === 'favorite') continue
      if (!tab.folderId) orders[tab.location] = Math.max(orders[tab.location], tab.order + 1)
      const url = tab.location === 'pinned' ? tab.savedUrl ?? tab.url : tab.url
      if (!webUrl(url)) continue
      const { href } = new URL(url)
      if (tab.location === 'pinned') pins.add(href)
      else today.set(href, (today.get(href) ?? 0) + 1)
    }
    for (const { url, title: name, pinned } of open) {
      const { href } = new URL(url)
      const shown = today.get(href) ?? 0
      if (pinned ? pins.has(href) : shown) {
        if (!pinned) today.set(href, shown - 1)
        continue
      }
      const title = name || url
      const location = pinned ? 'pinned' : 'today'
      const tab = newTab({ profileId, spaceId, url, title, favicon: favicon(url), location, order: orders[location]++, ...(pinned ? { savedUrl: url, savedTitle: title } : {}) })
      s.tabs[tab.id] = tab
      if (pinned) pins.add(href)
      count++
    }
  }))
  return count
}

const SAFARI_ACCESS = 'OpenArc needs Full Disk Access to read Safari data. Grant it in System Settings > Privacy & Security > Full Disk Access, then try again.'
const accessDenied = (err: unknown): boolean => ['EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')

const NAMES: Record<Source, string> = { arcmod: 'ArcMod', arc: 'Arc', chrome: 'Chrome', safari: 'Safari', brave: 'Brave', edge: 'Edge' }

const BUNDLE_IDS: Partial<Record<Source, string>> = {
  arc: 'company.thebrowser.Browser',
  arcmod: 'company.thebrowser.Browser.mod',
  chrome: 'com.google.Chrome',
  brave: 'com.brave.Browser',
  edge: 'com.microsoft.edgemac'
}

const KEYCHAIN_ITEMS: Partial<Record<Source, { service: string; account: string }[]>> = {
  arc: [{ service: 'Arc Safe Storage', account: 'Arc' }],
  arcmod: [
    { service: 'Arc Safe Storage', account: 'Arc' },
    { service: 'ArcMod Safe Storage', account: 'ArcMod' }
  ],
  chrome: [{ service: 'Chrome Safe Storage', account: 'Chrome' }],
  brave: [{ service: 'Brave Safe Storage', account: 'Brave' }],
  edge: [{ service: 'Microsoft Edge Safe Storage', account: 'Microsoft Edge' }]
}

type ImportKind = ActionPayload<'app.import'>['what'][number]
type ImportResult = ActionResult<'app.import'>
type ImportPreview = ActionResult<'app.importPreview'>

/** What the caller still has to apply: settings go through `settings.update`, and the window moves to Arc's current Space. */
interface ImportOutcome extends ImportResult {
  patch?: Partial<Settings>
  focusSpaceId?: string
}

function isSourceRunning(source: Source): boolean {
  if (isolatedImport) return false
  const bundleId = BUNDLE_IDS[source]
  if (!bundleId) return false
  try {
    return nativeWindows()?.isAppRunning?.(bundleId) === true
  } catch {
    return false
  }
}

export async function quitImportSource(source: Source): Promise<{ closed: boolean; wasRunning: boolean }> {
  if (isolatedImport || !Object.hasOwn(NAMES, source)) return { closed: true, wasRunning: false }
  const bundleId = BUNDLE_IDS[source]
  if (!bundleId || !isSourceRunning(source)) return { closed: true, wasRunning: false }
  try {
    nativeWindows()?.quitApp?.(bundleId)
  } catch {
    return { closed: false, wasRunning: true }
  }
  for (let i = 0; i < 60; i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    if (!isSourceRunning(source)) return { closed: true, wasRunning: true }
  }
  return { closed: !isSourceRunning(source), wasRunning: true }
}

type KeychainLookup = { status: 'ok'; key: Buffer } | { status: 'denied' | 'not-found' | 'error' }

async function unlockSourceKey(source: Source): Promise<KeychainLookup> {
  const candidates = KEYCHAIN_ITEMS[source]
  if (!candidates?.length) return { status: 'not-found' }
  // Isolated tests never touch macOS Keychain; use Chromium's mock-keychain password so real AES-128-CBC tests run safely.
  if (isolatedImport) return { status: 'ok', key: deriveChromiumKey('peanuts') }
  if (process.platform !== 'darwin') return { status: 'error' }
  const native = nativeWindows()
  if (!native?.readKeychainPassword) return { status: 'error' }
  let lastStatus: 'not-found' | 'error' = 'not-found'
  for (const { service, account } of candidates) {
    const answer = await new Promise<{ status: 'ok' | 'denied' | 'not-found' | 'error'; value?: string }>(resolve => {
      try {
        const started = native.readKeychainPassword!(service, account, resolve)
        if (!started) resolve({ status: 'error' })
      } catch {
        resolve({ status: 'error' })
      }
    })
    if (answer.status === 'ok' && answer.value) {
      return { status: 'ok', key: deriveChromiumKey(answer.value) }
    }
    if (answer.status === 'denied') return { status: 'denied' }
    if (answer.status === 'error') lastStatus = 'error'
  }
  return { status: lastStatus }
}

async function applyCookiesToSession(ses: Session | undefined, cookies: Electron.CookiesSetDetails[]): Promise<number> {
  if (!ses?.cookies || !cookies.length) return 0
  let count = 0
  for (let i = 0; i < cookies.length; i += 50) {
    const batch = cookies.slice(i, i + 50)
    const settled = await Promise.allSettled(batch.map(cookie => ses.cookies.set(cookie)))
    for (const outcome of settled) if (outcome.status === 'fulfilled') count++
  }
  if (count && typeof ses.cookies.flushStore === 'function') {
    await ses.cookies.flushStore().catch(() => undefined)
  }
  return count
}

function bookmarkUrls(nodes: BookmarkNode[]): string[] {
  const urls: string[] = []
  const stack = nodes.slice()
  while (stack.length) {
    const node = stack.pop()!
    if (node?.type === 'url' && webUrl(node.url)) urls.push(node.url)
    else if (node?.type === 'folder' && Array.isArray(node.children)) {
      for (const child of node.children) stack.push(child)
    }
  }
  return urls
}

function isValidArcProfileDir(dir: string, names: Record<string, string>): boolean {
  return typeof dir === 'string' && !!dir.trim() && !/[/\\\0]/.test(dir) && !dir.startsWith('.') &&
    !['__ARC_SYSTEM_PROFILE', 'System Profile', 'Guest Profile'].includes(dir) && names[dir] !== '__ARC_SYSTEM_PROFILE'
}

function arcSidebarSpaceIds(data: { sidebar?: { containers?: Record<string, unknown>[] } }): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  const container = arcObjects<Record<string, unknown>>(data.sidebar?.containers).find(c => Array.isArray(c.spaces))
  if (!container) return out
  const directory = (p: ArcSpace['profile']): string => p?.custom ? p.custom._0?.directoryBasename ?? '' : 'Default'
  for (const space of arcObjects<ArcSpace>(container.spaces)) {
    if (!sourceId(space.id)) continue
    const dir = directory(space.profile)
    if (!dir) continue
    if (!out.has(dir)) out.set(dir, new Set())
    out.get(dir)!.add(space.id)
  }
  return out
}

function arcProfileTargets(source: ArcSource, names: Record<string, string>, spaceIdsByDir: Map<string, Set<string>>) {
  const { directory, peer, root } = ARC_SOURCES[source]
  const profiles = store.state.profiles
  const matched = new Map<string, Profile>([['Default', profiles[0]]])
  for (const profile of profiles.slice(1)) {
    const dir = profile[directory]
    if (dir && !matched.has(dir)) matched.set(dir, profile)
  }
  // Reserve shared Spaces before considering names, regardless of sidebar, archive or folder order.
  for (const [dir, ids] of spaceIdsByDir) {
    if (matched.has(dir) || !isValidArcProfileDir(dir, names)) continue
    const peers = profiles.filter(p => p !== profiles[0] && p[peer] === dir && !p[directory] &&
      store.state.spaces.some(space => !space.draft && space.profileId === p.id && arcSpaceIds(space).some(id => ids.has(id))))
    if (peers.length === 1) matched.set(dir, peers[0])
  }
  const reserved = new Set(matched.values())
  const sourceCounts = new Map<string, number>()
  for (const [dir, label] of Object.entries(names)) {
    if (!isValidArcProfileDir(dir, names)) continue
    const key = mergeName(label)
    sourceCounts.set(key, (sourceCounts.get(key) ?? 0) + 1)
  }
  const usedNames = new Set(profiles.map(p => p.name))
  const targets = new Map<string, { sourceName: string; targetName: string; profile?: Profile }>()
  const resolve = (dir: string) => {
    const cached = targets.get(dir)
    if (cached) return cached
    const sourceName = Object.hasOwn(names, dir) ? names[dir] : dir
    let profile = matched.get(dir)
    const key = mergeName(sourceName)
    if (!profile && Object.hasOwn(names, dir) && key && key !== 'default' && !/^profile \d+$/.test(key) && sourceCounts.get(key) === 1) {
      const candidates = profiles.filter(p => !reserved.has(p) && mergeName(p.name) === key)
      if (candidates.length === 1) {
        profile = candidates[0]
        reserved.add(profile)
      }
    }
    let targetName = profile?.name ?? sourceName
    if (!profile) {
      for (let i = 2; usedNames.has(targetName); i++) targetName = sourceName + ' (' + i + ')'
      usedNames.add(targetName)
    }
    const target = { sourceName, targetName, profile }
    targets.set(dir, target)
    return target
  }
  const dirs = new Set(['Default', ...Object.keys(names).filter(d => d.startsWith('Profile')), ...spaceIdsByDir.keys()])
  for (const dir of dirs) {
    if (isValidArcProfileDir(dir, names) && (spaceIdsByDir.has(dir) || arcProfileFolder(root, dir))) resolve(dir)
  }
  return { targets, resolve }
}

function arcStoreExtensions(path: string): { id: string; disabled: boolean }[] {
  const ids: { id: string; disabled: boolean }[] = []
  const settings = new Map<string, unknown>()
  for (const file of ['Preferences', 'Secure Preferences']) {
    const entries = at(readJson(join(path, file)), 'extensions.settings')
    if (entries && typeof entries === 'object') for (const [id, value] of Object.entries(entries)) settings.set(id, value)
  }
  for (const [id, entry] of settings) {
    if (!/^[a-p]{32}$/.test(id) || !entry || typeof entry !== 'object') continue
    const { location, from_webstore, state, disable_reasons, manifest } = entry as Record<string, unknown>
    if (location !== 1 || (state !== undefined && state !== 1 && state !== 0)) continue
    // Keep user-disabled extensions off. Do not migrate policy, malware or other blocked entries.
    const reasons = Array.isArray(disable_reasons) ? disable_reasons : disable_reasons ? [disable_reasons] : []
    if (reasons.some(reason => reason !== 1) || at(entry, 'blocklist_state') || at(entry, 'blacklist') || at(entry, 'blacklist_state')) continue
    if (from_webstore !== true && (from_webstore === false || at(manifest, 'update_url') !== 'https://clients2.google.com/service/update2/crx')) continue
    ids.push({ id, disabled: state === 0 || reasons.length > 0 })
  }
  return ids
}

function arcArchive(root: string, spaceIds: Map<string, Set<string>>, names: Record<string, string>) {
  const owners = new Map<string, string>()
  for (const [dir, ids] of spaceIds) {
    for (const id of ids) owners.set(id, owners.has(id) ? '' : dir)
  }
  const now = Date.now()
  const entries: { dir: string; sourceSpace?: string; url: string; title: string; archivedAt: number; reason: 'manual' | 'auto' | 'little' }[] = []
  let skipped = 0
  const parse = (value: unknown, depth = 0): void => {
    if (!value || typeof value !== 'object' || depth > 6) return
    if (!Object.hasOwn(value, 'sidebarItem')) {
      for (const child of Object.values(value)) parse(child, depth + 1)
      return
    }
    const { sidebarItem, reason, archivedAt: raw, source } = value as Record<string, unknown>
    const item = sidebarItem as ArcItem | undefined
    const tab = item?.data?.tab
    const url = tab?.savedURL
    const time = typeof raw === 'string' ? Date.parse(raw) : typeof raw !== 'number' ? NaN
      : raw > 1e11 ? raw : raw > 1.5e9 ? raw * 1000 : safariTimeToMs(raw)
    const sourceSpace = at(source, 'space._0')
    const little = !!at(source, 'littleArc')
    const profile = at(source, 'littleArc._0') ?? at(item, 'profile')
    const dir = sourceId(sourceSpace) ? owners.get(sourceSpace)
      : little ? (at(profile, 'default') ? 'Default' : at(profile, 'custom._0.directoryBasename')) : undefined
    if (typeof dir !== 'string' || !isValidArcProfileDir(dir, names) || !webUrl(url) || !Number.isFinite(time) ||
        time < now - 90 * 86_400_000 || time > now) {
      skipped++
      return
    }
    const title = sourceId(item?.title) ? item.title : sourceId(tab?.savedTitle) ? tab.savedTitle : url
    entries.push({ dir, sourceSpace: sourceId(sourceSpace) ? sourceSpace : undefined, url, title, archivedAt: Math.round(time), reason: little ? 'little' : reason === 'auto' || at(reason, 'auto') ? 'auto' : 'manual' })
  }
  const file = join(root, 'StorableArchiveItems.json')
  parse(readJson(importFile(file) ? file : join(root, 'StorableArchive.json')))
  return { entries: entries.sort((a, b) => b.archivedAt - a.archivedAt), skipped }
}

function previewArc(source: ArcSource): ImportPreview {
  const { root } = ARC_SOURCES[source]
  if (!importDirectory(root)) return { found: false, error: 'No local data was found for ' + NAMES[source] + '.' }
  const data = readJson(join(root, 'StorableSidebar.json')) as { sidebar?: { containers?: Record<string, unknown>[] } }
  const container = arcObjects<Record<string, unknown>>(data.sidebar?.containers).find(c => Array.isArray(c.spaces))
  const names = importDirectory(join(root, 'User Data')) ? arcProfileNames(root) : {}
  const spaceIdsByDir = arcSidebarSpaceIds(data)
  let spaces = 0
  let bookmarks = 0
  let tabs = 0
  if (container) {
    const items = new Map(arcObjects<ArcItem>(container.items).filter(item => sourceId(item.id)).map(item => [item.id, item]))
    const seenSpaces = new Set<string>()
    const directory = (p: ArcSpace['profile']): string => p?.custom ? p.custom._0?.directoryBasename ?? '' : 'Default'
    const countItems = (containerId: unknown, kind: 'pinned' | 'today'): void => {
      if (!sourceId(containerId)) return
      const seen = new Set<string>()
      const pending = [...(items.get(containerId)?.childrenIds ?? [])]
      while (pending.length) {
        const id = pending.pop()!
        if (seen.has(id)) continue
        seen.add(id)
        const item = items.get(id)
        if (!item) continue
        if (webUrl(item.data?.tab?.savedURL)) {
          if (kind === 'today') tabs++
          else bookmarks++
        } else if (Array.isArray(item.childrenIds)) {
          for (const child of item.childrenIds) pending.push(child)
        }
      }
    }
    for (const space of arcObjects<ArcSpace>(container.spaces)) {
      if (!sourceId(space.id) || seenSpaces.has(space.id)) continue
      seenSpaces.add(space.id)
      const dir = directory(space.profile)
      if (isValidArcProfileDir(dir, names)) {
        spaces++
        const ids = Array.isArray(space.containerIDs) ? space.containerIDs : []
        for (let i = 0; i + 1 < ids.length; i += 2) {
          if (ids[i] === 'pinned' || ids[i] === 'unpinned') countItems(ids[i + 1], ids[i] === 'pinned' ? 'pinned' : 'today')
        }
      }
    }
    const top = Array.isArray(container.topAppsContainerIDs) ? container.topAppsContainerIDs : []
    for (let i = 0; i + 1 < top.length; i += 2) countItems(top[i + 1], 'pinned')
  }
  let cookies = 0
  let passwords = 0
  let hasHistory = false
  let hasSiteData = false
  let signInsImported = false
  let extensions = 0
  const profileMatches: { sourceName: string; targetName: string; isNew: boolean }[] = []
  const { targets } = arcProfileTargets(source, names, spaceIdsByDir)
  for (const [dir, { sourceName, targetName, profile }] of targets) {
    profileMatches.push({ sourceName, targetName, isNew: !profile })
    if (!arcProfileFolder(root, dir)) continue
    const path = join(root, 'User Data', dir)
    if (profile?.importedSignIns?.includes(signInKey(source, path))) signInsImported = true
    extensions += arcStoreExtensions(path).length
    if (importFile(join(path, 'History'))) hasHistory = true
    cookies += countChromiumCookies(path)
    passwords += countChromiumPasswords(path)
    if (!hasSiteData && hasChromiumSiteStorage(path)) hasSiteData = true
  }
  return {
    found: true,
    spaces,
    bookmarks,
    tabs,
    profiles: Math.max(1, profileMatches.length),
    profileMatches,
    extensions,
    archivedTabs: arcArchive(root, spaceIdsByDir, names).entries.length,
    hasHistory,
    hasSettings: importFile(join(root, 'StorableWindows.json')) || importFile(join(root, 'User Data/Default/Preferences')) || importFile(join(root, 'StorableKeyBindings.json')),
    cookies,
    passwords,
    hasSiteData,
    signInsImported,
    sourceRunning: isSourceRunning(source),
    keychainLabel: KEYCHAIN_ITEMS[source]?.[0]?.service
  }
}

/** The Sessions folder can be missing, unreadable or replaced while its browser runs. */
function openTabs(dir: string, key?: Buffer): ReturnType<typeof readOpenTabs> {
  try {
    return readOpenTabs(dir, key)
  } catch {
    return { tabs: [], locked: false, failed: true }
  }
}

// Importing the same sign-ins again would replace newer ones, so the choice starts unselected.
const signInKey = (source: Source, sourceDir: string): string => source + ':' + basename(sourceDir)

function recordSignIns(source: Source, { sourceDir, profileId }: { sourceDir: string; profileId: string }): void {
  const key = signInKey(source, sourceDir)
  const profile = store.state.profiles.find(p => p.id === profileId)
  if (profile && !profile.importedSignIns?.includes(key)) store.update(() => { profile.importedSignIns = [...(profile.importedSignIns ?? []), key] })
}

export function previewBrowserImport(source: Source, sourceProfile?: string, profileId?: string): ImportPreview {
  if (!Object.hasOwn(NAMES, source)) return { found: false, error: 'Choose a supported browser.' }
  if (source === 'arc' || source === 'arcmod') return previewArc(source)
  if (source === 'safari') {
    try {
      const bookmarks = !!lstatSync(SAFARI_BOOKMARKS, { throwIfNoEntry: false })?.isFile()
      const hasHistory = !!lstatSync(SAFARI_HISTORY, { throwIfNoEntry: false })?.isFile()
      return { found: bookmarks || hasHistory, bookmarks: bookmarks ? 1 : 0, hasHistory, hasSettings: false, cookies: 0, passwords: 0, hasSiteData: false, sourceRunning: false }
    } catch (err) {
      return { found: false, error: accessDenied(err) ? SAFARI_ACCESS : 'OpenArc could not read Safari data. Close Safari and try again.' }
    }
  }
  const choices = importProfiles(source)
  if (!choices.length) return { found: false, error: 'No local data was found for ' + NAMES[source] + '.' }
  const onlyDefault = choices.length === 1 && choices[0].id === 'Default'
  const choice = choices.find(c => c.id === (sourceProfile ?? (onlyDefault ? 'Default' : undefined)))
  if (!choice) return { found: false, error: 'Choose an available browser profile and try again.' }
  const dir = join(CHROMIUM_DIRS[source], choice.id)
  const open = openTabs(dir)
  return {
    found: true,
    tabs: open.tabs.length,
    tabsLocked: open.locked,
    bookmarks: bookmarkUrls(chromiumBookmarks(dir).nodes).length,
    profiles: 1,
    hasHistory: importFile(join(dir, 'History')),
    hasSettings: false,
    cookies: countChromiumCookies(dir),
    passwords: countChromiumPasswords(dir),
    hasSiteData: hasChromiumSiteStorage(dir),
    signInsImported: !!store.state.profiles.find(p => p.id === profileId)?.importedSignIns?.includes(signInKey(source, dir)),
    sourceRunning: isSourceRunning(source),
    keychainLabel: KEYCHAIN_ITEMS[source]?.[0]?.service
  }
}

// The renderer can retry only a failed unit from a confirmed import, never a filesystem path.
const storageRetries = new Map<string, { sourceDir: string; profileId: string; key: string }>()

export async function retryStorageImport(token: string): Promise<ActionResult<'app.retryStorageImport'>> {
  const target = storageRetries.get(token)
  if (!target || !store.state.profiles.some(profile => profile.id === target.profileId)) {
    return { staged: false, error: 'This import is no longer available. Start a new import.' }
  }
  try {
    const { count, failures } = await stageStorageImports([target], target.key)
    if (!count) return { staged: false, error: failures[0]?.reason ?? 'No matching website data found' }
    storageRetries.delete(token)
    return { staged: true }
  } catch {
    return { staged: false, error: 'Check available disk space and try again.' }
  }
}

async function importChromiumPrivateData(
  source: Exclude<Source, 'safari'>,
  targets: { sourceDir: string; profileId: string }[],
  what: ImportKind[],
  result: ImportOutcome,
  unlock = (): Promise<KeychainLookup> => unlockSourceKey(source)
): Promise<void> {
  const wantCookies = what.includes('cookies')
  const wantPasswords = what.includes('passwords')
  const wantSiteData = what.includes('siteData')
  if (!wantCookies && !wantPasswords && !wantSiteData) return

  let key: Buffer | null = null
  if (wantCookies || wantPasswords) {
    const unlocked = await unlock()
    if (unlocked.status === 'ok') {
      key = unlocked.key
    } else if (unlocked.status === 'denied') {
      result.keychainDenied = true
      result.error ??= `Keychain access for “${KEYCHAIN_ITEMS[source]?.[0]?.service ?? NAMES[source]}” was declined, so encrypted logins and passwords were skipped.`
    }
  }

  const pendingSessionCookies: Record<string, Electron.CookiesSetDetails[]> = {}

  for (const { sourceDir, profileId } of targets) {
    if (wantCookies) {
      try {
        const read = readChromiumCookies(sourceDir, key)
        if (read.cookies.length) {
          const added = await applyCookiesToSession(profileSession(profileId), read.cookies)
          result.cookies = (result.cookies ?? 0) + added
          if (added) recordSignIns(source, { sourceDir, profileId })
          if (wantSiteData && read.sessionCookies.length) {
            pendingSessionCookies[profileId] = [...(pendingSessionCookies[profileId] ?? []), ...read.sessionCookies]
          }
        } else if (read.undecryptable > 0 && !result.keychainDenied) {
          result.error ??= `Some ${NAMES[source]} login cookies could not be decrypted.`
        }
      } catch {
        result.error ??= `Could not read ${NAMES[source]} cookies. Close ${NAMES[source]} and try again.`
      }
    }

    if (wantPasswords) {
      try {
        const { entries, undecryptable, failed } = readChromiumPasswords(sourceDir, key)
        if (failed) result.error ??= `Could not read ${NAMES[source]} saved passwords. Close ${NAMES[source]} and try again.`
        if (entries.length) {
          if (isolatedTestVault) {
            result.passwordsSkipped = (result.passwordsSkipped ?? 0) + entries.length
          } else {
            const saved = await importPasswords(profileId, entries, () => store.state.profiles.some(p => p.id === profileId))
            result.passwords = (result.passwords ?? 0) + saved.added
            result.passwordsSkipped = (result.passwordsSkipped ?? 0) + saved.skipped
          }
        }
        if (undecryptable > 0 && !result.keychainDenied) {
          result.passwordsSkipped = (result.passwordsSkipped ?? 0) + undecryptable
          result.error ??= `Some ${NAMES[source]} saved passwords could not be decrypted.`
        }
      } catch (err) {
        result.error ??= (err as Error).message
      }
    }
  }

  if (wantSiteData) {
    try {
      const { count: stagedProfiles, ids, failures } = await stageStorageImports(targets)
      for (const target of targets) if (ids.has(target.profileId)) recordSignIns(source, target)
      const byProfile = new Map(targets.map(target => [target.profileId, target]))
      for (const [token, retry] of storageRetries) if (byProfile.has(retry.profileId)) storageRetries.delete(token)
      if (failures.length) {
        result.storageFailures = failures.map(({ profileId, key, label, reason }) => {
          const profile = store.state.profiles.find(p => p.id === profileId)?.name ?? 'Profile'
          const target = byProfile.get(profileId)
          const token = target && key !== 'Profile' && key !== 'IndexedDB' ? uid() : undefined
          if (target && token) storageRetries.set(token, { ...target, key })
          return { token, label, profile, reason }
        })
      }
      if (stagedProfiles) {
        result.siteDataProfiles = stagedProfiles
        result.restartRequired = true
        try {
          await savePendingSessionCookies(pendingSessionCookies)
        } catch {
          result.error ??= 'Some sites may ask you to sign in again after restart.'
        }
      }
    } catch {
      result.error = [result.error, `Could not copy website data. Close ${NAMES[source]}, check available disk space and try again.`].filter(Boolean).join(' ')
    }
  }
  if (key) key.fill(0)
}

export async function importFromBrowser(source: Source, what: ImportKind[], spaceId: string, sourceProfile?: string, sheet?: ExtensionImportSheet): Promise<ImportOutcome> {
  if (sourceProfile !== undefined && (typeof sourceProfile !== 'string' || !Object.hasOwn(CHROMIUM_DIRS, source))) {
    return { bookmarks: 0, history: 0, error: 'Choose an available browser profile and try again.' }
  }
  if (!Object.hasOwn(NAMES, source) || !Array.isArray(what)) return { bookmarks: 0, history: 0, error: 'Choose a browser and the data to import.' }
  if (source === 'arc' || source === 'arcmod') return importArc(source, what, sheet)
  const result: ImportOutcome = { bookmarks: 0, history: 0 }
  const target = store.state.spaces.find((sp) => sp.id === spaceId && !sp.draft)
  if (!target || !store.state.profiles.some(p => p.id === target.profileId)) return { ...result, error: 'Choose a Space before importing browser data.' }
  try {
    let directory: string | undefined
    let bookmarks = what.includes('bookmarks')
    let history = what.includes('history')
    const hasPrivate = what.includes('cookies') || what.includes('siteData') || what.includes('passwords')
    if (source === 'safari') {
      // existsSync also returns false for denied access. Only probe files the user selected.
      bookmarks &&= !!lstatSync(SAFARI_BOOKMARKS, { throwIfNoEntry: false })?.isFile()
      history &&= !!lstatSync(SAFARI_HISTORY, { throwIfNoEntry: false })?.isFile()
      if (!bookmarks && !history) return { ...result, error: 'No matching Safari bookmarks or history were found on this Mac.' }
    } else {
      const choices = importProfiles(source)
      if (!choices.length) return { ...result, error: 'No local bookmarks or history were found for this browser.' }
      const onlyDefault = choices.length === 1 && choices[0].id === 'Default'
      const choice = choices.find(c => c.id === (sourceProfile ?? (onlyDefault ? 'Default' : undefined)))
      if (!choice) return { ...result, error: 'Choose an available browser profile and try again.' }
      directory = join(CHROMIUM_DIRS[source], choice.id)
    }
    const unread: string[] = []
    const attempt = (kind: string, read: () => void): void => {
      try {
        read()
      } catch (err) {
        if (source === 'safari' && accessDenied(err)) throw err
        unread.push(kind)
      }
    }
    let nodes: BookmarkNode[] = []
    if (bookmarks) attempt('bookmarks', () => {
      const found = directory ? chromiumBookmarks(directory) : { nodes: safariBookmarks(), failed: false }
      nodes = found.nodes
      if (found.failed) unread.push('bookmarks')
    })
    let unlocked: Promise<KeychainLookup> | undefined
    const unlock = (): Promise<KeychainLookup> => unlocked ??= unlockSourceKey(source)
    let open: OpenTab[] = []
    if (directory && what.includes('tabs')) {
      result.tabs = 0
      let found = openTabs(directory)
      if (found.locked) {
        const answer = await unlock()
        if (answer.status === 'ok') found = openTabs(directory, answer.key)
        else if (answer.status === 'denied') result.keychainDenied = true
      }
      open = found.tabs
      if (found.failed || found.locked) unread.push('open tabs')
      // Chrome often saves a page before its title arrives.
      if (open.some(tab => !tab.title.trim())) {
        try {
          const titles = new Map(chromiumHistory(directory).map(row => [row.url, row.title]))
          open = open.map(tab => ({ ...tab, title: tab.title.trim() || titles.get(tab.url) || '' }))
        } catch {
          // The address stands in for a title.
        }
      }
    }
    if (nodes.length || open.length) {
      // The Keychain question can stay open while the Space is deleted or moved to another profile.
      if (!store.state.spaces.some(sp => sp.id === target.id && sp.profileId === target.profileId)) return { ...result, error: 'Choose a Space before importing browser data.' }
      const urls = new Set([...bookmarkUrls(nodes), ...open.map(tab => tab.url)])
      const favicon = directory ? chromiumFavicons(directory, urls, new Set(Array.from(urls, url => new URL(url).origin))) : undefined
      store.action(() => {
        result.bookmarks = addBookmarks(nodes, target.id, target.profileId, source === 'safari' ? source : `${source}:${sourceProfile ?? 'Default'}`, favicon)
        if (favicon) result.tabs = addOpenTabs(open, target.id, target.profileId, favicon)
      })
    }
    if (history) attempt('history', () => {
      const rows = directory ? chromiumHistory(directory) : safariHistory()
      result.history = profileHistory(target.profileId).importVisits(rows)
    })
    if (source !== 'safari' && directory && hasPrivate) {
      await importChromiumPrivateData(source, [{ sourceDir: directory, profileId: target.profileId }], what, result, unlock)
    }
    const key = await unlocked
    if (key?.status === 'ok') key.key.fill(0)
    if (unread.length) result.error = [`Could not read ${NAMES[source]} ${new Intl.ListFormat('en').format(unread)}. Close ${NAMES[source]} and try again.`, result.error].filter(Boolean).join(' ')
  } catch (err) {
    result.error = source === 'safari' && accessDenied(err) ? SAFARI_ACCESS : `Could not read ${NAMES[source]} data. Close ${NAMES[source]} and try again.`
  }
  return result
}

export function availableSources(): Source[] {
  const out: Source[] = []
  for (const source of ['arcmod', 'arc'] as const) {
    const { root } = ARC_SOURCES[source]
    if (importDirectory(root) && (importFile(join(root, 'StorableSidebar.json')) || importDirectory(join(root, 'User Data')))) out.push(source)
  }
  for (const [k, dir] of Object.entries(CHROMIUM_DIRS)) if (existsSync(dir)) out.push(k as Source)
  if (existsSync(SAFARI_DIR)) out.push('safari')
  return out
}

// ---------------------------------------------------------------------------
// Arc: Spaces, pinned tabs and folders, Today tabs and Favorites from StorableSidebar.json, plus history
// ---------------------------------------------------------------------------

interface ArcItem {
  id: string
  title?: string | null
  childrenIds?: string[]
  data?: { tab?: { savedURL?: string; savedTitle?: string }; list?: unknown; itemContainer?: unknown }
}

interface ArcColor {
  red?: number
  green?: number
  blue?: number
}

interface ArcSpace {
  id: string
  title?: string
  containerIDs?: unknown[]
  profile?: { default?: boolean; custom?: { _0?: { directoryBasename?: string } } }
  customInfo?: { iconType?: { emoji_v2?: string; icon?: string }; windowTheme?: { background?: unknown } }
}

/** One of Arc's theme styles: a single colour or a gradient, with the editor's intensity and grain. */
interface ArcThemeStyle {
  color?: ArcColor
  baseColors?: ArcColor[]
  modifiers?: { intensityFactor?: number; noiseFactor?: number; overlay?: string }
}

/** Arc stores ids and objects alternately in its arrays. */
const arcObjects = <T>(list: unknown): T[] => (Array.isArray(list) ? list.filter((x): x is T => !!x && typeof x === 'object') : [])

/** SF Symbol names Arc uses for Space icons, mapped to the picker's icons. */
const ARC_SYMBOLS: Record<string, string> = {
  planet: 'Orbit', globe: 'Globe', star: 'Star', heart: 'Heart', house: 'House', briefcase: 'Briefcase', book: 'Book', bolt: 'Zap',
  flame: 'Flame', leaf: 'Leaf', cart: 'ShoppingCart', bag: 'ShoppingBag', gamecontroller: 'Gamepad2', music: 'Music', camera: 'Camera',
  paintbrush: 'Brush', paintpalette: 'Palette', hammer: 'Hammer', wrench: 'Wrench', terminal: 'Terminal', graduationcap: 'GraduationCap',
  airplane: 'Plane', car: 'Car', moon: 'Moon', sun: 'Sun', cloud: 'Cloud', sparkles: 'Sparkles', building: 'Building2', person: 'Users',
  flag: 'Flag', bookmark: 'Bookmark', folder: 'Folder', lightbulb: 'Lightbulb', gift: 'Gift', trophy: 'Trophy', pawprint: 'PawPrint'
}

function arcIcon(icon: ArcSpace['customInfo']): string {
  const type = icon?.iconType
  if (type?.emoji_v2) return type.emoji_v2
  const symbol = type?.icon?.split('.')[0]
  return symbol && ARC_SYMBOLS[symbol] ? `icon:${ARC_SYMBOLS[symbol]}` : '●'
}

/** First value stored under `key` anywhere inside Arc's nested theme enums. */
function findKey(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object') return undefined
  const o = node as Record<string, unknown>
  if (key in o) return o[key]
  for (const v of Object.values(o)) {
    const hit = findKey(v, key)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * Arc's theme editor state: colours (one, or the gradient's base stops), light/dark/auto, intensity and grain.
 * The background is `single` for a fixed appearance and `appearanceBased` when it follows the system.
 */
function arcTheme(background: unknown): SpaceTheme {
  if (!background) return { ...ARC_DEFAULT_THEME }
  const hex = (c: ArcColor): string => '#' + [c.red, c.green, c.blue].map((v) => Math.round(Math.max(0, Math.min(1, v ?? 0)) * 255).toString(16).padStart(2, '0')).join('')
  const isColor = (c: unknown): c is ArcColor => !!c && typeof c === 'object' && typeof (c as ArcColor).red === 'number' && typeof (c as ArcColor).green === 'number'
  const wrapped = (findKey(background, 'blendedGradient') ?? findKey(background, 'blendedSingleColor') ?? findKey(background, 'basicColor')) as { _0?: ArcThemeStyle } | undefined
  const style = wrapped?._0 ?? (wrapped as ArcThemeStyle | undefined)
  const found = Array.isArray(style?.baseColors) ? style.baseColors : [style?.color ?? findKey(style, 'color') ?? style]
  const colors = found.filter(isColor).slice(0, 3).map(hex)
  const modifiers = style?.modifiers
  const appearance = findKey(background, 'contentOverBackgroundAppearance')
  const auto = !!background && typeof background === 'object' && 'appearanceBased' in background
  return {
    colors: colors.length ? colors : ['#6E6AE8'],
    mode: auto ? 'system' : appearance === 'light' ? 'light' : appearance === 'dark' ? 'dark' : 'system',
    grain: typeof modifiers?.noiseFactor === 'number' ? Math.max(0, Math.min(1, modifiers.noiseFactor)) : 0,
    intensity: typeof modifiers?.intensityFactor === 'number' ? Math.max(0, Math.min(1, modifiers.intensityFactor)) : 0.6,
    arc: 'custom'
  }
}

// ---------------------------------------------------------------------------
// Arc settings: its own preferences (macOS defaults), the sidebar width, and the Chromium settings of its default profile
// ---------------------------------------------------------------------------

function importDirectory(path: string): boolean {
  try { return !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() } catch { return false }
}

function importFile(path: string): boolean {
  try { return !!lstatSync(path, { throwIfNoEntry: false })?.isFile() } catch { return false }
}

function arcDefault(source: ArcSource, key: string): string | null {
  if (isolatedImport) return null
  try {
    return execFileSync('defaults', ['read', ARC_SOURCES[source].domain, key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

function readJson(file: string): Record<string, unknown> {
  if (!importFile(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

const at = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o)

const ARC_ARCHIVE: Record<string, Settings['archiveAfter']> = { twelveHours: '12h', twentyFourHours: '24h', sevenDays: '7d', thirtyDays: '30d', never: 'never' }
const ARC_LITTLE_ARCHIVE: Record<string, Settings['archiveLittleArcsAfter']> = { oneHour: '1h', sixHours: '12h', twelveHours: '12h', twentyFourHours: '24h', never: 'never' }
const ARC_SEARCH: [RegExp, Settings['searchEngine']][] = [
  [/duckduckgo/i, 'duckduckgo'],
  [/bing/i, 'bing'],
  [/kagi/i, 'kagi'],
  [/ecosia/i, 'ecosia'],
  [/brave/i, 'brave'],
  [/perplexity/i, 'perplexity'],
  [/google/i, 'google']
]

/** Only settings Arc has a stored value for are returned; everything else keeps OpenArc's value. */
function arcSettings(source: ArcSource, root: string): Partial<Settings> {
  const patch: Partial<Settings> = {}
  const flag = (key: string, set: (on: boolean) => void): void => {
    const v = arcDefault(source, key)
    if (v === '1' || v === '0') set(v === '1')
  }
  const archive = ARC_ARCHIVE[arcDefault(source, 'autoArchiveTimeThreshold') ?? '']
  if (archive) patch.archiveAfter = archive
  const little = ARC_LITTLE_ARCHIVE[arcDefault(source, 'autoArchiveLittleArcTimeThreshold') ?? '']
  if (little) patch.archiveLittleArcsAfter = little
  flag('openExternalLinksInLittleBrowserEnabled', (on) => (patch.openExternalLinksInLittleArc = on))
  flag('contentWindowDraggingEnabled', (on) => (patch.dragFromTopOfWebpages = on))
  flag('toolbarShowFullURLsEnabledPreference', (on) => (patch.showFullUrlInToolbar = on))
  flag('shareQuoteLinkEnabled', (on) => (patch.sharedQuotes = on))

  const width = at(readJson(join(root, 'StorableWindows.json')), 'sidebarViewPreferences.sidebarWidth')
  if (typeof width === 'number' && width > 0) patch.sidebarWidth = Math.round(Math.max(180, Math.min(420, width)))

  const prefs = arcProfileFolder(root, 'Default') ? readJson(join(root, 'User Data/Default/Preferences')) : {}
  const bool = (path: string, set: (on: boolean) => void): void => {
    const v = at(prefs, path)
    if (typeof v === 'boolean') set(v)
  }
  const provider = at(prefs, 'default_search_provider_data.template_url_data') as { keyword?: string; short_name?: string; url?: string } | undefined
  const engine = provider && ARC_SEARCH.find(([re]) => re.test(`${provider.keyword ?? ''} ${provider.short_name ?? ''} ${provider.url ?? ''}`))
  if (engine) patch.searchEngine = engine[1]
  bool('search.suggest_enabled', (on) => (patch.searchSuggestions = on))
  const downloads = at(prefs, 'download.default_directory')
  if (typeof downloads === 'string' && existsSync(downloads)) patch.downloadPath = downloads
  bool('download.prompt_for_download', (on) => (patch.askWhereToSave = on))
  bool('browser.enable_spellchecking', (on) => (patch.spellcheck = on))
  const dictionaries = at(prefs, 'spellcheck.dictionaries')
  if (Array.isArray(dictionaries) && dictionaries.length) patch.spellcheckLanguages = dictionaries.filter((d): d is string => typeof d === 'string')
  const languages = at(prefs, 'intl.selected_languages') ?? at(prefs, 'intl.accept_languages')
  if (typeof languages === 'string' && languages) patch.preferredLanguages = languages.split(',').map((l) => l.trim()).filter(Boolean)
  const fontSize = at(prefs, 'webkit.webprefs.default_font_size')
  if (typeof fontSize === 'number' && fontSize >= 9 && fontSize <= 72) patch.fontSize = fontSize
  const zoom = Object.values((at(prefs, 'partition.default_zoom_level') as Record<string, unknown> | undefined) ?? {}).find((v) => typeof v === 'number') as number | undefined
  if (zoom !== undefined) patch.defaultZoom = Math.round(Math.pow(1.2, zoom) * 100) / 100
  const popups = at(prefs, 'profile.default_content_setting_values.popups')
  if (popups === 1 || popups === 2) patch.allowPopups = popups === 1
  const cookies = at(prefs, 'profile.cookie_controls_mode')
  if (cookies === 0 || cookies === 1 || cookies === 2) patch.thirdPartyCookies = cookies === 0 ? 'allow' : cookies === 1 ? 'block' : 'incognito'
  bool('https_only_mode_enabled', (on) => (patch.httpsFirst = on))

  const local = importDirectory(join(root, 'User Data')) ? readJson(join(root, 'User Data/Local State')) : {}
  const doh = at(local, 'dns_over_https.mode')
  if (doh === 'off' || doh === 'automatic' || doh === 'secure') {
    const templates = at(local, 'dns_over_https.templates')
    patch.secureDns = { enabled: doh !== 'off', server: doh === 'secure' && typeof templates === 'string' ? templates.split(/\s+/)[0] ?? '' : '' }
  }
  const gpu = at(local, 'hardware_acceleration_mode.enabled')
  if (typeof gpu === 'boolean') patch.hardwareAcceleration = gpu
  return patch
}

/** Arc's names for the actions OpenArc shares with it. */
const ARC_ACTIONS: Record<string, string> = {
  newTab: 'tab.new', addressBar: 'tab.openLocation', archiveTab: 'tab.close', reopenLastClosedTab: 'tab.reopenClosed', pinTab: 'tab.pin', duplicate: 'tab.duplicate', rename: 'tab.rename', resetTab: 'tab.reset',
  copyCurrentURL: 'tab.copyUrl', copyCurrentURLMarkdown: 'tab.copyMarkdown', copyCurrentURLAsQuote: 'tab.copyQuote', revealTabInSidebar: 'tab.reveal',
  nextTab: 'tab.next', selectNextTab: 'tab.next', previousTab: 'tab.previous', selectPreviousTab: 'tab.previous', cycleNextTab: 'tab.switcher', cycleTabForward: 'tab.switcher', cyclePreviousTab: 'tab.switcherBack', cycleTabBackward: 'tab.switcherBack',
  goBack: 'tab.back', goForward: 'tab.forward', reloadPage: 'tab.reload', forceReloadPage: 'tab.hardReload',
  newWindow: 'window.new', newBlankWindow: 'window.blank', newIncognitoWindow: 'window.incognito', closeWindow: 'window.close', minimize: 'window.minimize', fullscreen: 'window.fullscreen', showLittleArc: 'littleArc.open',
  showSidebar: 'sidebar.toggle', newSpace: 'space.new', resetSpace: 'space.reset', focusNextSpace: 'space.next', focusPreviousSpace: 'space.previous', newFolder: 'folder.new',
  addSplitView: 'split.add', removeSplitView: 'split.remove',
  find: 'find.open', findNext: 'find.next', findPrevious: 'find.previous', zoomIn: 'zoom.in', zoomOut: 'zoom.out', resetZoom: 'zoom.reset',
  viewLibrary: 'library.open', viewDownloads: 'library.downloads', viewArchive: 'archive.view', viewHistory: 'history.view', viewPreferences: 'settings.open',
  printPage: 'page.print', savePageAs: 'page.saveAs', viewSource: 'page.viewSource', developerTools: 'devtools.toggle', javaScriptConsole: 'devtools.console', quitArc: 'app.quit'
}

const ARC_KEY_NAMES: Record<string, string> = {
  '\r': 'Return', '\t': 'Tab', ' ': 'Space', '\u007f': 'Backspace', '\b': 'Backspace', '\u001b': 'Escape', '\uf728': 'Delete', '+': 'Plus',
  '\uf700': 'Up', '\uf701': 'Down', '\uf702': 'Left', '\uf703': 'Right', '\uf729': 'Home', '\uf72b': 'End', '\uf72c': 'PageUp', '\uf72d': 'PageDown'
}

/** The name of a Swift enum case, which Arc writes either as a string or as `{ name: {…} }`. */
const caseName = (v: unknown): string | undefined => (typeof v === 'string' ? v : v && typeof v === 'object' ? Object.keys(v)[0] : undefined)

/** An Arc shortcut as an Electron accelerator. Modifiers are NSEvent flags, as a number, a list of names or named booleans. */
function arcAccelerator(shortcut: unknown): string | null {
  if (!shortcut || typeof shortcut !== 'object') return null
  const raw = ['keyEquivalent', 'key', 'character', 'characters', 'chars'].map((k) => findKey(shortcut, k)).find((v): v is string => typeof v === 'string' && v.length > 0)
  if (!raw) return null
  const key = ARC_KEY_NAMES[raw] ?? (raw.length === 1 ? raw.toUpperCase() : /^(f\d{1,2}|[a-z]+)$/i.test(raw) ? raw[0].toUpperCase() + raw.slice(1) : null)
  if (!key) return null
  const flags = ['modifiers', 'modifierFlags', 'flags'].map((k) => findKey(shortcut, k)).find((v) => v !== undefined)
  const bits = typeof flags === 'number' ? flags : typeof findKey(flags, 'rawValue') === 'number' ? (findKey(flags, 'rawValue') as number) : null
  const names = bits !== null ? [] : Array.isArray(flags) ? flags.map(caseName) : flags && typeof flags === 'object' ? Object.entries(flags).filter(([, on]) => on !== false).map(([name]) => name) : []
  const has = (bit: number, ...words: string[]): boolean => (bits !== null ? (bits & bit) !== 0 : names.some((n) => !!n && words.includes(n.toLowerCase())))
  const mods = [has(1 << 18, 'control', 'ctrl') && 'Ctrl', has(1 << 20, 'command', 'cmd') && 'CmdOrCtrl', has(1 << 19, 'option', 'alt') && 'Alt', has(1 << 17, 'shift') && 'Shift'].filter(Boolean)
  return mods.length || /^F\d/.test(key) ? [...mods, key].join('+') : null
}

/** Shortcuts the user changed in Arc (StorableKeyBindings.json lists only those), keyed by OpenArc command. */
function arcShortcuts(root: string): Record<string, string> {
  const list = readJson(join(root, 'StorableKeyBindings.json')).userOverrides
  const out: Record<string, string> = {}
  if (!Array.isArray(list)) return out
  list.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') return
    // Arc writes dictionaries as [key, value, key, value, …], so the action may sit just before its binding.
    const action = caseName(findKey(entry, 'action')) ?? (typeof list[i - 1] === 'string' ? (list[i - 1] as string) : undefined)
    const command = action ? ARC_ACTIONS[action] : undefined
    const accelerator = arcAccelerator(findKey(entry, 'shortcut'))
    if (command && accelerator && COMMANDS_BY_ID[command] && accelerator !== COMMANDS_BY_ID[command].accelerator) out[command] = accelerator
  })
  return out
}

/** Per-window sidebar state Arc keeps outside the sidebar file: open folders, collapsed pinned sections, the current Space. */
function arcWindowState(root: string): { expanded: Set<string>; collapsed: Set<string>; focused?: string } {
  const data = readJson(join(root, 'StorableWindows.json'))
  const windows = arcObjects<{ expandedItems?: unknown[]; spacesWithCollapsedPinnedSections?: unknown[]; focusedSpaceID?: string }>(data.windows)
  const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [])
  return {
    expanded: new Set(windows.flatMap((w) => ids(w.expandedItems))),
    collapsed: new Set(windows.flatMap((w) => ids(w.spacesWithCollapsedPinnedSections))),
    focused: typeof data.lastFocusedSpaceID === 'string' ? data.lastFocusedSpaceID : windows.find(w => typeof w.focusedSpaceID === 'string')?.focusedSpaceID
  }
}

function arcProfileNames(root: string): Record<string, string> {
  try {
    const state = readJson(join(root, 'User Data/Local State')) as { profile?: { info_cache?: Record<string, { name?: string }> } }
    return Object.fromEntries(Object.entries(state.profile?.info_cache ?? {}).map(([dir, info]) => [dir, typeof info?.name === 'string' && info.name.trim() ? info.name.trim() : dir]))
  } catch {
    return {}
  }
}

function chromiumFavicons(profileDir: string, urls: Set<string>, origins: Set<string>): (url: string) => string | null {
  const file = join(profileDir, 'Favicons')
  if (!existsSync(file)) return () => null
  const rows = sqliteRows<{ page_url: string; image_data: Uint8Array }>(
    file,
    'SELECT m.page_url, b.image_data FROM icon_mapping m JOIN favicon_bitmaps b ON m.icon_id = b.icon_id WHERE b.image_data IS NOT NULL AND length(b.image_data) <= 16384 ORDER BY abs(b.width - 32) ASC'
  )
  const byUrl = new Map<string, string>()
  const byOrigin = new Map<string, string>()
  try {
    for (const r of rows) {
      if (!r.image_data?.byteLength || byUrl.has(r.page_url) || !webUrl(r.page_url)) continue
      const origin = new URL(r.page_url).origin
      if (!urls.has(r.page_url) && (!origins.has(origin) || byOrigin.has(origin))) continue
      const dataUrl = `data:image/png;base64,${Buffer.from(r.image_data).toString('base64')}`
      if (urls.has(r.page_url)) byUrl.set(r.page_url, dataUrl)
      if (!byOrigin.has(origin)) byOrigin.set(origin, dataUrl)
    }
  } catch {
    // The icon cache can be empty, locked or use a different schema. It is never required for migration.
  }
  return url => byUrl.get(url) ?? byOrigin.get(new URL(url).origin) ?? null
}

const sourceId = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const mergeName = (v: unknown): string => typeof v === 'string' ? v.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase() : ''
const arcSpaceIds = (space: Space): string[] => [space.arcSpaceId, ...(space.arcSpaceAliases ?? [])].filter(sourceId)
const arcItemIds = (item: Folder | Tab): string[] => [item.arcItemId, ...(item.arcItemAliases ?? [])].filter(sourceId)

function linkItem(item: Folder | Tab, id: string): void {
  if (!item.arcItemId) item.arcItemId = id
  else if (!arcItemIds(item).includes(id)) item.arcItemAliases = [...(item.arcItemAliases ?? []), id]
}

type ArcProfileResolver = (dir: string) => string | undefined

function importArcSidebar(
  source: ArcSource,
  result: ImportOutcome,
  profileFor: ArcProfileResolver,
  preloadedData?: { sidebar?: { containers?: Record<string, unknown>[] } }
): void {
  const { root } = ARC_SOURCES[source]
  const data = preloadedData ?? (readJson(join(root, 'StorableSidebar.json')) as { sidebar?: { containers?: Record<string, unknown>[] } })
  const container = arcObjects<Record<string, unknown>>(data.sidebar?.containers).find(c => Array.isArray(c.spaces))
  if (!container) throw new Error(`${NAMES[source]}’s sidebar data wasn’t found. Open ${NAMES[source]} once, then try again.`)
  const view = arcWindowState(root)
  const items = new Map(arcObjects<ArcItem>(container.items).filter(item => sourceId(item.id)).map(item => [item.id, item]))
  const urls = new Set(Array.from(items.values(), item => item.data?.tab?.savedURL).filter(webUrl))
  const origins = new Set(Array.from(urls, url => new URL(url).origin))
  const icons = new Map<string, (url: string) => string | null>()
  const favicon = (dir: string, url: string): string | null => {
    const path = join(root, 'User Data', dir)
    if (!icons.has(dir)) icons.set(dir, arcProfileFolder(root, dir) ? chromiumFavicons(path, urls, origins) : () => null)
    return icons.get(dir)!(url)
  }
  const directory = (p: ArcSpace['profile']): string => p?.custom ? p.custom._0?.directoryBasename ?? '' : 'Default'
  const spaces = new Map<string, ArcSpace>()
  const sourceDirs = new Set<string>()
  for (const space of arcObjects<ArcSpace>(container.spaces)) {
    if (!sourceId(space.id) || spaces.has(space.id)) continue
    spaces.set(space.id, space)
    sourceDirs.add(directory(space.profile))
  }
  const profiles = new Map(Array.from(sourceDirs, dir => [dir, profileFor(dir)]))
  const imported = new Map<string, string>()
  store.update(s => {
    // Reserve exact matches before considering titles. Reversing the source order must not steal another Space.
    const byId = new Map<string, Space>()
    const byName = new Map<string, Space | null>()
    const used = new Set<string>()
    const names = new Map<string, number>()
    const existing = new Map<string, Space>()
    const profileBySpace = new Map<string, string>()
    for (const local of s.spaces) {
      if (local.draft) continue
      profileBySpace.set(local.id, local.profileId)
      for (const id of arcSpaceIds(local)) byId.set(`${local.profileId}:${id}`, local)
      const key = `${local.profileId}:${mergeName(local.name)}`
      byName.set(key, byName.has(key) ? null : local)
    }
    for (const space of spaces.values()) {
      const profileId = profiles.get(directory(space.profile))
      if (!profileId) continue
      const key = `${profileId}:${mergeName(space.title)}`
      names.set(key, (names.get(key) ?? 0) + 1)
      const match = byId.get(`${profileId}:${space.id}`)
      if (match && !used.has(match.id)) {
        existing.set(space.id, match)
        used.add(match.id)
      }
    }
    for (const space of spaces.values()) {
      const profileId = profiles.get(directory(space.profile))
      if (!profileId) continue
      const title = mergeName(space.title)
      const key = `${profileId}:${title}`
      const named = title && names.get(key) === 1 ? byName.get(key) : null
      const match = existing.get(space.id) ?? (named && !used.has(named.id) ? named : undefined)
      if (match) {
        if (!match.arcSpaceId) match.arcSpaceId = space.id
        else if (!arcSpaceIds(match).includes(space.id)) match.arcSpaceAliases = [...(match.arcSpaceAliases ?? []), space.id]
        used.add(match.id)
        imported.set(space.id, match.id)
        result.mergedSpaces!++
      } else {
        const id = uid()
        s.spaces.push({
          id, arcSpaceId: space.id,
          name: title ? space.title!.trim() : 'Space',
          icon: arcIcon(space.customInfo),
          profileId,
          theme: arcTheme(space.customInfo?.windowTheme?.background),
          ...(view.collapsed.has(space.id) ? { pinnedOpen: false } : {})
        })
        imported.set(space.id, id)
        profileBySpace.set(id, profileId)
        result.spaces!++
      }
    }

    for (const entry of s.archive) {
      if (entry.spaceId || !entry.pendingArcSpaceId) continue
      const spaceId = imported.get(entry.pendingArcSpaceId)
      if (spaceId && profileBySpace.get(spaceId) === entry.profileId) {
        entry.spaceId = spaceId
        delete entry.pendingArcSpaceId
      }
    }

    // Imported rows can be moved between folders or Spaces. Only a stable ID follows them.
    // For new IDs, consume each pre-existing sibling at most once, preserving intentional repeated tabs.
    const tabs = new Map<string, Tab>()
    const folders = new Map<string, Folder>()
    const siblings = new Map<string, (Tab | Folder)[]>()
    const orders = new Map<string, number>()
    const remember = (list: string, profile: string, row: Tab | Folder, value: string): void => {
      orders.set(list, Math.max(orders.get(list) ?? 0, row.order + 1))
      const ids = arcItemIds(row)
      for (const id of ids) {
        const key = `${profile}:${id}`
        if ('url' in row) {
          if (!tabs.has(key)) tabs.set(key, row)
        } else if (!folders.has(key)) folders.set(key, row)
      }
      if (!value || ids.some(id => items.has(id))) return
      const key = `${list}:${'url' in row ? 'tab' : 'folder'}:${value}`
      if (!siblings.has(key)) siblings.set(key, [])
      siblings.get(key)!.push(row)
    }
    const next = (list: string): number => {
      const order = orders.get(list) ?? 0
      orders.set(list, order + 1)
      return order
    }
    for (const tab of Object.values(s.tabs)) {
      if (tab.windowScope !== null || (tab.spaceId && !profileBySpace.has(tab.spaceId))) continue
      const url = tab.location === 'today' ? tab.url : tab.savedUrl || tab.url
      const list = `${tab.location}:${tab.folderId ?? tab.spaceId ?? tab.profileId}`
      remember(list, tab.profileId, tab, webUrl(url) ? new URL(url).href : '')
    }
    for (const folder of Object.values(s.folders)) {
      const profile = profileBySpace.get(folder.spaceId)
      if (profile) remember(`pinned:${folder.parentId ?? folder.spaceId}`, profile, folder, mergeName(folder.name))
    }
    const visited = new Set<string>()
    const walk = (containerId: unknown, dir: string, profileId: string, spaceId: string | null, location: 'pinned' | 'today' | 'favorite'): void => {
      if (!sourceId(containerId)) return
      const pending: { itemId: string; parentId: string | null; depth: number }[] = []
      const children = (id: string, parentId: string | null, depth: number): void => {
        const ids = items.get(id)?.childrenIds
        if (!Array.isArray(ids)) return
        for (let i = ids.length - 1; i >= 0; i--) pending.push({ itemId: ids[i], parentId, depth })
      }
      children(containerId, null, 0)
      while (pending.length) {
        const { itemId, parentId, depth } = pending.pop()!
        const item = items.get(itemId)
        if (!item || itemId === containerId) continue
        const key = `${profileId}:${itemId}`
        if (visited.has(key)) continue
        visited.add(key)
        const target = parentId ? s.folders[parentId].spaceId : spaceId
        const list = `${location}:${parentId ?? target ?? profileId}`
        const url = item.data?.tab?.savedURL
        const alias = typeof item.title === 'string' && item.title ? item.title : null
        if (webUrl(url)) {
          const match = tabs.get(key) ?? siblings.get(`${list}:tab:${new URL(url).href}`)?.pop()
          if (match) {
            linkItem(match, itemId)
            continue
          }
          const title = item.data?.tab?.savedTitle
          const tab = newTab({ profileId, spaceId: target, arcItemId: itemId, location, url, title: typeof title === 'string' && title ? title : url, customTitle: alias, favicon: favicon(dir, url), folderId: parentId, order: next(list) })
          if (location === 'today') result.tabs!++
          else {
            tab.savedUrl = url
            tab.savedTitle = tab.title
            result.bookmarks++
          }
          s.tabs[tab.id] = tab
        } else if (item.data?.list !== undefined || item.childrenIds?.length) {
          if (location !== 'pinned' || !target || depth > 6) {
            children(itemId, parentId, depth)
            continue
          }
          const candidates = siblings.get(`${list}:folder:${mergeName(alias)}`)
          const match = folders.get(key) ?? (candidates?.length === 1 ? candidates.pop() : undefined)
          const id = match?.id ?? uid()
          if (match) linkItem(match, itemId)
          else s.folders[id] = { id, arcItemId: itemId, spaceId: target, parentId, name: alias || 'Folder', open: view.expanded.has(itemId), order: next(list) }
          children(itemId, id, depth + 1)
        }
      }
    }

    for (const [id, spaceId] of imported) {
      const space = spaces.get(id)!
      const dir = directory(space.profile)
      const profile = profiles.get(dir)!
      const ids = Array.isArray(space.containerIDs) ? space.containerIDs : []
      for (let i = 0; i + 1 < ids.length; i += 2) {
        if (ids[i] === 'pinned' || ids[i] === 'unpinned') walk(ids[i + 1], dir, profile, spaceId, ids[i] === 'pinned' ? 'pinned' : 'today')
      }
    }
    const top = Array.isArray(container.topAppsContainerIDs) ? container.topAppsContainerIDs : []
    for (let i = 0; i + 1 < top.length; i += 2) {
      const dir = directory(top[i] as ArcSpace['profile'])
      const profileId = profileFor(dir)
      if (profileId) walk(top[i + 1], dir, profileId, null, 'favorite')
    }
  })
  result.focusSpaceId = (view.focused && imported.get(view.focused)) || imported.values().next().value
}

function arcProfileFolder(root: string, dir: string): boolean {
  return importDirectory(join(root, 'User Data')) && importDirectory(join(root, 'User Data', dir))
}

async function importArc(source: ArcSource, what: ImportKind[], sheet?: ExtensionImportSheet): Promise<ImportOutcome> {
  const result: ImportOutcome = { bookmarks: 0, history: 0, spaces: 0, mergedSpaces: 0, tabs: 0, settings: 0 }
  const { root, directory } = ARC_SOURCES[source]
  if (!importDirectory(root)) {
    result.error = 'No local data was found for ' + NAMES[source] + '.'
    return result
  }
  const wantPrivate = what.includes('cookies') || what.includes('siteData') || what.includes('passwords')
  const names = importDirectory(join(root, 'User Data')) ? arcProfileNames(root) : {}
  const sidebarData = what.includes('bookmarks') || what.includes('history') || wantPrivate || what.includes('archive') || what.includes('extensions')
    ? readJson(join(root, 'StorableSidebar.json')) as { sidebar?: { containers?: Record<string, unknown>[] } }
    : undefined
  const spaceIdsByDir = sidebarData ? arcSidebarSpaceIds(sidebarData) : new Map<string, Set<string>>()
  const profiles = new Map<string, string>([['Default', store.state.profiles[0].id]])
  const { targets: planned, resolve } = arcProfileTargets(source, names, spaceIdsByDir)
  const profileDirs = new Set(planned.keys())
  const valid = (dir: string): boolean => isValidArcProfileDir(dir, names)
  const profileFor: ArcProfileResolver = dir => {
    if (!valid(dir)) return
    profileDirs.add(dir)
    const cached = profiles.get(dir)
    if (cached) return cached
    const { profile: matched, targetName: name } = resolve(dir)
    if (matched) {
      if (dir !== 'Default' && !matched[directory]) store.update(() => { matched[directory] = dir })
      profiles.set(dir, matched.id)
      return matched.id
    }
    const id = uid()
    store.update(s => s.profiles.push({ id, name, partition: 'persist:profile-' + id, blockedPermissions: [], allowPopups: false, [directory]: dir }))
    profileSession(id)
    profiles.set(dir, id)
    return id
  }
  const attempt = (kind: string, run: () => void): void => {
    try {
      run()
    } catch {
      result.error ??= 'Could not read ' + NAMES[source] + ' ' + kind + '. Close ' + NAMES[source] + ' and try again.'
    }
  }
  store.action(() => {
    if (what.includes('settings')) attempt('settings', () => {
      result.patch = arcSettings(source, root)
      result.settings = Object.keys(result.patch).length
      const shortcuts = arcShortcuts(root)
      result.shortcuts = Object.keys(shortcuts).length
      if (result.shortcuts) result.patch.shortcuts = { ...store.state.settings.shortcuts, ...shortcuts }
    })
    if (what.includes('bookmarks')) attempt('sidebar', () => importArcSidebar(source, result, profileFor, sidebarData))
    if (what.includes('archive')) attempt('archived tabs', () => {
      const { entries, skipped } = arcArchive(root, spaceIdsByDir, names)
      const key = (profile: string, time: number, url: string, spaceId: string | null, pending?: string) => JSON.stringify([profile, time, url, spaceId, pending])
      const previous = new Set(store.state.archive.map(a => key(a.profileId, a.archivedAt, a.url, a.spaceId, a.pendingArcSpaceId)))
      const byProfile = new Map<string, Map<string, string>>()
      for (const sp of store.state.spaces) {
        if (sp.draft) continue
        const ids = byProfile.get(sp.profileId) ?? new Map<string, string>()
        for (const id of arcSpaceIds(sp)) ids.set(id, sp.id)
        byProfile.set(sp.profileId, ids)
      }
      const additions: typeof store.state.archive = []
      result.archiveSkipped = skipped
      for (const { dir, sourceSpace, ...entry } of entries) {
        const profileId = profileFor(dir)
        if (!profileId) continue
        const spaceId = sourceSpace ? byProfile.get(profileId)?.get(sourceSpace) ?? null : null
        const pendingArcSpaceId = spaceId ? undefined : sourceSpace
        const id = key(profileId, entry.archivedAt, entry.url, spaceId, pendingArcSpaceId)
        if (previous.has(id)) continue
        previous.add(id)
        // Match the persistence limit without evicting local entries on restart.
        if (store.state.archive.length + additions.length >= 2000) {
          result.archiveSkipped++
          continue
        }
        additions.push({ ...entry, id: uid(), profileId, spaceId, pendingArcSpaceId, favicon: null })
      }
      result.archivedTabs = additions.length
      if (additions.length) store.update(s => { s.archive = s.archive.concat(additions).sort((a, b) => b.archivedAt - a.archivedAt) })
    })
    if (what.includes('history')) {
      for (const dir of profileDirs) {
        if (!valid(dir) || !arcProfileFolder(root, dir)) continue
        attempt('history', () => {
          const rows = chromiumHistory(join(root, 'User Data', dir))
          if (rows.length) result.history += profileHistory(profileFor(dir)!).importVisits(rows)
        })
      }
    }
  })
  const installs: { profileId: string; id: string; disabled: boolean }[] = []
  if (what.includes('extensions')) {
    for (const dir of profileDirs) {
      if (!valid(dir) || !arcProfileFolder(root, dir)) continue
      for (const extension of arcStoreExtensions(join(root, 'User Data', dir))) {
        const profileId = profileFor(dir)
        if (profileId) installs.push({ profileId, ...extension })
      }
    }
  }
  if (wantPrivate) {
    const targets: { sourceDir: string; profileId: string }[] = []
    for (const dir of profileDirs) {
      if (!valid(dir) || !arcProfileFolder(root, dir)) continue
      const profileId = profileFor(dir)
      if (profileId) targets.push({ sourceDir: join(root, 'User Data', dir), profileId })
    }
    await importChromiumPrivateData(source, targets, what, result)
  }
  if (installs.length) {
    result.extensions = 0
    result.extensionsFailed = 0
    for (const { profileId, id, disabled } of installs) {
      if (isolatedImport || !sheet?.current()) break
      if (!store.state.profiles.some(p => p.id === profileId)) continue
      try {
        const session = profileSession(profileId)
        await extensionsLoadingFor(session)
        const outcome = await extensionManagerFor(session).importStore(id, sheet, disabled)
        if (outcome === 'stop') break
        if (outcome === 'added') result.extensions++
      } catch {
        result.extensionsFailed++
      }
    }
    result.extensionsSkipped = installs.length - result.extensions - result.extensionsFailed
  }
  if (result.spaces || profiles.size > 1) rebuildMenu()
  return result
}
