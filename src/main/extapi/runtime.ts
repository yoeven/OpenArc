import { app, BrowserWindow, dialog, webContents, type WebContents, type WebFrameMain } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { declaredPermissions } from '../extensionAccess'
import { tabs } from '../tabs'
import { windows } from '../windows'
import type { ApiEvent, ExtApi } from './core'
import type { TabsApi } from './tabs'
import type { UiApi } from './ui'
import type { ExtensionManager } from '../extensions'

/**
 * chrome.runtime beyond messaging (which is Electron's own): the extension's contexts, native messaging hosts and
 * update checks; chrome.extension's questions about access; and chrome.management.
 */

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// Permissions: the names Chrome knows, and the warnings it shows for them
// ---------------------------------------------------------------------------

const KNOWN_PERMISSIONS = new Set(
  (
    'accessibilityFeatures.modify accessibilityFeatures.read activeTab alarms audio audioCapture background bookmarks browsingData certificateProvider clipboardRead clipboardWrite contentSettings contextMenus cookies ' +
    'debugger declarativeContent declarativeNetRequest declarativeNetRequestFeedback declarativeNetRequestWithHostAccess declarativeWebRequest desktopCapture dns documentScan downloads downloads.open downloads.shelf downloads.ui ' +
    'enterprise.deviceAttributes enterprise.hardwarePlatform enterprise.kioskInput enterprise.login enterprise.networkingAttributes enterprise.platformKeys experimental favicon fileBrowserHandler fileSystemProvider fontSettings gcm geolocation ' +
    'hid history identity identity.email idle input loginState management mdns nativeMessaging notifications offscreen pageCapture platformKeys power printerProvider printing printingMetrics privacy processes proxy publicSuffix readingList ' +
    'runtime scripting search serial sessions sidePanel signedInDevices storage system.cpu system.display system.memory system.network system.storage systemLog tabCapture tabGroups tabs topSites tts ttsEngine unlimitedStorage usb userScripts ' +
    'videoCapture vpnProvider wallpaper webAuthenticationProxy webNavigation webRequest webRequestAuthProvider webRequestBlocking webview'
  ).split(' ')
)

/** True for a permission name Chrome would take: one of its own, or one the extension's manifest lists. */
export function knownPermission(extension: Electron.Extension, name: string): boolean {
  if (KNOWN_PERMISSIONS.has(name)) return true
  const manifest = extension.manifest as { permissions?: unknown[]; optional_permissions?: unknown[] }
  return [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])].includes(name)
}

const ALL_SITES = 'Read and change all your data on all websites'
const HISTORY_COVERS = ['favicon', 'processes', 'tabs', 'topSites', 'webNavigation']
/** Chrome's rules, in its order: a message is shown when all of `needs` are asked for, and then also stands for `covers`. */
const WARNING_RULES: [message: string, needs: string[], covers: string[]][] = [
  ['Access the page debugger backend', ['debugger'], []],
  [ALL_SITES, ['<all sites>'], ['declarativeWebRequest', 'declarativeNetRequestWithHostAccess', 'pageCapture', 'proxy', 'tabCapture', '<sites>', ...HISTORY_COVERS]],
  ['Read and change your browsing history on all your signed-in devices', ['history'], [...HISTORY_COVERS, 'sessions']],
  ['Read your browsing history on all your signed-in devices', ['tabs', 'sessions'], HISTORY_COVERS],
  ['Read your browsing history', ['tabs'], HISTORY_COVERS],
  ['Read your browsing history', ['webNavigation'], HISTORY_COVERS],
  ['Read your browsing history', ['processes'], HISTORY_COVERS],
  ['Read a list of your most frequently visited websites', ['topSites'], []],
  ['Read the icons of the websites you visit', ['favicon'], []],
  ['<sites>', ['<sites>'], []],
  ['Read and change your bookmarks', ['bookmarks'], []],
  ['Read and modify data you copy and paste', ['clipboardRead', 'clipboardWrite'], []],
  ['Read data you copy and paste', ['clipboardRead'], []],
  ['Modify data you copy and paste', ['clipboardWrite'], []],
  ['Change your settings that control websites’ access to features such as cookies, JavaScript, plugins, geolocation, microphone, camera etc.', ['contentSettings'], []],
  ['Block content on any page', ['declarativeNetRequest'], []],
  ['Capture content of your screen', ['desktopCapture'], []],
  ['Manage your downloads', ['downloads'], []],
  ['Open downloaded files', ['downloads.open'], []],
  ['Detect your physical location', ['geolocation'], []],
  ['Know your email address', ['identity.email'], []],
  ['Manage your apps, extensions, and themes', ['management'], []],
  ['Communicate with cooperating native applications', ['nativeMessaging'], []],
  ['Display notifications', ['notifications'], []],
  ['Change your privacy-related settings', ['privacy'], []],
  ['Read and change entries in the reading list', ['readingList'], []],
  ['View and manage your tab groups', ['tabGroups'], []],
  ['Read all text spoken using synthesized speech', ['ttsEngine'], []],
  ['Read and change your accessibility settings', ['accessibilityFeatures.modify', 'accessibilityFeatures.read'], []],
  ['Change your accessibility settings', ['accessibilityFeatures.modify'], []],
  ['Read your accessibility settings', ['accessibilityFeatures.read'], []],
  ['Identify and eject storage devices', ['system.storage'], []]
]
/** Permissions that reach every site whatever hosts are listed. */
const IMPLIES_ALL_SITES = ['debugger', 'pageCapture', 'proxy', 'tabCapture', 'declarativeWebRequest']

/** The lines of Chrome's install and permission prompts for a set of permissions and host patterns. */
export function permissionWarnings(request: { permissions?: string[]; origins?: string[] }): string[] {
  const asked = new Set(request.permissions ?? [])
  const hosts = [...new Set((request.origins ?? []).map((pattern) => (pattern === '<all_urls>' ? '*' : (/^[^:]+:\/\/([^/]*)/.exec(pattern)?.[1] ?? pattern))))]
  if (hosts.includes('*') || IMPLIES_ALL_SITES.some((p) => asked.has(p) && p !== 'debugger')) asked.add('<all sites>')
  else if (hosts.length) asked.add('<sites>')
  if (asked.has('debugger')) asked.add('<all sites>')
  const named = hosts.map((h) => (h.startsWith('*.') ? `all ${h.slice(2)} sites` : h))
  const sites = hosts.length > 3 ? 'Read and change your data on a number of websites' : `Read and change your data on ${named.length === 2 ? named.join(' and ') : named.length === 3 ? `${named[0]}, ${named[1]}, and ${named[2]}` : named.join(', ')}`
  const lines: string[] = []
  const left = new Set(asked)
  for (const [message, needs, covers] of WARNING_RULES) {
    if (!needs.every((p) => left.has(p))) continue
    for (const p of [...needs, ...covers]) left.delete(p)
    lines.push(message === '<sites>' ? sites : message)
  }
  return [...new Set(lines)]
}

// ---------------------------------------------------------------------------
// Native messaging hosts
// ---------------------------------------------------------------------------

const HOST_NOT_FOUND = 'Specified native messaging host not found.'
const HOST_FORBIDDEN = 'Access to the specified native messaging host is forbidden.'
const HOST_EXITED = 'Native host has exited.'
const HOST_ERROR = 'Error when communicating with the native messaging host.'
/** The most a host may send in one message. */
const HOST_MESSAGE_LIMIT = 1024 * 1024

/** OpenArc's own folder first, then where installers put manifests for Chromium browsers (an app made for Chrome installs only there). */
function hostManifestDirs(isolated: boolean): string[] {
  const own = join(app.getPath('userData'), 'NativeMessagingHosts')
  if (isolated) return [own]
  if (process.platform === 'darwin') {
    const support = join(homedir(), 'Library', 'Application Support')
    return [
      own,
      join(support, 'Google', 'Chrome', 'NativeMessagingHosts'),
      '/Library/Google/Chrome/NativeMessagingHosts',
      join(support, 'Chromium', 'NativeMessagingHosts'),
      '/Library/Application Support/Chromium/NativeMessagingHosts',
      join(support, 'Arc', 'User Data', 'NativeMessagingHosts'),
      join(support, 'Microsoft Edge', 'NativeMessagingHosts'),
      join(support, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts')
    ]
  }
  return [own, join(homedir(), '.config', 'google-chrome', 'NativeMessagingHosts'), '/etc/opt/chrome/native-messaging-hosts', join(homedir(), '.config', 'chromium', 'NativeMessagingHosts'), '/etc/chromium/native-messaging-hosts']
}

interface HostManifest {
  name: string
  path: string
  type: string
  allowed_origins?: string[]
}

async function fixtureFile(dir: string, path: string): Promise<boolean> {
  if (dirname(path) !== dir) return false
  const entry = await fs.lstat(path)
  return entry.isFile() && entry.nlink === 1
}

async function findHost(application: string): Promise<{ manifest: HostManifest; file: string } | null> {
  const isolated = app.commandLine.hasSwitch('oa-isolated-test') && app.commandLine.hasSwitch('user-data-dir')
  for (const dir of hostManifestDirs(isolated)) {
    const file = join(dir, `${application}.json`)
    try {
      if (isolated && (!(await fs.lstat(dir)).isDirectory() || !await fixtureFile(dir, file))) continue
      const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as HostManifest
      if (!manifest || manifest.name !== application || typeof manifest.path !== 'string' || manifest.type !== 'stdio') continue
      if (isolated) {
        const path = isAbsolute(manifest.path) ? manifest.path : join(dir, manifest.path)
        if (!await fixtureFile(dir, path)) continue
      }
      return { manifest, file }
    } catch {
      // Not in this folder.
    }
  }
  return null
}

interface Host {
  send(message: unknown): void
  stop(): void
}

/** Starts the host an extension named. Throws Chrome's error when there is none or it isn't for this extension. */
function startHost(extension: Electron.Extension, found: Awaited<ReturnType<typeof findHost>>, onMessage: (message: unknown) => void, onEnd: (error: string) => void): Host {
  if (!found) throw new Error(HOST_NOT_FOUND)
  if (!Array.isArray(found.manifest.allowed_origins) || !found.manifest.allowed_origins.includes(extension.url)) throw new Error(HOST_FORBIDDEN)
  const path = isAbsolute(found.manifest.path) ? found.manifest.path : join(dirname(found.file), found.manifest.path)
  if (!existsSync(path)) throw new Error(HOST_NOT_FOUND)
  let child: ChildProcess
  try {
    child = spawn(path, [extension.url], { cwd: dirname(path), shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
  } catch {
    throw new Error('Failed to start native messaging host.')
  }
  let ended = false
  const end = (error: string): void => {
    if (ended) return
    ended = true
    if (child.exitCode === null) child.kill()
    onEnd(error)
  }
  let buffer = Buffer.alloc(0)
  child.stdout!.on('data', (chunk: Buffer) => {
    if (ended) return
    // A message can be split across chunks, or share one with the next.
    buffer = Buffer.concat([buffer, chunk])
    while (!ended && buffer.length >= 4) {
      const length = buffer.readUInt32LE(0)
      if (length > HOST_MESSAGE_LIMIT) return end(HOST_ERROR)
      if (buffer.length < 4 + length) break
      let message: unknown
      try {
        message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'))
      } catch {
        return end(HOST_ERROR)
      }
      buffer = buffer.subarray(4 + length)
      onMessage(message)
    }
  })
  // A host that exits at once breaks the pipe; unhandled, that EPIPE would take the app down.
  child.stdin!.on('error', () => end(HOST_EXITED))
  child.on('error', () => end('Failed to start native messaging host.'))
  child.on('exit', () => end(HOST_EXITED))
  return {
    send: (message) => {
      if (ended || !child.stdin!.writable) return
      const body = Buffer.from(JSON.stringify(message ?? null), 'utf8')
      const header = Buffer.alloc(4)
      header.writeUInt32LE(body.length, 0)
      child.stdin!.write(Buffer.concat([header, body]))
    },
    stop: () => {
      if (ended) return
      ended = true
      // Closing its input is how Chrome asks a host to leave.
      child.stdin!.end()
      setTimeout(() => child.exitCode === null && child.kill(), 2000)
    }
  }
}

// ---------------------------------------------------------------------------

let quitting = false
app.on('before-quit', event => {
  quitting = true
  queueMicrotask(() => { if (event.defaultPrevented) quitting = false })
})

export function setupRuntime(api: ExtApi, tabsApi: TabsApi, ui: UiApi, hooks: Pick<ExtensionManager, 'disabledExtensions' | 'uninstall' | 'setEnabled' | 'reload'>): void {
  const { ses } = api

  // -------------------------------------------------------------------------
  // runtime.connectNative / sendNativeMessage
  // -------------------------------------------------------------------------

  interface Connection {
    extensionId: string
    sender: ApiEvent['sender']
    versionId?: number
    close(error?: string): void
  }
  const connections = new Map<string | symbol, Connection>()
  const permitted = (id: string): boolean => {
    const extension = !api.disposed && api.extension(id)
    return !!extension && api.has(extension, 'nativeMessaging')
  }
  const cancel = (matches: (connection: Connection) => boolean): void => {
    for (const connection of connections.values()) if (matches(connection)) connection.close(HOST_FORBIDDEN)
  }
  const unload = (id: string): void => cancel(connection => connection.extensionId === id)
  api.onForget(unload)
  api.onDispose(() => cancel(() => true))
  api.onAccessChanged(id => cancel(connection => (!id || connection.extensionId === id) && !permitted(connection.extensionId)))
  ses.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
    if (runningStatus === 'stopping' || runningStatus === 'stopped') cancel(connection => connection.versionId === versionId)
  })

  const pages = new Map<WebContents, () => void>()
  const watchPage = (page: WebContents): void => {
    if (pages.has(page)) return
    const lost = (): void => cancel(connection => connection.sender === page)
    const navigate = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (details.isMainFrame && !details.isSameDocument) lost()
    }
    page.once('destroyed', lost)
    page.once('render-process-gone', lost)
    page.on('did-start-navigation', navigate)
    pages.set(page, () => {
      page.off('destroyed', lost)
      page.off('render-process-gone', lost)
      page.off('did-start-navigation', navigate)
      pages.delete(page)
    })
  }

  const connect = (event: ApiEvent, application: string, request: { port: string } | { message: unknown }): Promise<unknown> => new Promise((resolve, reject) => {
    const { sender, extension } = event
    if (sender.isDestroyed() || !permitted(extension.id)) throw new Error(HOST_FORBIDDEN)
    if (typeof application !== 'string' || !/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(application)) throw new Error('Invalid native messaging host name specified.')
    const key = 'port' in request ? request.port : Symbol()
    if (connections.has(key)) throw new Error(HOST_ERROR)
    const channel = 'port' in request ? `crx-native-msg-${request.port}` : undefined
    const ipc = sender.ipc
    const page = event.type === 'frame' ? sender as WebContents : undefined
    const worker = event.type === 'service-worker' ? sender as Electron.ServiceWorkerMain : undefined
    const tell = (name: string, ...args: unknown[]): void => {
      try {
        if (!sender.isDestroyed()) sender.send(name, ...args)
      } catch {
        // The page or worker is gone.
      }
    }
    // Chrome keeps a worker alive until the port closes or the one-shot request settles.
    const task = worker?.startTask()
    let host: Host | undefined
    const queued: unknown[] = []
    const receive = (_event: unknown, message: unknown): void => {
      if (!host) queued.push(message)
      else host.send(message)
    }
    const close = (error?: string, reply?: unknown): void => {
      if (connections.get(key) !== connection) return
      connections.delete(key)
      queued.length = 0
      if (channel) ipc.removeListener(channel, receive)
      if (page && ![...connections.values()].some(other => other.sender === page)) pages.get(page)?.()
      host?.stop()
      if (error && channel && host) tell(`${channel}-disconnect`, error)
      if (error) reject(new Error(error))
      else resolve(reply)
      try {
        task?.end()
      } catch {
        // A stopped worker may already have released its task.
      }
    }
    // A disconnect, revocation or reload can arrive while the manifest is still being read.
    const connection = { extensionId: extension.id, sender, versionId: worker?.versionId, close }
    connections.set(key, connection)
    if (page) watchPage(page)
    if (channel) ipc.on(channel, receive)
    findHost(application).then(found => {
      if (connections.get(key) !== connection) return
      if (sender.isDestroyed() || !permitted(extension.id)) return close(HOST_FORBIDDEN)
      host = startHost(extension, found, reply => channel ? tell(channel, reply) : close(undefined, reply), close)
      if ('message' in request) host.send(request.message)
      else {
        for (const message of queued) host.send(message)
        queued.length = 0
        resolve(undefined)
      }
    }).catch(error => close(error.message))
  })
  api.handle('runtime.connectNative', (event, port: string, application: string) => connect(event, application, { port }))
  api.handle('runtime.sendNativeMessage', (event, application: string, message: unknown) => connect(event, application, { message }))
  api.handle('runtime.disconnectNative', (event, port: string) => {
    const connection = connections.get(port)
    if (connection?.sender === event.sender && connection.extensionId === event.extension.id) connection.close()
  })
  // -------------------------------------------------------------------------
  // runtime.getContexts
  // -------------------------------------------------------------------------

  const contextIds = new Map<string, string>()
  const idFor = (key: string, make: () => string): string => {
    let id = contextIds.get(key)
    if (!id) {
      if (contextIds.size > 2000) contextIds.clear()
      contextIds.set(key, (id = make()))
    }
    return id
  }
  const attempt = <T>(read: () => T): T | undefined => {
    try {
      return read()
    } catch {
      return undefined
    }
  }
  api.handle('runtime.getContexts', ({ extension }, filter: Json = {}) => {
    const contexts: Json[] = []
    for (const [versionId, info] of Object.entries(ses.serviceWorkers.getAllRunning())) {
      if (info.scope !== extension.url) continue
      contexts.push({ contextType: 'BACKGROUND', contextId: idFor(`worker:${extension.id}:${versionId}`, randomUUID), tabId: -1, windowId: -1, frameId: -1, incognito: false })
    }
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed() || wc.session !== ses) continue
      const tab = tabs.tabForWebContents(wc)
      const surface = ui.surfaceOf(wc)
      for (const frame of attempt(() => wc.mainFrame.framesInSubtree) ?? ([] as WebFrameMain[])) {
        const url = attempt(() => frame.url)
        if (!url || !url.startsWith(extension.url) || url.endsWith('#openarc-relay')) continue
        const top = attempt(() => frame.parent === null) ?? true
        const type = tab ? 'TAB' : (surface ?? (wc.getType() === 'backgroundPage' ? 'BACKGROUND' : wc.getURL().startsWith('devtools://') ? 'DEVELOPER_TOOLS' : 'OFFSCREEN_DOCUMENT'))
        const hosted = !tab && surface ? windows.byBaseWindow(BrowserWindow.fromWebContents(wc)?.getParentWindow() as BrowserWindow) : undefined
        const key = `${wc.id}:${attempt(() => frame.frameToken) ?? `${attempt(() => frame.processId)}.${attempt(() => frame.routingId)}`}`
        contexts.push({
          contextType: type,
          contextId: idFor(`context:${key}`, randomUUID),
          tabId: tab ? wc.id : -1,
          windowId: tab ? ((tabsApi.detailsFor(wc, extension)?.windowId as number | undefined) ?? -1) : (hosted?.win.id ?? -1),
          frameId: type === 'TAB' || !top ? (top ? 0 : (attempt(() => frame.frameTreeNodeId) ?? -1)) : -1,
          // Chromium's own id for the document is known only to its extension code; the caller's side fills in what it can find out.
          documentId: idFor(`document:${key}:${url}`, () => randomUUID().replace(/-/g, '').toUpperCase()),
          documentUrl: url,
          documentOrigin: extension.url.slice(0, -1),
          incognito: false
        })
      }
    }
    const lists: [string, string][] = [['contextTypes', 'contextType'], ['contextIds', 'contextId'], ['tabIds', 'tabId'], ['windowIds', 'windowId'], ['documentIds', 'documentId'], ['frameIds', 'frameId'], ['documentUrls', 'documentUrl'], ['documentOrigins', 'documentOrigin']]
    return contexts.filter((context) => {
      if (typeof filter.incognito === 'boolean' && filter.incognito !== context.incognito) return false
      // Document ids are matched where they are known, by the caller.
      return lists.every(([wanted, key]) => key === 'documentId' || !Array.isArray(filter[wanted]) || (filter[wanted] as unknown[]).includes(context[key]))
    })
  })

  // The store checks for updates on its own schedule (electron-chrome-web-store); nothing is waiting to be applied.
  api.handle('runtime.requestUpdateCheck', () => ({ status: 'no_update', version: '' }))
  api.handle('runtime.setUninstallURL', () => undefined)

  // Electron's own chrome.runtime.reload does nothing. Chrome answers nothing either: the extension is gone before it could.
  api.handle('runtime.reload', ({ extension }) => {
    const { id, name } = extension
    setTimeout(() => {
      if (!ses.extensions.getExtension(id)) return
      hooks.reload(id).catch((err: Error) => console.warn(`Extension ${name} not loaded again: ${err.message}`))
    }, 0)
  })
  // Chrome closes an extension's own pages when the extension goes: reloaded, updated, turned off or removed.

  ses.extensions.on('extension-unloaded', (_event, extension) => {
    unload(extension.id)
    if (quitting) return
    for (const id of tabsApi.ids()) {
      const wc = tabsApi.contents(id)
      if (!wc || wc.isDestroyed() || !wc.getURL().startsWith(extension.url)) continue
      try {
        tabs.closeTab(tabsApi.tab(id).id)
      } catch {
        // Closed already.
      }
    }
  })

  // -------------------------------------------------------------------------
  // extension
  // -------------------------------------------------------------------------

  // An extension runs in the profiles it is installed in, never in Incognito windows, and has no access to file:// pages.
  api.handle('extension.isAllowedIncognitoAccess', () => false)
  api.handle('extension.isAllowedFileSchemeAccess', () => false)
  api.handle('extension.setUpdateUrlData', () => undefined)

  // -------------------------------------------------------------------------
  // management
  // -------------------------------------------------------------------------

  const describe = (extension: Electron.Extension, enabled = true): Json => {
    const manifest = extension.manifest as { description?: string; short_name?: string; homepage_url?: string; update_url?: string; options_page?: string; options_ui?: { page?: string }; icons?: Record<string, string>; offline_enabled?: boolean }
    const declared = extension.path ? declaredPermissions(extension) : { permissions: [], origins: [] }
    const options = manifest.options_ui?.page ?? manifest.options_page
    return {
      id: extension.id,
      name: extension.name,
      shortName: manifest.short_name ?? extension.name,
      description: manifest.description ?? '',
      version: extension.version,
      type: 'extension',
      // From the store, or a folder the user loaded.
      installType: manifest.update_url ? 'normal' : 'development',
      enabled,
      mayDisable: true,
      ...(!enabled ? { mayEnable: !!extension.path } : {}),
      isApp: false,
      offlineEnabled: !!manifest.offline_enabled,
      homepageUrl: manifest.homepage_url ?? (manifest.update_url ? `https://chromewebstore.google.com/detail/${extension.id}` : ''),
      ...(manifest.update_url ? { updateUrl: manifest.update_url } : {}),
      optionsUrl: options ? `${extension.url}${options.replace(/^\//, '')}` : '',
      permissions: declared.permissions,
      hostPermissions: declared.origins,
      icons: Object.entries(manifest.icons ?? {}).map(([size, path]) => ({ size: Number(size), url: `${extension.url}${path.replace(/^\//, '')}` }))
    }
  }
  const find = (id: string): Electron.Extension => {
    const extension = api.extension(id) ?? hooks.disabledExtensions().find(item => item.id === id)
    if (!extension) throw new Error(`Failed to find extension with id ${id}.`)
    return extension
  }
  api.handle('management.getAll', () => [...ses.extensions.getAllExtensions().map(extension => describe(extension)), ...hooks.disabledExtensions().map(extension => describe(extension, false))])
  api.handle('management.get', (_event, id: string) => describe(find(id), !!api.extension(id)))
  api.handle('management.getSelf', ({ extension }) => describe(extension))
  api.handle('management.getPermissionWarningsById', (_event, id: string) => {
    const target = find(id)
    if (!target.path) return []
    const declared = declaredPermissions(target)
    return permissionWarnings({ permissions: declared.permissions, origins: [...declared.origins, ...declared.scriptable] })
  })
  api.handle('management.getPermissionWarningsByManifest', (_event, text: string) => {
    let manifest: { manifest_version?: number; permissions?: unknown[]; host_permissions?: unknown[]; content_scripts?: { matches?: string[] }[] }
    try {
      manifest = JSON.parse(text)
    } catch {
      throw new Error('Unable to parse manifest.')
    }
    if (!manifest || typeof manifest !== 'object') throw new Error('Unable to parse manifest.')
    const all = [...(manifest.permissions ?? []), ...(manifest.host_permissions ?? [])].filter((p): p is string => typeof p === 'string')
    const isHost = (p: string): boolean => p === '<all_urls>' || p.includes('://')
    return permissionWarnings({ permissions: all.filter((p) => !isHost(p)), origins: [...all.filter(isHost), ...(manifest.content_scripts ?? []).flatMap((s) => s.matches ?? [])] })
  })
  const confirm = async (message: string, detail: string, button: string): Promise<boolean> => {
    const parent = windows.focused()?.win
    const options = { type: 'none' as const, message, detail, buttons: [button, 'Cancel'], defaultId: 1, cancelId: 1 }
    const { response } = await (parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
    return response === 0
  }
  const uninstall = async (caller: Electron.Extension, target: Electron.Extension, ask: boolean): Promise<void> => {
    // As in Chrome: an extension may remove itself without asking; removing another always asks.
    if ((ask || target.id !== caller.id) && !(await confirm(`Remove “${target.name}”?`, target.id === caller.id ? '' : `“${caller.name}” would like to remove this extension.`, 'Remove'))) {
      throw new Error('Extension uninstall canceled by user.')
    }
    if (!api.extension(caller.id)) throw new Error('The requesting extension is no longer enabled.')
    await hooks.uninstall(target.id)
  }
  api.handle('management.uninstallSelf', ({ extension }, options: { showConfirmDialog?: boolean } = {}) => uninstall(extension, extension, !!options?.showConfirmDialog))
  api.handle('management.uninstall', ({ extension }, id: string, options: { showConfirmDialog?: boolean } = {}) => uninstall(extension, find(id), !!options?.showConfirmDialog))
  api.handle('management.setEnabled', async ({ extension }, id: string, enabled: boolean) => {
    const target = find(id)
    if (enabled === !!api.extension(id)) return
    if (enabled && !(await confirm(`Enable “${target.name}”?`, `“${extension.name}” would like to turn on this extension.`, 'Enable'))) throw new Error('User did not accept re-enable permissions.')
    if (!api.extension(extension.id)) throw new Error('The requesting extension is no longer enabled.')
    await hooks.setEnabled(id, enabled)
  })
  for (const method of ['launchApp', 'setLaunchType', 'createAppShortcut', 'generateAppForLink']) {
    api.handle(`management.${method}`, () => {
      throw new Error('OpenArc has no Chrome apps.')
    })
  }

  // onInstalled/onEnabled when an extension appears, onDisabled/onUninstalled when one goes: told to the others.
  const seen = new Set([...ses.extensions.getAllExtensions(), ...hooks.disabledExtensions()].map(e => e.id))
  const lastInfo = new Map<string, Json>()
  ses.extensions.on('extension-loaded', (_e, extension) => {
    const info = describe(extension)
    lastInfo.set(extension.id, info)
    const name = seen.has(extension.id) ? 'management.onEnabled' : 'management.onInstalled'
    seen.add(extension.id)
    for (const id of api.listening(name)) if (id !== extension.id) api.send(id, name, info)
  })
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    const info = { ...(lastInfo.get(extension.id) ?? describe(extension)), enabled: false }
    for (const id of api.listening('management.onDisabled')) if (id !== extension.id) api.send(id, 'management.onDisabled', info)
  })
  api.onForget((extensionId) => {
    seen.delete(extensionId)
    lastInfo.delete(extensionId)
    for (const id of api.listening('management.onUninstalled')) if (id !== extensionId) api.send(id, 'management.onUninstalled', extensionId)
  })
}
