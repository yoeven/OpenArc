import { app, net, session, shell, webContents, type BaseWindow, type Certificate, type Session, type WebContents } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ElectronChromeExtensions, setSessionPartitionResolver } from 'electron-chrome-extensions'
import { installChromeWebStore, installExtension } from 'electron-chrome-web-store'
import type { Download, OverlayState, Rect, SystemAccessIssue, SystemAccessTarget, Tab, WindowState } from '@shared/types'
import { externalProtocol, isExternalAddress, isSignInUrl, signInUserAgent, siteSettingsOrigin } from '@shared/urls'
import { requiresStorageContext, storageAccessKey, storageAccessParent } from '@shared/storageAccess'
import { isInternalPage } from '@shared/internalPages'
import { installThreatWarnings } from './threatNavigation'
import { watchProtection } from './threatProtection'
import { initSiteAppearance } from './siteAppearance'
import { requestHub } from './requestHub'
import { forgetCertificateExceptions, noteValidCertificate, releaseCertificateExceptions, setupCertificateExceptions } from './certificateExceptions'
import { allowPageDownload } from './automaticDownloads'
import { prepareDockProgress } from './dock'
import { downloadQuarantine } from './downloadSecurity'
import { releaseContentRules, setContentRules, type SiteContent } from './siteContent'
import { configurePdfDownloads } from './pdfDocuments'
import { watchWebSharePolicy } from './webSharePolicy'
import { WebProtocols } from './webProtocols'
import { registerWebNotifications, refreshWebNotifications, retryWebNotificationHistory, setupWebNotifications, type NotificationChange } from './webNotifications'
import { nativeWindowId, nativeWindows } from './nativeWindows'
import { PrivateNotifications } from './privateNotifications'
import { extensionDownloadAllowed, networkPermission } from './networkAccess'
import { applySessionSettings, embeddedCookieMode, notifyCookieSettings, permissionBlockedByDefault, releasePrivateSessionSettings } from './browserSettings'
import { allowDocumentStorage, canAskForStorage, revokeDocumentStorage } from './embeddedStorage'
import { grantPrivateCookies, refreshPrivateCookies } from './privateCookies'
import { devServerUrl, isDev, preloadPath, rendererDir } from './paths'
import { store, uid } from './store'
import { removeProfileFiles } from './profileData'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'
import { setupDeviceChoosers } from './devices'
import { confirmPopupLaunch, externalPopupOwner } from './externalAppPopup'
import { confirmPrepared, isExtensionIcon, prepareExtension } from './extensionAccess'
import { bindExtensionTab, setupExtensionApis } from './extensionApis'
import { ExtensionManager } from './extensions'
import { chooseDisplay } from './displayCapture'
import { livePermissionFrame, permissionFrame, watchPermissionSource } from './permissionSource'
export { pickScreenSource } from './displayCapture'
import { checkNotifications, checkSystemAccess, systemAccessStatus, systemPermissionState, systemTarget } from './systemAccess'
import { pip } from './pip'

const sessions = new Map<string, Session>()
const protocolHandlers = new WeakMap<Session, WebProtocols>()

export function webProtocolsFor(ses: Session): WebProtocols | undefined {
  return protocolHandlers.get(ses)
}
const extensionsBySession = new Map<Session, ElectronChromeExtensions>()
const releaseSessions = new WeakMap<Session, () => void>()

const pendingSaves = new WeakMap<WebContents, { url: string; origin: string; expires: number; windowId: number }[]>()
type DocumentGets = { pending?: string; committed?: string }
const documentGets = new WeakMap<WebContents, DocumentGets>()

function trackDocumentGets(page: WebContents): DocumentGets {
  const state: DocumentGets = {}
  documentGets.set(page, state)
  // Attachments, cancelled loads and 204s leave the previous document and its method intact.
  page.on('did-navigate', (_event, url) => {
    state.committed = state.pending === url.split('#', 1)[0] ? state.pending : undefined
    state.pending = undefined
  })
  page.on('did-stop-loading', () => { state.pending = undefined })
  return state
}

/** Downloading a viewer's source issues a GET. Never turn a form result into a different request. */
export function canSaveDocument(wc: WebContents, url: string): boolean {
  if (/^(file|blob|data):/i.test(url)) return true
  return documentGets.get(wc)?.committed === url.split('#', 1)[0]
}

/** Certificate failures leave the failed request pending, before a document commits. */
export function canRetryDocument(wc: WebContents, url: string): boolean {
  return documentGets.get(wc)?.pending === url.split('#', 1)[0]
}

/** Save As belongs to the initiating page, including when the server redirects the request. */
export function askWhereToSaveOnce(wc: WebContents, url: string, windowId: number): () => void {
  const now = Date.now()
  const request = { url: url.split('#')[0], origin: wc.mainFrame.origin, expires: now + 60_000, windowId }
  // A failed transfer may never reach will-download. A retry after a window move supersedes it.
  const pending = pendingSaves.get(wc)?.filter(p => p.expires > now && (p.url !== request.url || p.windowId === windowId)) ?? []
  pending.push(request)
  pendingSaves.set(wc, pending)
  return () => {
    const current = pendingSaves.get(wc)
    if (current) pendingSaves.set(wc, current.filter(p => p !== request))
  }
}

export function saveDownloadAs(wc: WebContents, url: string, windowId: number): void {
  const cancel = askWhereToSaveOnce(wc, url, windowId)
  try {
    wc.downloadURL(url)
  } catch (error) {
    cancel()
    throw error
  }
}

function takeSaveRequest(wc: WebContents | undefined, item: Electron.DownloadItem): number | undefined {
  const pending = wc && pendingSaves.get(wc)
  if (!pending?.length) return
  // castLabs 45 reports the page origin even for wc.downloadURL. A clicked site link
  // has a renderer gesture and must never claim the browser's pending chooser.
  if (item.hasUserGesture()) return
  const origin = item.getInitiatorOrigin()
  const original = (item.getURLChain()[0] ?? item.getURL()).split('#')[0]
  const index = pending.findIndex(p => p.url === original && (!origin || p.origin === origin) && p.expires > Date.now())
  if (index >= 0) return pending.splice(index, 1)[0].windowId
}

export function cleanUserAgent(ua: string): string {
  // Chromium's reduced desktop UA discloses the major version only.
  return ua.replace(/\s(Electron|open-arc|OpenArc)\/\S+/g, '').replace(/\bChrome\/(\d+)\.\d+\.\d+\.\d+\b/, 'Chrome/$1.0.0.0')
}

function sessionSignInUserAgent(ses: Session): string {
  return signInUserAgent(ses.getUserAgent(), process.versions.electron.split('+')[0])
}

interface BrowserHints {
  brands: { brand: string; version: string }[]
  mobile: boolean
  platform: string
}

let clientHints: Record<string, string> | undefined

/** Electron exposes low-entropy hints to JavaScript but omits them from top-level navigations. Read only from our own shell. */
export function listenForBrowserHints(shell: WebContents): void {
  if (clientHints) return
  shell.ipc.once('browser-hints', (event, data: BrowserHints) => {
    if (event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame || !data?.brands?.length) return
    clientHints = {
      'Sec-CH-UA': data.brands.map(({ brand, version }) => `${JSON.stringify(brand)};v=${JSON.stringify(version)}`).join(', '),
      'Sec-CH-UA-Mobile': data.mobile ? '?1' : '?0',
      'Sec-CH-UA-Platform': JSON.stringify(data.platform)
    }
  })
}

function setupBrowserIdentity(ses: Session): void {
  requestHub(ses).set('beforeRequest', 'document-method', details => {
    if (details.resourceType !== 'mainFrame') return
    const page = details.webContents ?? (details.webContentsId && webContents.fromId(details.webContentsId))
    if (!page) return
    const state = documentGets.get(page) ?? trackDocumentGets(page)
    state.pending = details.method === 'GET' && /^https?:/i.test(details.url) ? details.url.split('#', 1)[0] : undefined
  }, ['http://*/*', 'https://*/*'], ['mainFrame'])
  requestHub(ses).set('beforeSendHeaders', 'identity', (details) => {
    const { url, requestHeaders, resourceType } = details
    if (isSignInUrl(url)) return { requestHeaders: { ...requestHeaders, 'User-Agent': sessionSignInUserAgent(ses) } }
    if (!clientHints || resourceType !== 'mainFrame' || !url.startsWith('https://')) return
    // Respect native hints and explicit user-agent overrides (e.g. device emulation).
    for (const name in requestHeaders) {
      if (/^sec-ch-ua/i.test(name)) return
      if (name.toLowerCase() === 'user-agent' && requestHeaders[name] !== ses.getUserAgent()) return
    }
    return { requestHeaders: { ...requestHeaders, ...clientHints } }
  }, ['https://*/*'])
}

/** A rejected sign-in leaves cookies that make Google reject every later attempt straight away. */
export async function clearSignInRejection(ses: Session): Promise<void> {
  const cookies = await ses.cookies.get({ domain: 'google.com' })
  await Promise.all(
    cookies
      .filter((c) => c.name === '__Host-GAPS' || c.name === 'OTZ')
      .map((c) => ses.cookies.remove(`https://${c.domain?.replace(/^\./, '')}${c.path ?? '/'}`, c.name).catch(() => undefined))
  )
}

/** Serves internal pages like openarc://history from the UI renderer bundle. */
function handleInternalProtocol(ses: Session, ui = false): (() => void) | undefined {
  if (ses.protocol.isProtocolHandled('openarc')) return
  ses.protocol.handle('openarc', async (req) => {
    const url = new URL(req.url)
    const valid = ui ? url.host === 'ui' && !url.username && !url.password : isInternalPage(url)
    if (!valid || req.method !== 'GET') return new Response('Not found', { status: 404 })
    const path = url.pathname === '' ? '/' : url.pathname
    // Site details end in a hostname. On reload its TLD is not an asset extension.
    const siteDetails = url.hostname === 'browser-settings' && /^\/(?:privacy\/)?content\/site\/[^/]+$/i.test(path)
    const isDoc = siteDetails || path === '/' || !/\.[a-z0-9]+$/i.test(path.split('/').pop() ?? '')
    if (isDev) {
      const target = isDoc && !path.startsWith('/@') && !path.startsWith('/src') && !path.startsWith('/node_modules') ? `${devServerUrl}/` : `${devServerUrl}${path}${url.search}`
      return net.fetch(target)
    }
    const assetPath = path.includes('/assets/') ? path.slice(path.indexOf('/assets/')) : path
    const file = isDoc ? join(rendererDir, 'index.html') : join(rendererDir, assetPath)
    if (file !== rendererDir && !file.startsWith(rendererDir + sep)) return new Response('Not found', { status: 404 })
    const response = await net.fetch(pathToFileURL(file).toString())
    const headers = new Headers(response.headers)
    headers.set('Content-Security-Policy', "frame-ancestors 'none'")
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Referrer-Policy', 'no-referrer')
    return new Response(response.body, { status: response.status, headers })
  })
  return () => ses.protocol.unhandle('openarc')
}

// ---------------------------------------------------------------------------
// Site permissions (persisted per origin)
// ---------------------------------------------------------------------------

type PermissionSetting = 'allow' | 'block'
let permissionsFile = ''
let sitePermissions: Record<string, Record<string, PermissionSetting>> = {}

function readPermissions(file: string): typeof sitePermissions {
  const entries = JSON.parse(readFileSync(file, 'utf8')) as typeof sitePermissions
  // An older approval cannot identify either the embedding site or the intended third party.
  for (const [site, permissions] of Object.entries(entries)) {
    for (const key of ['storage-access', 'top-level-storage-access']) if (permissions[key] === 'allow') delete permissions[key]
    if (!Object.keys(permissions).length) delete entries[site]
  }
  return entries
}

function loadPermissions(): void {
  permissionsFile = join(app.getPath('userData'), 'site-permissions.json')
  if (existsSync(permissionsFile)) {
    try {
      sitePermissions = readPermissions(permissionsFile)
    } catch {
      sitePermissions = {}
    }
  }
}

interface PrivateGroup {
  profileId: string
  sessionId: string
  cookieExceptions: string[]
  members: Set<number>
  entries: typeof sitePermissions
  pages?: Session
  notifications?: PrivateNotifications
  downloads?: Set<Electron.DownloadItem>
}

const scopedPermissions = new WeakMap<Session, { entries: typeof sitePermissions; file?: string; group?: PrivateGroup }>()

function commitPermissions(ses: Session | undefined, next: typeof sitePermissions): void {
  const scope = ses && scopedPermissions.get(ses)
  if (!scope || scope.file) {
    const file = scope?.file ?? permissionsFile
    const temp = file + '.' + uid()
    try {
      writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
      renameSync(temp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(temp, { force: true })
      throw error
    }
  }
  // The profile, its UI and its request handlers share this map by identity.
  const current = allSitePermissions(ses)
  for (const site of Object.keys(current)) if (!Object.hasOwn(next, site)) delete current[site]
  Object.assign(current, next)
}

export function getSitePermissions(origin: string, ses?: Session): Record<string, PermissionSetting> {
  return allSitePermissions(ses)[origin] ?? {}
}

export function setSitePermission(origin: string, permission: string, setting: PermissionSetting | 'ask', ses?: Session): void {
  setSitePermissions(origin, [permission], setting, ses)
}

function setSitePermissions(origin: string, permissions: string[], setting: PermissionSetting | 'ask', ses?: Session): void {
  if (!origin || origin === 'null' || !permissions.length) return
  const next = { ...allSitePermissions(ses) }
  const entry = { ...next[origin] }
  for (const permission of permissions) {
    if (setting === 'allow' && (permission === 'fileSystem' || requiresStorageContext(permission))) return
    if (permission.startsWith('storage-access:') && (!storageAccessParent(permission) || siteSettingsOrigin(origin) !== origin)) return
    if (permission === 'notifications' && ses && !ses.isPersistent()) return
    if ((permission === 'sound' || permission === 'javascript' || permission === 'images' || permission === 'automaticPictureInPicture') && siteSettingsOrigin(origin) !== origin) return
    if (setting === 'allow' && permission.startsWith('openExternal:') && !trustedExternalOrigin(URL.parse(origin))) return
    if (permission === 'storage-access' && setting === 'block') {
      for (const key of Object.keys(entry)) if (storageAccessParent(key)) delete entry[key]
    }
    if ((permission === 'camera' || permission === 'microphone') && entry['camera+microphone']) {
      entry.camera ??= entry['camera+microphone']
      entry.microphone ??= entry['camera+microphone']
      delete entry['camera+microphone']
    }
    if (setting === 'ask') delete entry[permission]
    else entry[permission] = setting
  }
  if (Object.keys(entry).length) next[origin] = entry
  else delete next[origin]
  commitPermissions(ses, next)
  const matches = (site: string): boolean => site === origin
  for (const permission of permissions) {
    const change = permission === 'notifications' ? (setting === 'allow' ? 'grant' : [origin]) : undefined
    refreshPermissions(ses, matches, permission, change)
  }
}

export function allSitePermissions(ses?: Session): Record<string, Record<string, PermissionSetting>> {
  return (ses && scopedPermissions.get(ses)?.entries) ?? sitePermissions
}

export function resetSitePermissions(origin?: string | ((site: string) => boolean), ses?: Session): void {
  const matches = typeof origin === 'function' ? origin : (site: string) => origin === undefined || origin === site
  const next = structuredClone(allSitePermissions(ses))
  const revoked = origin === undefined ? 'all' : typeof origin === 'string' ? [origin] : Object.keys(next).filter(matches)
  for (const [site, permissions] of Object.entries(next)) {
    if (!matches(site)) {
      for (const key of Object.keys(permissions)) {
        const parent = storageAccessParent(key)
        if (parent && matches(parent)) delete permissions[key]
      }
      if (Object.keys(permissions).length) continue
    }
    delete next[site]
  }
  commitPermissions(ses, next)
  if (ses) protocolHandlers.get(ses)?.reset(matches)
  if (ses) forgetCertificateExceptions(ses, host => matches(`https://${host.includes(':') ? `[${host}]` : host}`))
  refreshPermissions(ses, matches, undefined, revoked)
}

function groupWindows(group: PrivateGroup): WindowState[] {
  return [...group.members].map(id => store.state.windows[id]).filter(w => w?.kind === 'incognito' && w.profileId === group.profileId)
}

export function privatePeers(windowId: number): WindowState[] {
  const group = activePrivateUi.get(windowId)?.group
  return group ? groupWindows(group) : []
}

export function contentOwner(ses: Session) {
  const group = scopedPermissions.get(ses)?.group
  if (group) {
    for (const id of group.members) {
      const w = store.state.windows[id]
      if (w?.kind === 'incognito' && w.profileId === group.profileId) return w
    }
    return
  }
  const profileId = profileIdForSession(ses)
  return store.state.profiles.find(profile => profile.id === profileId)
}

function setContentFlag(ses: Session, key: 'downloadPdfs' | 'blockImages' | 'blockJavaScript' | 'blockSound', enabled: boolean): void {
  const group = scopedPermissions.get(ses)?.group
  const owners = group ? groupWindows(group) : [contentOwner(ses)]
  store.update(() => {
    for (const owner of owners) {
      if (!owner) continue
      if (enabled) owner[key] = true
      else delete owner[key]
    }
  }, { persist: ses.isPersistent() })
}

export function setPdfDownloads(ses: Session, download: boolean): void {
  const owner = contentOwner(ses)
  if (!owner || typeof download !== 'boolean' || (owner.downloadPdfs === true) === download) return
  configurePdfDownloads(ses, download)
  setContentFlag(ses, 'downloadPdfs', download)
}

// The Incognito shell and the pages it controls share the permission map, but not a network session.
const contentSessions = new WeakMap<typeof sitePermissions, Session>()
const contentDefaults = { javascript: 'blockJavaScript', images: 'blockImages' } as const

export function siteContentSetting(ses: Session, origin: string, kind: SiteContent): PermissionSetting {
  if (!/^https?:\/\//.test(origin)) return 'allow'
  return getSitePermissions(origin, ses)[kind] ?? (contentOwner(ses)?.[contentDefaults[kind]] ? 'block' : 'allow')
}

function refreshSiteContent(ses?: Session): void {
  const entries = allSitePermissions(ses)
  const pageSession = contentSessions.get(entries)
  if (!pageSession) return
  const owner = contentOwner(pageSession)
  const exceptions = Object.values(entries)
  setContentRules(pageSession, 'site', {
    javascript: !!owner?.blockJavaScript || exceptions.some(item => item?.javascript === 'block'),
    images: !!owner?.blockImages || exceptions.some(item => item?.images === 'block'),
    setting: (kind, url) => siteContentSetting(pageSession, URL.parse(url)?.origin ?? '', kind)
  })
}

export function setSiteContentDefault(ses: Session, kind: SiteContent, blocked: boolean): void {
  if ((kind !== 'javascript' && kind !== 'images') || typeof blocked !== 'boolean') return
  const owner = contentOwner(ses)
  const field = contentDefaults[kind]
  if (!owner || !!owner[field] === blocked) return
  setContentFlag(ses, field, blocked)
  refreshSiteContent(ses)
  refreshSiteControls(ses)
}

export function setSoundDefault(ses: Session, blocked: boolean): void {
  const owner = contentOwner(ses)
  if (!owner || !!owner.blockSound === blocked) return
  setContentFlag(ses, 'blockSound', blocked)
  refreshSiteSound(ses)
  refreshSiteControls(ses)
}

export function siteSound(ses: Session, origin: string, extensions = true) {
  const rule = extensions && extensionContentSetting(ses, 'sound', origin + '/')
  const saved = getSitePermissions(origin, ses).sound
  const setting = rule || saved || (contentOwner(ses)?.blockSound ? 'block' : 'allow')
  return { blocked: setting === 'block', controlled: !!rule, inherited: !rule && !saved }
}

// Site policy and tab mute are independent. Releasing either must retain the other.
const soundPages = new WeakSet<WebContents>()
const blockedPages = new WeakSet<WebContents>()

function soundOrigin(wc: WebContents, url: string) {
  if (url.startsWith('about:blank') && !wc.mainFrame.detached) return wc.mainFrame.origin
  return URL.parse(url)?.origin
}

export function applySiteSound(wc: WebContents, url = wc.getURL(), muted?: boolean): void {
  if (wc.isDestroyed()) return
  soundPages.add(wc)
  const origin = soundOrigin(wc, url)
  const blocked = !!origin && /^https?:\/\//.test(origin) && siteSound(wc.session, origin).blocked
  const tab = tabs.tabForWebContents(wc)
  const silent = blocked || (muted ?? !!tab?.muted)
  if (silent || muted !== undefined || blockedPages.has(wc)) wc.setAudioMuted(silent)
  if (blocked) blockedPages.add(wc)
  else blockedPages.delete(wc)
  if (tab && !!tab.siteMuted !== blocked) tabs.patch(tab.id, { siteMuted: blocked })
}

export function refreshSiteSound(ses: Session): void {
  for (const wc of webContents.getAllWebContents()) {
    if (soundPages.has(wc) && !wc.isDestroyed() && allSitePermissions(wc.session) === allSitePermissions(ses)) applySiteSound(wc)
  }
}

function trustedExternalOrigin(url: URL | null): boolean {
  return !!url && (url.protocol === 'https:' || (url.protocol === 'http:' && /^(?:(?:.*\.)?localhost\.?|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)))
}

function externalApplication(scheme: string): string {
  try {
    const name = app.getApplicationNameForProtocol(scheme + ':').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim()
    return name === app.name ? '' : name
  } catch {
    return ''
  }
}

// Chromium permits one launch before another user input, including for remembered origins.
const externalSpent = new WeakSet<WebContents>()
const externalPending = new WeakSet<WebContents>()
const pendingWebProtocols = new WeakMap<WebContents, { requestId: string; scheme: string; template: string }>()

export function permitExternalLaunch(wc: WebContents): void {
  externalSpent.delete(wc)
}

export function requestWebProtocol(wc: WebContents, frame: Electron.WebFrameMain, scheme: string, template: string, remove: boolean): void {
  if (wc.isDestroyed() || frame.isDestroyed() || frame.detached || frame !== wc.mainFrame) return
  const origin = frame.origin
  const registry = protocolHandlers.get(wc.session)
  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  if (!registry || !tab || !win || !trustedExternalOrigin(URL.parse(origin))) return
  const current = (): boolean => {
    if (wc.isDestroyed() || frame.isDestroyed() || frame.detached || frame !== wc.mainFrame || frame.origin !== origin) return false
    if (win.win.isDestroyed() || !win.win.isVisible() || win.win.isMinimized() || protocolHandlers.get(wc.session) !== registry) return false
    return tabs.tabForWebContents(wc)?.id === tab.id && win.isShowing(tab.id) && URL.parse(wc.getURL())?.origin === origin
  }
  if (!current()) return
  const pending = pendingWebProtocols.get(wc)
  if (pending?.scheme === scheme && pending.template === template) {
    if (remove) win.dismissRequest(pending.requestId)
    else return
  }
  try {
    const request = registry.request(origin, scheme, template, remove)
    if (!request) return
    const requestId = uid()
    pendingWebProtocols.set(wc, { requestId, scheme, template })
    queuePermission(wc, win, requestId, (allow, remember) => {
      if (pendingWebProtocols.get(wc)?.requestId !== requestId) return
      pendingWebProtocols.delete(wc)
      if (!remember || !current()) return
      try {
        request.answer(allow)
      } catch {
        win.toast('Couldn’t save protocol handler settings')
      }
    }, frame)
    const webProtocol = { scheme, previousOrigin: request.previousOrigin }
    presentPermission(win, tab.id, { requestId, origin, permission: 'protocol-handler', webProtocol })
  } catch {
    win.toast('Couldn’t update protocol handler settings')
  }
}

function handleExternalApp(wc: WebContents, details: Electron.OpenExternalPermissionRequest, callback: (allow: boolean) => void): void {
  if (!wc || wc.isDestroyed() || externalSpent.has(wc) || externalPending.has(wc)) return callback(false)
  const scheme = externalProtocol(details.externalURL ?? '')
  const source = URL.parse(details.requestingUrl)
  if (!scheme || !source || !/^https?:$/.test(source.protocol)) return callback(false)
  const origin = source.origin
  const frames = details.isMainFrame ? [wc.mainFrame] : wc.mainFrame.framesInSubtree.filter(f => f !== wc.mainFrame && !f.isDestroyed() && !f.detached && f.origin === origin)
  // Electron supplies origin and isMainFrame but not the frame id. Never guess between siblings.
  if (frames.length !== 1) return callback(false)
  const frame = frames[0]
  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  const canRemember = trustedExternalOrigin(source)
  const popup = !tab && details.isMainFrame && canRemember ? externalPopupOwner(wc) : undefined
  const owner = win?.win ?? popup
  const permissions = allSitePermissions(wc.session)
  const current = (): boolean => {
    if (!owner || owner.isDestroyed() || !owner.isVisible() || owner.isMinimized()) return false
    if (wc.isDestroyed() || frame.isDestroyed() || frame.detached || frame.origin !== origin || allSitePermissions(wc.session) !== permissions) return false
    if (popup) return externalPopupOwner(wc) === popup && wc.mainFrame === frame
    return !!win && !!tab && (win.isShowing(tab.id) || win.state.peekTabId === tab.id) && tabs.tabForWebContents(wc)?.id === tab.id
  }
  if (!current()) return callback(false)
  const link = details.externalURL ?? ''
  const destination = protocolHandlers.get(wc.session)?.destination(link)
  if (destination) {
    // Cancel the OS request first. A provider must still be selected after cancellation.
    callback(false)
    if (!details.isMainFrame) return
    externalSpent.add(wc)
    setImmediate(() => {
      if (current() && protocolHandlers.get(wc.session)?.destination(link) === destination) void wc.loadURL(destination).catch(() => undefined)
    })
    return
  }
  const key = `openExternal:${scheme}`
  const saved = getSitePermissions(origin, wc.session)[key]
  if (saved === 'block') return callback(false)
  externalSpent.add(wc)
  const application = externalApplication(scheme)
  if (!application) return callback(false)
  if (saved === 'allow' && canRemember) return callback(true)
  externalPending.add(wc)
  const allowed = (): boolean => !wc.isDestroyed() && getSitePermissions(origin, wc.session)[key] !== 'block'
  const answer = (allow: boolean, remember: boolean): void => {
    externalPending.delete(wc)
    if (!allow || !current() || externalApplication(scheme) !== application || !allowed()) return callback(false)
    if (remember && canRemember) {
      try {
        setSitePermission(origin, key, 'allow', wc.session)
      } catch {
        return callback(false)
      }
    }
    callback(true)
  }
  if (popup) return confirmPopupLaunch(popup, origin, application, answer, cancel => watchRules(wc.session, () => {
    if (!allowed()) cancel()
  }))
  if (!win || !tab) return answer(false, false)
  const requestId = uid()
  queuePermission(wc, win, requestId, answer, frame, allowed)
  presentPermission(win, tab.id, { requestId, origin, permission: key, external: { application, canRemember } })
}

/** A typed address never inherits a website's consent to launch a native app. */
export function requestExternalAddress(win: BrowserWindowController, value: string): void {
  if (typeof value !== 'string' || !isExternalAddress(value)) return
  const scheme = externalProtocol(value)
  if (!scheme) return
  const ses = win.kind !== 'incognito' && sessions.get(win.state.profileId)
  const destination = ses && protocolHandlers.get(ses)?.destination(value)
  if (destination) {
    win.closeOverlay()
    win.newTab({ url: destination })
    return
  }
  if (/^web\+[a-z]+:(?!\/\/)/i.test(value)) {
    win.closeOverlay()
    win.toast('No website can open this link')
    return
  }
  const application = externalApplication(scheme)
  if (!application) {
    win.closeOverlay()
    win.toast('No application can open this link')
    return
  }
  const requestId = uid()
  pendingPermissions.set(requestId, allow => {
    if (!allow || win.win.isDestroyed() || !win.win.isVisible() || win.win.isMinimized() || externalApplication(scheme) !== application) return
    void shell.openExternal(new URL(value).href).catch(() => {
      if (!win.win.isDestroyed()) win.toast('Couldn’t open this link')
    })
  })
  presentPermission(win, undefined, { requestId, origin: '', permission: `openExternal:${scheme}`, external: { application, canRemember: false, typed: true } })
}

const PROMPTED = new Set(['media', 'geolocation', 'geolocation-approximate', 'notifications', 'midi', 'midiSysex', 'clipboard-read', 'idle-detection', 'window-management', 'storage-access', 'fileSystem', 'local-fonts', 'local-network', 'local-network-access', 'loopback-network',
  'persistent-storage', 'captured-surface-control', 'automatic-fullscreen', 'ar', 'vr', 'hand-tracking'])
const ALLOWED_BY_DEFAULT = new Set(['screen-wake-lock', 'background-sync', 'sensors', 'mediaKeySystem', 'payment-handler'])
/** Electron 45 routes getDisplayMedia through display-capture before the source picker. */
const AUTO_ALLOW = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'keyboardLock', 'speaker-selection', 'display-capture'])

type MediaKind = 'camera' | 'microphone'

/** Camera and microphone are stored separately (like Chrome); older combined entries still count for both. */
function mediaSetting(saved: Record<string, PermissionSetting>, kind: MediaKind): PermissionSetting | undefined {
  return saved[kind] ?? saved['camera+microphone']
}

function mediaKinds({ mediaTypes: types }: Electron.MediaAccessPermissionRequest): MediaKind[] {
  if (!Array.isArray(types) || types.some(type => type !== 'video' && type !== 'audio')) return []
  const kinds: MediaKind[] = []
  if (types.includes('video')) kinds.push('camera')
  if (types.includes('audio')) kinds.push('microphone')
  return kinds
}

function activeRule(ses: Session, origin: string, key: string): ContentRule | undefined {
  const type = CONTENT_TYPE[key]
  return type ? extensionContentRule(ses, type, origin) : undefined
}

export function permissionRule(ses: Session, origin: string, key: string): ContentSetting | undefined {
  return ruleSetting(activeRule(ses, origin, key))
}

export function canDeliverNotifications(wc: WebContents, origin: string): boolean {
  return decision(wc.session, wc, origin, 'notifications') === 'allow' && systemPermissionState('notifications') === 'granted'
}

function decision(ses: Session, wc: WebContents | null, origin: string, key: string, embeddingOrigin?: string): PermissionSetting | 'ask' {
  if (key === 'notifications' && !ses.isPersistent()) return 'block'
  if (requiresStorageContext(key)) {
    if (key === 'top-level-storage-access') return 'block'
    const saved = getSitePermissions(origin, ses)
    if (saved[key] === 'block') return 'block'
    const parent = wc && !wc.isDestroyed() && !wc.isCrashed() ? wc.mainFrame.origin : URL.parse(embeddingOrigin ?? '')?.origin
    if (!parent || embeddedCookieMode(ses, origin, parent) === 'block') return 'block'
    const pair = parent !== origin && storageAccessKey(parent)
    if (pair && saved[pair]) return saved[pair]
    return permissionBlockedByDefault(key, ses) ? 'block' : 'ask'
  }
  const rule = activeRule(ses, origin, key)
  const forced = ruleSetting(rule)
  if (forced === 'allow' || forced === 'block') return forced
  const temporary = wc && tabGrant(wc)?.origins.get(origin)?.get(key)
  if (forced === 'ask') return temporary && temporary.rule === rule ? temporary.setting : 'ask'
  const saved = getSitePermissions(origin, ses)
  const value = key === 'camera' || key === 'microphone' ? mediaSetting(saved, key) : saved[key]
  if (value && !(key === 'fileSystem' && value === 'allow')) return value
  if (permissionBlockedByDefault(key, ses)) return 'block'
  if (temporary && !temporary.rule) return temporary.setting
  return ALLOWED_BY_DEFAULT.has(key) ? 'allow' : 'ask'
}

export function permissionStates(origin: string, wc: WebContents, siteOnly = false): Record<string, 'granted' | 'denied' | 'prompt'> {
  const states: ReturnType<typeof permissionStates> = {}
  for (const key of ['camera', 'microphone', ...PROMPTED, ...ALLOWED_BY_DEFAULT]) {
    if (key === 'media') continue
    const value = decision(wc.session, wc, origin, key)
    states[key] = value === 'allow' ? 'granted' : value === 'block' ? 'denied' : 'prompt'
    if (siteOnly || value !== 'allow' || process.platform !== 'darwin') continue
    const target = systemTarget(key)
    if (target) states[key] = systemPermissionState(target)
  }
  const privateDecision = !siteOnly && scopedPermissions.get(wc.session)?.group?.notifications
  if (privateDecision) states.notifications = privateDecision.state(origin)
  return states
}

// The page's permission snapshot is private to its origin. Send media revocations only
// to the exact embedded documents that have received camera or microphone access.
const embeddedMedia = new WeakMap<Electron.WebFrameMain, WeakMap<Electron.WebFrameMain, string>>()

function refreshEmbeddedMedia(wc: WebContents, matches?: (origin: string) => boolean): void {
  const granted = embeddedMedia.get(wc.mainFrame)
  if (!granted) return
  const byOrigin = new Map<string, ReturnType<typeof permissionStates>>()
  for (const frame of wc.mainFrame.framesInSubtree) {
    const origin = granted.get(frame)
    if (!origin || (matches && !matches(origin)) || !livePermissionFrame(wc, frame) || frame.origin !== origin) continue
    const states = byOrigin.get(origin) ?? permissionStates(origin, wc)
    byOrigin.set(origin, states)
    frame.send('openarc-frame-media', origin, { camera: states.camera, microphone: states.microphone })
  }
}

function sendPermissionStates(wc: WebContents, origin: string): void {
  const states = permissionStates(origin, wc)
  wc.send('permission-states', origin, states)
  // Mirror just these keys through an uninterrupted same-origin frame tree.
  const main = wc.mainFrame
  if (!main || main.detached || main.origin !== origin || !/^https?:\/\//.test(origin)) return
  const { notifications, camera, microphone, geolocation } = states
  const frames = [...main.frames]
  for (const frame of frames) {
    if (frame.isDestroyed() || frame.detached || frame.origin !== origin) continue
    frame.send('permission-states', origin, { notifications, camera, microphone, geolocation })
    frames.push(...frame.frames)
  }
}

const ruleWatchers = new WeakMap<Session, Set<() => void>>()

export function watchRules(ses: Session, check: () => void): () => void {
  const watchers = ruleWatchers.get(ses) ?? new Set<() => void>()
  ruleWatchers.set(ses, watchers)
  watchers.add(check)
  return () => { watchers.delete(check) }
}

export function checkRuleWatchers(session?: Session): void {
  const watchers = session && ruleWatchers.get(session)
  if (watchers) for (const check of [...watchers]) if (watchers.has(check)) check()
}

// Only a displayed card needs a refresh. A private shell and its tabs share a permission map.
export function refreshSiteControls(session?: Session, matches?: (origin: string) => boolean): void {
  for (const win of windows.all()) {
    if (win.overlayKind() !== 'siteControls') continue
    const id = win.focusedTabId()
    const wc = id && tabs.view(id)?.webContents
    if (!wc || wc.isDestroyed()) continue
    if ((session || matches) && allSitePermissions(wc.session) !== allSitePermissions(session)) continue
    if (matches && !matches(URL.parse(wc.getURL())?.origin ?? '')) continue
    win.send('systemAccessChanged')
  }
}

// Re-evaluate defaults and extension rules without invalidating unrelated one-time grants.
export function broadcastPermissionStates(session?: Session): void {
  checkRuleWatchers(session)
  refreshNotificationProfiles(session, !!session)
  for (const wc of tabs.allWebContents()) {
    if (session && session !== wc.session) continue
    const files = droppedFiles.get(wc)
    if (files && decision(wc.session, wc, files.origin, 'fileSystem') === 'block') files.dispose()
    refreshEmbeddedMedia(wc)
    const url = URL.parse(wc.getURL())
    if (url && /^https?:$/.test(url.protocol)) sendPermissionStates(wc, url.origin)
  }
  refreshSiteControls(session)
}

// Site decisions are scoped to a session. Changes in macOS apply to every open profile.
let notificationAccessKnown = process.platform !== 'darwin'
let lastSystemState: string | undefined

// The initial macOS check can outlive profile setup. Don't discard saved alerts
// when the system decision is still pending or temporarily unavailable.
function refreshNotificationProfiles(session?: Session, siteChange = false, change?: NotificationChange): void {
  const status = notificationAccessKnown ? systemAccessStatus('notifications') : 'unavailable'
  const mode = status === 'granted' ? 'ready' : status !== 'unavailable' ? 'system-off' : siteChange ? 'site-change' : 'pending'
  void refreshWebNotifications(session, mode, change)
}

function refreshSystemStates(): boolean {
  const status = (['camera', 'microphone', 'location', 'notifications'] as const).map(systemAccessStatus).join()
  if (lastSystemState === status) return false
  lastSystemState = status
  // Notification access is read asynchronously, often after the window regains focus.
  broadcastPermissionStates()
  return true
}

function refreshPermissions(ses: Session | undefined, matches: (origin: string) => boolean, key?: string, change?: NotificationChange): void {
  refreshSiteControls(ses, matches)
  if (!key || key === 'notifications') {
    refreshNotificationProfiles(contentSessions.get(allSitePermissions(ses)) ?? ses, true, change)
  }
  if (!key || key === 'javascript' || key === 'images') refreshSiteContent(ses)
  if (key === 'javascript' || key === 'images') return
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed() || allSitePermissions(wc.session) !== allSitePermissions(ses)) continue
    const files = droppedFiles.get(wc)
    if (files && (!key || key === 'fileSystem') && matches(files.origin)) files.dispose()
    const grant = oneTimeGrants.get(wc)
    if (grant) {
      for (const [site, keys] of grant.origins) {
        if (!matches(site)) continue
        if (key) keys.delete(key)
        if (!key || !keys.size) grant.origins.delete(site)
      }
      if (!grant.origins.size) grant.dispose()
    }
    const url = wc.getURL()
    if ((!key || key === 'sound') && soundPages.has(wc) && matches(soundOrigin(wc, url) ?? '')) applySiteSound(wc, url)
    if (!key || key === 'camera' || key === 'microphone' || key === 'camera+microphone') refreshEmbeddedMedia(wc, matches)
    if ((!key || key === 'storage-access' || key.startsWith('storage-access:')) && !wc.isCrashed()) {
      revokeDocumentStorage(wc, (origin, parent) => {
        const pair = storageAccessKey(parent)
        return !!pair && getSitePermissions(origin, wc.session)[pair] === 'allow'
      })
      refreshPrivateCookies(wc)
      const top = wc.mainFrame
      const parent = key && storageAccessParent(key)
      if (!parent || parent === top.origin) {
        for (const frame of top.framesInSubtree) {
          if (frame === top || frame.detached || frame.isDestroyed() || !/^https?:\/\//.test(frame.origin)) continue
          if (!matches(frame.origin) && !matches(top.origin)) continue
          frame.send('embedded-storage-refresh', frame.origin)
        }
      }
    }
    const site = URL.parse(url)?.origin
    if (!site || !matches(site)) continue
    if (key !== 'sound' && tabs.tabForWebContents(wc)) sendPermissionStates(wc, site)
  }
  // Clear matching temporary grants and send the new state before settling a revoked request.
  checkRuleWatchers(contentSessions.get(allSitePermissions(ses)) ?? ses)
}

const pendingPermissions = new Map<string, (allow: boolean, remember: boolean) => void>()

/**
 * "Allow this time" and replies to extension-controlled Ask stay in the requesting tab.
 * Embedded origins share the page's lifetime, not its decisions.
 */
type TabDecision = { setting: PermissionSetting; rule?: ContentRule }
const oneTimeGrants = new WeakMap<WebContents, { topOrigin: string; origins: Map<string, Map<string, TabDecision>>; dispose(): void }>()

// Electron 44 replaces Chromium's drop grant with the session check. That check
// names an origin and an exact path, but supplies no WebContents for the handle.
const droppedFiles = new WeakMap<WebContents, { origin: string; paths: Set<string>; dispose(): void }>()

export function recordDroppedFiles(wc: WebContents, paths: unknown): void {
  if (!Array.isArray(paths) || !paths.length || paths.length > 128 || wc.isDestroyed() || wc.isCrashed()) return
  const origin = wc.mainFrame.origin
  if (!/^https?:\/\//.test(origin) || !ownsGrant(wc, origin) || decision(wc.session, wc, origin, 'fileSystem') === 'block') return
  if (!paths.every(path => typeof path === 'string' && path.startsWith('/') && path.length < 4096 && !path.includes('\0') && path === resolve(path))) return
  const previous = droppedFiles.get(wc)
  if (previous && previous.origin !== origin) previous.dispose()
  let files = droppedFiles.get(wc)
  if (!files) {
    const dispose = (): void => {
      droppedFiles.delete(wc)
      wc.off('did-navigate', dispose)
      wc.off('render-process-gone', dispose)
      wc.off('destroyed', dispose)
    }
    wc.once('did-navigate', dispose)
    wc.once('render-process-gone', dispose)
    wc.once('destroyed', dispose)
    files = { origin, paths: new Set(), dispose }
    droppedFiles.set(wc, files)
  }
  for (const path of paths) {
    files.paths.add(path)
    if (files.paths.size > 128) files.paths.delete(files.paths.values().next().value!)
  }
}

// A download or 204 can leave the current document in place. Check the live owner even
// when a permission query reaches us before the new document's did-navigate listener.
function ownsGrant(wc: WebContents, topOrigin: string): boolean {
  if (wc.isDestroyed() || wc.isCrashed() || topOrigin === 'null') return false
  const top = wc.mainFrame
  return !top.isDestroyed() && !top.detached && top.origin === topOrigin
}

function tabGrant(wc: WebContents) {
  const grant = oneTimeGrants.get(wc)
  if (!grant || ownsGrant(wc, grant.topOrigin)) return grant
  grant.dispose()
}

function decideForTab(wc: WebContents, origin: string, keys: string[], setting: PermissionSetting): void {
  let grant = tabGrant(wc)
  if (!grant) {
    const topOrigin = wc.mainFrame.origin
    const origins = new Map<string, Map<string, TabDecision>>()
    const stop = watchRules(wc.session, () => {
      for (const [site, decisions] of origins) {
        for (const [key, choice] of decisions) {
          if (choice.rule ? choice.rule !== activeRule(wc.session, site, key) : permissionBlockedByDefault(key, wc.session)) decisions.delete(key)
        }
        if (!decisions.size) origins.delete(site)
      }
      if (!origins.size) dispose()
    })
    const dispose = (): void => {
      if (oneTimeGrants.get(wc)?.origins !== origins) return
      stop()
      oneTimeGrants.delete(wc)
      wc.off('destroyed', dispose)
      wc.off('render-process-gone', dispose)
      wc.off('did-navigate', commit)
    }
    const commit = (_event: Electron.Event, url: string): void => {
      if (URL.parse(url)?.origin !== topOrigin || !ownsGrant(wc, topOrigin)) dispose()
    }
    wc.once('destroyed', dispose)
    wc.once('render-process-gone', dispose)
    wc.on('did-navigate', commit)
    grant = { topOrigin, origins, dispose }
    oneTimeGrants.set(wc, grant)
  }
  const decisions = grant.origins.get(origin) ?? new Map<string, TabDecision>()
  for (const key of keys) decisions.set(key, { setting, rule: activeRule(wc.session, origin, key) })
  grant.origins.set(origin, decisions)
  sendPermissionStates(wc, origin)
}

/** Where the permission bubble sits: the page's top-left, like Chrome's under the address bar. */
function promptAnchor(win: BrowserWindowController, tabId?: string): Rect {
  const pane = win.focusedPaneRect(tabId)
  return { x: pane.x + 12, y: pane.y + 10, width: 1, height: 1 }
}

function watchRequest(wc: WebContents, frame: Electron.WebFrameMain, rulesCurrent: (() => boolean) | undefined, cancel: () => void): () => void {
  if (!rulesCurrent) return watchPermissionSource(wc, frame, cancel)
  const invalidate = (): void => {
    stop()
    cancel()
  }
  const stopFrame = watchPermissionSource(wc, frame, invalidate)
  const stopRules = watchRules(wc.session, () => {
    if (!rulesCurrent()) invalidate()
  })
  const stop = (): void => {
    stopFrame()
    stopRules()
  }
  return stop
}

function dismissPermission(win: BrowserWindowController, requestId: string): void {
  try {
    win.dismissRequest(requestId)
  } catch {
    // The native window may already be gone.
  }
}

function cancelPermission(win: BrowserWindowController, requestId: string): void {
  try {
    respondToPermission(requestId, false, false)
  } finally {
    dismissPermission(win, requestId)
  }
}

function presentPermission(win: BrowserWindowController, tabId: string | undefined, permission: NonNullable<OverlayState['permission']>): void {
  try {
    win.openOverlay({ kind: 'permission', tabId, anchor: promptAnchor(win, tabId), permission })
  } catch {
    cancelPermission(win, permission.requestId)
  }
}

function queuePermission(wc: WebContents, win: BrowserWindowController, requestId: string, answer: (allow: boolean, remember: boolean) => void, frame: Electron.WebFrameMain, rulesCurrent?: () => boolean): void {
  const stop = watchRequest(wc, frame, rulesCurrent, () => cancelPermission(win, requestId))
  pendingPermissions.set(requestId, (allow, remember) => {
    stop()
    answer(allow, remember)
  })
}

export function respondToPermission(requestId: string, allow: boolean, remember: boolean): void {
  const cb = pendingPermissions.get(requestId)
  pendingPermissions.delete(requestId)
  cb?.(allow, remember)
}

/** Electron's verifier reports a hostname, without the port or frame. Omit ambiguous matches. */
const certificates = new WeakMap<Session, Map<string, Certificate | null>>()

export function certificateFor(ses: Session, host: string): Certificate | undefined {
  return certificates.get(ses)?.get(host) ?? undefined
}

// ---------------------------------------------------------------------------
// What extensions decide (chrome.contentSettings, chrome.tabCapture, chrome.desktopCapture)
// ---------------------------------------------------------------------------

export type ContentSetting = 'allow' | 'block' | 'ask' | 'session_only'
// Identity distinguishes a new controlling rule from one with the same setting.
type ContentRule = ContentSetting | { setting: ContentSetting }
const ruleSetting = (rule?: ContentRule): ContentSetting | undefined => typeof rule === 'object' ? rule.setting : rule
/** Each answers with what an extension has set for a kind of content on a site, or undefined. Asked before the user's own choice, as in Chrome. */
export const contentSettingResolvers = new Set<(ses: Session, type: string, url: string) => ContentRule | undefined>()

export function extensionContentSetting(ses: Session | null | undefined, type: string, url: string): ContentSetting | undefined {
  return ruleSetting(extensionContentRule(ses, type, url))
}

function extensionContentRule(ses: Session | null | undefined, type: string, url: string): ContentRule | undefined {
  if (!ses || !contentSettingResolvers.size) return undefined
  for (const resolve of contentSettingResolvers) {
    const setting = resolve(ses, type, url)
    if (setting) return setting
  }
  return undefined
}

/** chrome.contentSettings' name for a permission OpenArc asks about. */
const CONTENT_TYPE: Record<string, string> = { camera: 'camera', microphone: 'microphone', geolocation: 'location', 'geolocation-approximate': 'location', notifications: 'notifications', 'clipboard-read': 'clipboard' }

// Electron 44 can report a permission state yet use an Allow network policy.
// Gate recognized destinations before a request leaves the browser. Top-level navigation stays independent.
function setupLocalConnections(ses: Session): void {
  const pending = new WeakMap<WebContents, Map<string, Promise<{ cancel: boolean }>>>()
  requestHub(ses).set('beforeRequest', 'local-network', (details) => {
    if (details.resourceType === 'mainFrame' || !details.initiatorOrigin) return
    const origin = details.initiatorOrigin
    if (origin === 'null' && details.resourceType === 'other') {
      const page = details.webContents ?? (details.webContentsId ? webContents.fromId(details.webContentsId) : null)
      if (page && extensionDownloadAllowed(ses, page, details)) return
    }
    const permission = networkPermission(details.url, origin)
    if (!permission) return
    if (!origin.startsWith('https://')) return { cancel: true }
    const wc = details.webContents ?? (details.webContentsId ? webContents.fromId(details.webContentsId) : null)
    const site = decision(ses, wc ?? null, origin, permission)
    if (site !== 'ask') return { cancel: site === 'block' }
    if (!wc || wc.isDestroyed()) return { cancel: true }
    const tab = tabs.tabForWebContents(wc)
    const win = tab && windows.forTab(tab.id)
    if (!tab || !win || (!win.isShowing(tab.id) && win.state.peekTabId !== tab.id)) return { cancel: true }
    const frame = details.frame
    if (!frame || frame.isDestroyed() || frame.detached || frame.origin !== origin) return { cancel: true }
    const key = [frame.processId, frame.routingId, origin, permission].join('|')
    const waiting = pending.get(wc) ?? new Map<string, Promise<{ cancel: boolean }>>()
    const previous = waiting.get(key)
    if (previous) return previous
    const requestId = uid()
    const response = new Promise<{ cancel: boolean }>(resolve => {
      queuePermission(wc, win, requestId, (allow, remember) => {
        waiting.delete(key)
        try {
          if (wc.isDestroyed() || frame.isDestroyed() || frame.detached || frame.origin !== origin) return resolve({ cancel: true })
          if (remember && decision(ses, wc, origin, permission) === 'ask') setSitePermission(origin, permission, allow ? 'allow' : 'block', ses)
          resolve({ cancel: !allow || decision(ses, wc, origin, permission) !== 'allow' })
        } catch {
          resolve({ cancel: true })
        }
      }, frame, () => decision(ses, wc, origin, permission) !== 'block')
    })
    pending.set(wc, waiting)
    waiting.set(key, response)
    presentPermission(win, tab.id, { requestId, origin, permission })
    return response
  }, ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'])
}

function setupRestrictedFiles(ses: Session): void {
  ses.on('file-system-access-restricted', (_event, details, callback) => {
    const { webContents: wc, frame, isDirectory } = details
    const origin = URL.parse(details.origin)?.origin
    if (!wc || wc.isDestroyed() || wc.session !== ses || !frame || !origin || !/^https?:\/\//.test(origin)) return callback('deny')
    const tab = tabs.tabForWebContents(wc)
    const win = tab && windows.forTab(tab.id)
    if (!tab || !win) return callback('deny')
    const current = (): boolean => !wc.isDestroyed() && !frame.isDestroyed() && !frame.detached && wc.mainFrame === frame && frame.origin === origin &&
      !win.win.isDestroyed() && win.win.isVisible() && !win.win.isMinimized() && tabs.tabForWebContents(wc)?.id === tab.id &&
      ((win.isShowing(tab.id) && win.focusedTabId() === tab.id) || win.state.peekTabId === tab.id) && decision(ses, wc, origin, 'fileSystem') !== 'block'
    if (!current()) return callback('deny')
    const requestId = uid()
    // Chromium keeps this request pending until answered. A retry reopens the picker, never the protected path.
    queuePermission(wc, win, requestId, retry => callback(retry && current() ? 'tryAgain' : 'deny'), frame, current)
    presentPermission(win, tab.id, { requestId, origin, permission: 'fileSystem', file: { directory: isDirectory, restricted: true } })
  })
}

function setupPermissions(ses: Session): void {
  // -3 keeps Chromium's own verification; this only records what was presented.
  const seen = new Map<string, Certificate | null>()
  certificates.set(ses, seen)
  ses.setCertificateVerifyProc((request, callback) => {
    if (request.errorCode === 0) {
      noteValidCertificate(ses, request.hostname)
      if (seen.size > 500) seen.clear()
      const previous = seen.get(request.hostname)
      if (previous === undefined) seen.set(request.hostname, request.certificate)
      else if (previous && previous.fingerprint !== request.certificate.fingerprint) seen.set(request.hostname, null)
    }
    callback(-3)
  })
  setupDeviceChoosers(ses)
  setupLocalConnections(ses)
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => {
    if (AUTO_ALLOW.has(permission)) return true
    // Device access is granted per device through the chooser (and setDevicePermissionHandler), as in Chrome.
    if (permission === 'hid' || permission === 'serial' || permission === 'usb') return !permissionBlockedByDefault(permission, ses)
    let site = 'about:blank'
    try {
      site = new URL(origin || 'about:blank').origin
    } catch {
      /* keep default */
    }
    if (requiresStorageContext(permission)) return decision(ses, _wc, site, permission, details.embeddingOrigin) === 'allow'
    const allowed = (key: string): boolean => {
      if (decision(ses, _wc, site, key) !== 'allow') return false
      const target = systemTarget(key)
      return !target || systemPermissionState(target) === 'granted'
    }
    if (permission === 'media') {
      const type = (details as { mediaType?: string }).mediaType
      if (type === 'video') return allowed('camera')
      if (type === 'audio') return allowed('microphone')
      return allowed('camera') || allowed('microphone')
    }
    if (permission === 'fileSystem') {
      const path = details.filePath
      if (!path || details.isDirectory !== false || details.fileAccessType !== 'readable') return false
      return tabs.allWebContents().some(page => {
        const files = droppedFiles.get(page)
        return !!files && page.session === ses && (!_wc || page === _wc) && files.origin === site && files.paths.has(path) &&
          ownsGrant(page, site) && decision(ses, page, site, permission) !== 'block'
      })
    }
    return allowed(permission)
  })

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (AUTO_ALLOW.has(permission)) return callback(true)
    if (permission === 'openExternal') return handleExternalApp(wc, details, callback)
    if (!PROMPTED.has(permission) && !ALLOWED_BY_DEFAULT.has(permission)) return callback(false)
    if (!wc || wc.isDestroyed() || wc.isCrashed()) return callback(false)
    let origin = 'about:blank'
    try {
      origin = new URL(details.requestingUrl || wc.getURL()).origin
    } catch {
      /* keep default */
    }
    // Non-interactive defaults (e.g. wake locks and DRM) need no owning prompt in duplicate iframes.
    if (ALLOWED_BY_DEFAULT.has(permission)) return callback(decision(ses, wc, origin, permission) === 'allow')
    const kinds = permission === 'media' ? mediaKinds(details) : null
    if (kinds && !kinds.length) return callback(false)
    const openerId = kinds && details.isMainFrame ? pip.documentOpenerId(wc) : undefined
    if (openerId) {
      const frameOrigin = wc.mainFrame.origin
      if (origin !== frameOrigin && details.requestingUrl !== 'about:blank') return callback(false)
      origin = frameOrigin
    }
    // Full access changes no permissions. Identical same-origin frames need no disambiguation in this case.
    if (permission === 'storage-access' && embeddedCookieMode(ses, origin, wc.mainFrame.origin) === 'allow') {
      return callback(decision(ses, wc, origin, permission) !== 'block')
    }
    const frame = permissionFrame(wc, details, origin)
    if (!frame) return callback(false)
    if (permission === 'notifications' && !ses.isPersistent()) {
      const decisions = scopedPermissions.get(ses)?.group?.notifications
      const tab = tabs.tabForWebContents(wc)
      if (!decisions || !tab) return callback(false)
      return decisions.request(wc, frame, origin, () => {
        const win = windows.forTab(tab.id)
        return !!win && win.canPromptFor(tab.id) && win.win.isVisible() && !win.win.isMinimized()
      }, callback)
    }
    const storageParent = permission === 'storage-access' && frame !== wc.mainFrame ? wc.mainFrame.origin : undefined
    const storageKey = storageParent && storageAccessKey(storageParent)
    if (storageParent !== undefined && !storageKey) return callback(false)
    const frameOrigin = frame.origin
    const currentFrame = (): boolean => livePermissionFrame(wc, frame) && frame.origin === frameOrigin
    const tab = openerId ? tabs.get(openerId) : tabs.tabForWebContents(wc)
    const win = tab ? windows.pageOwner(tab.id) ?? windows.forTab(tab.id) : null
    const canPrompt = (): boolean => !!tab && !!win && !win.win.isDestroyed() && currentFrame() && (openerId
      ? pip.documentOpenerId(wc) === openerId
      : tabs.tabForWebContents(wc)?.id === tab.id && win.canPromptFor(tab.id))
    const requested = kinds ?? [permission]
    const rules = requested.map(k => activeRule(ses, origin, k))
    const rulesCurrent = (): boolean => requested.every((k, i) => rules[i] === activeRule(ses, origin, k))
    const missing: string[] = []
    for (const key of requested) {
      const result = decision(ses, wc, origin, key)
      if (result === 'block') return callback(false)
      if (result === 'ask') missing.push(key)
    }
    if (permission === 'storage-access' && missing.length) {
      if (!storageParent || !canPrompt() || !win?.win.isVisible() || win.win.isMinimized() || !canAskForStorage(wc, frame)) return callback(false)
    }
    const key = missing.join('+')
    const targets = requested.map(systemTarget).filter((target): target is SystemAccessTarget => !!target)
    // All recovery attempts share one native callback, including when the document disappears.
    let answered = false
    const finish = (allowed: boolean): void => {
      if (answered) return
      answered = true
      try {
        callback(allowed)
      } catch {
        // Electron's reply is single-use even when the receiver is gone.
      }
    }
    const prompt = (valid: () => boolean, answer: (allow: boolean, remember: boolean) => void, system?: SystemAccessIssue): void => {
      if (!win || !tab) return finish(false)
      const requestId = uid()
      const fail = (): void => {
        pendingPermissions.delete(requestId)
        finish(false)
        dismissPermission(win, requestId)
      }
      try {
        if (!canPrompt()) return finish(false)
        const file = permission === 'fileSystem' && 'filePath' in details && details.filePath
          ? { name: basename(details.filePath), directory: !!details.isDirectory, readOnly: details.fileAccessType === 'readable' }
          : undefined
        queuePermission(wc, win, requestId, (allow, remember) => {
          try {
            answer(allow, remember)
          } catch {
            fail()
          }
        }, frame, valid)
        presentPermission(win, tab.id, { requestId, origin, permission: system ? permission : key, file, storageParent, system, fromDocumentPip: !!openerId })
      } catch {
        fail()
      }
    }
    const grant = async (allow: boolean, retry = false): Promise<void> => {
      if (answered) return
      let stop: (() => void) | undefined
      try {
        if (!allow || !currentFrame() || !rulesCurrent() || (retry && !canPrompt())) return finish(false)
        if (!targets.length) {
          const allowed = requested.every(k => decision(ses, wc, origin, k) !== 'block')
          if (allowed && storageParent && wc.mainFrame.origin === storageParent) {
            const enable = grantPrivateCookies(wc, frame)
            if (enable && (!await enable || !currentFrame() || wc.mainFrame.origin !== storageParent || decision(ses, wc, origin, permission) !== 'allow')) {
              refreshPrivateCookies(wc)
              return finish(false)
            }
            allowDocumentStorage(frame, origin, storageParent)
          }
          return finish(allowed)
        }
        // A saved grant can be used in the background. Its macOS consent flow still belongs to the visible requester.
        const requiresPrompt = targets.some(target => systemPermissionState(target) !== 'granted')
        const stillAllowed = (): boolean => rulesCurrent() && requested.every(k => decision(ses, wc, origin, k) === 'allow')
        const current = (): boolean => !answered && currentFrame() && stillAllowed() && (!requiresPrompt || canPrompt())
        if (!current()) return finish(false)
        stop = watchRequest(wc, frame, stillAllowed, () => finish(false))
        const system = await checkSystemAccess(targets, current)
        if (answered) return
        if (targets.includes('notifications')) notificationAccessKnown = true
        refreshSystemStates()
        if (!current()) return finish(false)
        if (!system && kinds && frame !== wc.mainFrame) {
          const main = wc.mainFrame
          if (!embeddedMedia.has(main)) embeddedMedia.set(main, new WeakMap())
          embeddedMedia.get(main)!.set(frame, origin)
          refreshEmbeddedMedia(wc, site => site === origin)
        }
        sendPermissionStates(wc, origin)
        if (!system) return finish(true)
        prompt(stillAllowed, approved => void grant(approved, true), system)
      } catch {
        finish(false)
      } finally {
        stop?.()
      }
    }
    if (!missing.length) return void grant(true)

    // A sibling tab may block the request or revoke the previously granted half of a media pair.
    const unresolvedPermissions = (): string[] | undefined => {
      if (!rulesCurrent()) return
      if (storageParent && (wc.mainFrame.origin !== storageParent || embeddedCookieMode(ses, origin, storageParent) !== 'filter')) return
      const unresolved: string[] = []
      for (const k of requested) {
        const result = decision(ses, wc, origin, k)
        if (result === 'block' || (result === 'ask' && !missing.includes(k))) return
        if (result === 'ask') unresolved.push(k)
      }
      return unresolved
    }
    prompt(() => unresolvedPermissions() !== undefined, (allow, remember) => {
      if (!canPrompt()) return finish(false)
      const unresolved = unresolvedPermissions()
      if (!unresolved) return finish(false)
      if (requiresStorageContext(permission)) {
        if (remember && unresolved.length && (storageKey || !allow)) {
          setSitePermission(origin, storageKey || permission, allow ? 'allow' : 'block', ses)
        }
      } else if (unresolved.length && permission !== 'fileSystem' && origin !== 'null') {
        const setting = allow ? 'allow' : 'block'
        const temporary: string[] = []
        const persistent: string[] = []
        for (const k of unresolved) {
          if (remember && permissionRule(ses, origin, k) !== 'ask') persistent.push(k)
          else if (remember || allow) temporary.push(k)
        }
        setSitePermissions(origin, persistent, setting, ses)
        if (temporary.length) decideForTab(wc, origin, temporary, setting)
      }
      void grant(allow)
    })
  })

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    const streams = await chooseDisplay(request).catch(() => null)
    // The native callback is single-use, even if Chromium rejects a stale device.
    callback(streams)
  })
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

const downloadItems = new Map<string, Electron.DownloadItem>()
const downloadsByPage = new WeakMap<WebContents, Set<Electron.DownloadItem>>()

export function hasActiveDownload(page: WebContents): boolean {
  const items = downloadsByPage.get(page)
  if (items) for (const item of items) if (item.getState() === 'progressing' && !item.isPaused()) return true
  return false
}

// macOS shares one Dock tile across all windows. A burst of tiny downloads
// should not enter AppKit for every window from inside will-download.
let dockTimer: NodeJS.Timeout | undefined
let dockCount = 0
let dockProgress = -1

function updateDockDownloads(): void {
  if (process.platform !== 'darwin' || dockTimer) return
  dockTimer = setTimeout(() => {
    dockTimer = undefined
    const active = [...downloadItems.values()].filter(item => item.getState() === 'progressing' && item.getSavePath())
    if (!active.length && !dockCount && dockProgress === -1) return
    if (!prepareDockProgress()) return
    if (active.length !== dockCount) {
      app.dock?.setBadge(active.length ? String(active.length) : '')
      dockCount = active.length
    }
    const total = active.reduce((n, item) => n + item.getTotalBytes(), 0)
    const progress = !active.length ? -1 : active.some(item => item.getTotalBytes() <= 0) ? 2 : Math.min(1, active.reduce((n, item) => n + item.getReceivedBytes(), 0) / total)
    if (progress === dockProgress) return
    const target = windows.all().find(w => !w.win.isDestroyed())
    if (!target) return
    target.win.setProgressBar(progress)
    dockProgress = progress
  }, 100)
  dockTimer.unref()
}

export function downloadItem(id: string): Electron.DownloadItem | undefined {
  return downloadItems.get(id)
}

export interface DownloadHandle {
  id: string
  item: Electron.DownloadItem
  finalizing?: Promise<void>
  /** Where the file is to end up. Given while it still downloads, it is moved there once it is whole. */
  moveTo(path: string): void
  path(): string
}
export interface DownloadClaim {
  path?: string
  ask?: boolean
  cancel?: boolean
  onSaveFailed?(): void
}
/** Asked about each new download: an answer places the file (or has the user asked) instead of the settings. */
export const downloadClaims = new Set<(ses: Session, item: Electron.DownloadItem, source: WebContents | null) => DownloadClaim | undefined>()
export const downloadWatchers = new Set<(ses: Session, download: DownloadHandle) => void>()
/** Extensions that turned the download notices off (chrome.downloads.setUiOptions). */
export const downloadUiHidden = new Set<string>()

export function automaticDownloadPermission(ses: Session, origin: string) {
  const rule = extensionContentSetting(ses, 'automaticDownloads', origin + '/')
  const saved = getSitePermissions(origin, ses).automaticDownloads
  const controlled = rule === 'allow' || rule === 'block' || rule === 'ask'
  const inherited = !controlled && !saved && permissionBlockedByDefault('automaticDownloads', ses)
  const setting = controlled ? rule : saved ?? (inherited ? 'block' : 'ask')
  return { permission: 'automaticDownloads', setting, inherited, controlled } as const
}

/** Sites whose later file was dropped with no prompt. Site Controls offers to allow them, as it does for blocked pop-ups. */
const missedDownloads = new WeakMap<Tab, string>()
const missedNotices = new Map<Tab, () => void>()

export function downloadMissed(tab: Tab, origin: string): boolean {
  return missedDownloads.get(tab) === origin
}

// A dropped file leaves no Library row. Say so once the user is back on its page.
function reportMissedDownload(tab: Tab, ses: Session, origin: string): void {
  missedDownloads.set(tab, origin)
  missedNotices.get(tab)?.()
  const window = windows.forTab(tab.id)?.win
  const stop = (): void => {
    missedNotices.delete(tab)
    unsubscribe()
    window?.off('focus', show)
  }
  const show = (): void => {
    if (store.state.tabs[tab.id] !== tab) return stop()
    const win = windows.forTab(tab.id)
    if (!win || win.win.isDestroyed() || !win.win.isFocused() || !win.win.isVisible() || win.win.isMinimized() || (win.state.peekTabId ?? win.focusedTabId()) !== tab.id) return
    stop()
    const { setting, controlled } = automaticDownloadPermission(ses, origin)
    if (setting === 'block') return
    const help = setting === 'allow' || controlled ? 'Try the download again.'
      : `Allow them in Site ${URL.parse(tab.url)?.origin === origin ? 'Controls' : 'settings'}.`
    win.toast(`Blocked downloads from ${new URL(origin).host}. ${help}`)
  }
  const unsubscribe = store.onChange(show)
  window?.on('focus', show)
  missedNotices.set(tab, stop)
  show()
}

function permitDownload(ses: Session, item: Electron.DownloadItem, source?: WebContents): boolean {
  try {
    // Typed navigations and browser retries have no web initiator. Redirects retain the requester's origin.
    const origin = item.getInitiatorOrigin()
    if (!origin) return true
    if (!source || source.isDestroyed() || source.session !== ses) return false
    const opener = tabs.downloadOpener(source)
    const wc = opener?.mainFrame.origin === origin ? opener : source
    const entries = allSitePermissions(ses)
    return allowPageDownload(wc, origin, () => automaticDownloadPermission(ses, origin), () => {
      if (source.isDestroyed() || allSitePermissions(ses) !== entries) return
      const tab = tabs.tabForWebContents(wc)
      if (!tab) return externalPopupOwner(wc)
      const win = windows.forTab(tab.id)
      if (win && (win.state.peekTabId === tab.id || (!win.state.peekTabId && win.focusedTabId() === tab.id && win.isShowing(tab.id)))) return win.win
    }, setting => setSitePermission(origin, 'automaticDownloads', setting, ses), () => {
      const tab = tabs.tabForWebContents(wc)
      if (tab) reportMissedDownload(tab, ses, origin)
    })
  } catch {
    return false
  }
}

const reserved = new Map<string, string>()
const pathKey = (path: string): string => path.normalize('NFC').toLowerCase()

// Keep the page out of the closure shared by a paused transfer's listeners.
function claimDownload(ses: Session, item: Electron.DownloadItem, source: WebContents | null): DownloadClaim | undefined {
  return [...downloadClaims].map(ask => ask(ses, item, source)).find(Boolean)
}

// Private windows share the page session, but each owns its own download list.
function privateDownloadOwner(ses: Session, source?: WebContents): number | undefined {
  if (!source || source.isDestroyed() || source.session !== ses) return
  let id = windows.forContents(source)?.id ?? tabs.privatePopupOwner(source)
  if (id === undefined) {
    const opener = tabs.downloadOpener(source)
    if (opener && !opener.isDestroyed() && opener.session === ses) id = windows.forContents(opener)?.id
  }
  const win = id === undefined ? undefined : windows.byId(id)
  if (win?.kind === 'incognito' && win.state && !win.win.isDestroyed() && tabs.privateSession(win.id) === ses) return win.id
}

function downloadDialogOwner(source?: WebContents): number | undefined {
  if (!source || source.isDestroyed()) return
  const tab = tabs.tabForWebContents(source)
  const owner = tab && windows.pageOwner(tab.id)
  if (owner) return owner.id
  // An attachment opened in a new tab may have no attached view of its own.
  const opener = tabs.downloadOpener(source)
  const parent = opener && tabs.tabForWebContents(opener)
  return (parent && windows.pageOwner(parent.id)?.id) ?? windows.forContents(opener ?? source)?.id
}

function setupDownloads(ses: Session, profileId?: string, privateSession = false): () => void {
  const privateItems = privateSession ? new Set<Electron.DownloadItem>() : undefined
  const group = privateSession && scopedPermissions.get(ses)?.group
  if (group) group.downloads = privateItems
  let lastSaveDir: string | undefined
  ses.on('will-download', (event, item, source) => {
    const owner = privateSession ? privateDownloadOwner(ses, source) : undefined
    // An undefined owner writes to regular download history.
    if (privateSession && owner === undefined) return event.preventDefault()
    const id = uid()
    const settings = store.state.settings
    const dir = settings.downloadPath ?? app.getPath('downloads')
    const claim = claimDownload(ses, item, source)
    if (claim?.cancel) {
      event.preventDefault()
      return
    }
    const saveWindowId = claim ? undefined : takeSaveRequest(source, item)
    const ask = claim ? !!claim.ask : saveWindowId !== undefined || settings.askWhereToSave
    const dialogId = saveWindowId ?? (ask && !claim ? owner ?? downloadDialogOwner(source) : undefined)
    const originId = dialogId ?? owner ?? (source && windows.forContents(source)?.id)
    if (!claim && saveWindowId === undefined) {
      const allowed = permitDownload(ses, item, source)
      if (!allowed) event.preventDefault()
      if (source) tabs.finishDownloadTab(source, item, !allowed)
      if (!allowed) return
    }
    const reserve = (path: string): string => {
      const other = reserved.get(pathKey(path))
      if (other && other !== id) path = uniquePath(dirname(path), basename(path))
      reserved.set(pathKey(path), id)
      return path
    }
    const release = (): void => {
      for (const [key, holder] of reserved) if (holder === id) reserved.delete(key)
    }
    let detachDialog: (() => void) | undefined
    if (dialogId !== undefined) {
      const parent = windows.byId(dialogId)?.win
      if (!parent || parent.isDestroyed() || (privateSession && dialogId !== owner)) return event.preventDefault()
      // Electron 45's download relay can still point to a shared tab's first window.
      // Its dialog converter accepts a window but holds a non-owning native pointer.
      const defaultPath = join(lastSaveDir ?? dir, item.getFilename())
      const options = { defaultPath, window: parent }
      item.setSaveDialogOptions(options)
      const closed = (): void => {
        detachDialog?.()
        if (!item.getSavePath()) item.cancel()
      }
      parent.once('closed', closed)
      detachDialog = () => {
        detachDialog = undefined
        parent.off('closed', closed)
        item.setSaveDialogOptions({ defaultPath })
      }
    } else if (ask) {
      item.setSaveDialogOptions({ defaultPath: claim?.path ?? join(lastSaveDir ?? dir, item.getFilename()) })
    } else {
      try {
        item.setSavePath(reserve(claim?.path ?? uniquePath(dir, item.getFilename())))
      } catch {
        release()
        if (claim?.onSaveFailed) {
          event.preventDefault()
          claim.onSaveFailed()
          return
        }
        item.setSaveDialogOptions({ defaultPath: item.getFilename() })
      }
    }
    downloadItems.set(id, item)
    privateItems?.add(item)
    const pageItems = source && (downloadsByPage.get(source) ?? new Set<Electron.DownloadItem>())
    if (pageItems) {
      downloadsByPage.set(source, pageItems)
      pageItems.add(item)
    }
    let moved: string | null = null
    const relocate = (): void => {
      if (!moved || moved === item.getSavePath()) return
      try {
        mkdirSync(dirname(moved), { recursive: true })
        renameSync(item.getSavePath(), moved)
      } catch (err) {
        console.warn(`Download not moved to ${moved}: ${(err as Error).message}`)
        moved = null
      }
    }
    const toast = (message: string): void => {
      if (downloadUiHidden.size) return
      const origin = originId !== undefined ? windows.byId(originId) : undefined
      if (owner !== undefined) {
        if (origin?.kind === 'incognito' && origin.state && !origin.win.isDestroyed()) origin.toastIfSidebarHidden(message)
        return
      }
      if (!profileId) return
      const win = origin?.state?.profileId === profileId && origin.kind !== 'incognito' && !origin.win.isDestroyed() ? origin : windows.anyMain(profileId)
      win?.toastIfSidebarHidden(message)
    }
    let lastBytes = 0
    let lastTime = Date.now()
    let speed = 0
    let pending: NodeJS.Timeout | undefined
    let lastState: Download['state'] | undefined
    const sync = (terminal?: Download['state']): void => {
      clearTimeout(pending)
      pending = undefined
      // Chromium can receive bytes while the native Save sheet is still open.
      // A dismissed sheet never became a download in the browser UI.
      const savePath = moved ?? item.getSavePath()
      const first = lastState === undefined
      if (first && !savePath && (!terminal || terminal === 'cancelled')) return
      const now = Date.now()
      const receivedBytes = item.getReceivedBytes()
      const totalBytes = item.getTotalBytes()
      const state = terminal ?? (item.isPaused() ? 'paused' : item.getState() as Download['state'])
      if (ask && savePath && state !== 'cancelled') {
        lastSaveDir = dirname(savePath)
        if (!reserved.has(pathKey(savePath))) reserve(savePath)
      }
      if (lastState !== 'progressing' || state !== 'progressing') speed = 0
      else if (now > lastTime) {
        const rate = (receivedBytes - lastBytes) * 1000 / (now - lastTime)
        speed = speed ? 0.7 * speed + 0.3 * rate : rate
      }
      lastTime = now
      lastBytes = receivedBytes
      lastState = state
      store.setDownload({
        id, profileId, savePath, state, receivedBytes, totalBytes,
        url: item.getURL(),
        filename: savePath ? basename(savePath) : item.getFilename(),
        mimeType: item.getMimeType(),
        secondsLeft: speed > 0 && totalBytes > receivedBytes ? Math.ceil((totalBytes - receivedBytes) / speed) : undefined,
        canResume: !terminal && (state === 'paused' || item.canResume()),
        startedAt: Math.round(item.getStartTime() * 1000)
      }, owner)
      updateDockDownloads()
      if (first && (state === 'progressing' || state === 'paused')) toast(`Downloading ${basename(savePath)}`)
    }
    sync()
    item.on('updated', (_e, state) => {
      if (detachDialog && item.getSavePath()) detachDialog()
      if (item.isPaused() || state !== 'progressing' || lastState !== 'progressing') sync()
      else pending ??= setTimeout(() => sync(), 100)
    })
    item.once('done', (_e, state) => {
      detachDialog?.()
      downloadItems.delete(id)
      privateItems?.delete(item)
      pageItems?.delete(item)
      const finish = (): void => {
        // A small file may finish immediately after Save, before the first progress event.
        if (handle.finalizing && lastState !== undefined && !store.downloadsFor(owner).some(d => d.id === id)) {
          release()
          updateDockDownloads()
          return
        }
        handle.finalizing = undefined
        if (state === 'completed') relocate()
        sync(state)
        release()
        if (state === 'completed') {
          const path = moved ?? item.getSavePath()
          if (process.platform === 'darwin') app.dock?.downloadFinished(path)
          toast(`Downloaded ${basename(path)}`)
        } else if (state === 'interrupted') toast('Download interrupted')
      }
      if (state !== 'completed' || process.platform !== 'darwin') return finish()
      // Mark the completed file before any extension rename, UI handoff or completion event.
      clearTimeout(pending)
      handle.finalizing = downloadQuarantine(item.getSavePath(), true).then(finish)
    })
    const handle: DownloadHandle = {
      id,
      item,
      moveTo: (path) => {
        moved = reserve(path)
        if (handle.finalizing) return
        if (item.getState() === 'completed') {
          relocate()
          sync('completed')
          release()
        } else sync()
      },
      path: () => moved ?? item.getSavePath()
    }
    for (const watch of downloadWatchers) watch(ses, handle)
  })
  return () => {
    // In-flight transfers can survive closeAllConnections. No window can manage these after the last private close.
    if (!privateItems) return
    for (const item of privateItems) {
      try {
        item.cancel()
      } catch {
        // Chromium may already have disposed of this item.
      }
    }
  }
}

/** Where the number of a second copy goes. Chromium's own two-part extensions: "archive (1).tar.gz". */
const EXTENSION = /(\.[^.]{1,4})?\.(bz2?|gz|lz|lzma|lzo|xz|z|zst)$|\.user\.js$|\.[^.]*$/i

export function uniquePath(dir: string, filename: string): string {
  mkdirSync(dir, { recursive: true })
  let candidate = join(dir, filename)
  const dot = filename.search(EXTENSION)
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const ext = dot > 0 ? filename.slice(dot) : ''
  for (let i = 1; existsSync(candidate) || reserved.has(pathKey(candidate)); i++) candidate = join(dir, `${stem} (${i})${ext}`)
  return candidate
}

// ---------------------------------------------------------------------------
// Extensions
// ---------------------------------------------------------------------------

const extensionManagers = new WeakMap<Session, ExtensionManager>()
const nativeExtensionLoads = new WeakMap<Session, Session['extensions']['loadExtension']>()

// The Web Store can finish an in-flight download after its profile was removed.
const retiredExtensionLoad = (): Promise<never> => Promise.reject(new Error('Profile closed'))

export function extensionManagerFor(ses: Session): ExtensionManager {
  const manager = extensionManagers.get(ses)
  if (!manager) throw new Error('Extensions are unavailable in this session.')
  return manager
}

function extensionsDir(profileId: string): string {
  return join(app.getPath('userData'), 'Profiles', profileId, 'Extensions')
}

// Only compare loaded Web Store packages. Never share extension storage, grants or unpacked directories.
async function shareExtensionFiles(profileId: string, extension: Electron.Extension): Promise<void> {
  const { id, version } = extension
  if (process.platform !== 'darwin' || !/^[a-p]{32}$/.test(id) || !/^\d+(\.\d+){0,3}$/.test(version)) return
  const folder = version + '_0'
  if (extension.path !== join(extensionsDir(profileId), id, folder) || sessions.size < 2) return
  const root = await realpath(app.getPath('userData'))
  const loaded = (key: string): boolean => {
    const ses = sessions.get(key)
    if (!ses || !/^(default|[a-f0-9]{12})$/.test(key)) return false
    const item = ses.extensions.getExtension(id)
    return item?.version === version && item.path === join(extensionsDir(key), id, folder) && !!extensionManagers.get(ses)?.managed(item)
  }
  if (!loaded(profileId)) return
  const source = [...sessions.keys()].find(key => key !== profileId && loaded(key))
  if (!source) return
  const path = (key: string) => join(root, 'Profiles', key, 'Extensions', id, folder)
  nativeWindows()?.shareExtensionResources?.(path(source), path(profileId))
}

export function extensionsFor(ses: Session): ElectronChromeExtensions | undefined {
  return extensionsBySession.get(ses)
}

// Both addTab and selectTab synchronously echo a selection. Re-entering activateTab before
// the view attaches can move it into a different window or scroll a clicked sidebar row.
const syncingTabs = new WeakSet<WebContents>()

export function syncExtensionTab(wc: WebContents, owner: BaseWindow, select = false): void {
  const extensions = extensionsFor(wc.session)
  if (!extensions || syncingTabs.has(wc)) return
  syncingTabs.add(wc)
  try {
    bindExtensionTab(extensions, wc, owner)
    if (select) extensions.selectTab(wc)
  } finally {
    syncingTabs.delete(wc)
  }
}

function setupExtensions(profileId: string, ses: Session): () => void {
  const lifetime = new AbortController()
  const extensions = new ElectronChromeExtensions({
    license: 'GPL-3.0',
    session: ses,
    async createTab(details) {
      const win = windows.focused() ?? windows.anyMain()
      if (!win) throw new Error('No window')
      const tabId = win.newTab({ url: details.url ?? 'about:blank', background: details.active === false })
      const wc = tabs.ensureView(tabId).webContents
      return [wc, win.win]
    },
    selectTab(wc) {
      if (syncingTabs.has(wc)) return
      const tab = tabs.tabForWebContents(wc)
      if (!tab) return
      const win = windows.forTab(tab.id)
      if (!win) return
      const focused = win.focusedTabId()
      if (focused && focused !== tab.id) return
      win.activateTab(tab.id)
    },
    // Also called for every destroyed webContents (window close, quit); only act on explicit chrome.tabs.remove.
    removeTab(wc) {
      if (wc.isDestroyed()) return
      const tab = tabs.tabForWebContents(wc)
      if (tab) tabs.closeTab(tab.id)
    },
    async createWindow(details) {
      const url = Array.isArray(details.url) ? details.url[0] : details.url
      if (details.type === 'popup') {
        const win = windows.createLittle({ url: url ?? 'about:blank', popup: true })
        return win.win
      }
      const win = windows.createMain({ url })
      return win.win
    },
    removeWindow(win) {
      windows.byBaseWindow(win)?.win.close()
    }
  })
  extensionsBySession.set(ses, extensions)
  // Each part of the extension API watches extensions come and go; raise the cap before registering them.
  ses.extensions.setMaxListeners(60)
  const manager = new ExtensionManager(profileId, ses, extensionsDir(profileId), lifetime.signal)
  extensionManagers.set(ses, manager)
  const extensionApis = setupExtensionApis(profileId, ses, extensions, manager)
  // Every way an extension gets loaded (launch, install, update, re-enable) goes through here.
  const load = nativeExtensionLoads.get(ses) ?? ses.extensions.loadExtension.bind(ses.extensions)
  nativeExtensionLoads.set(ses, load)
  ses.extensions.loadExtension = async (directory, options) => {
    if (lifetime.signal.aborted) return retiredExtensionLoad()
    // Extension icon handlers compare normalized resource paths with the original directory.
    const path = resolve(directory)
    prepareExtension(path, extensionsDir(profileId), app.getLocale())
    const release = holdExtensionRegistration(ses, lifetime.signal)
    try {
      const extension = await load(path, options)
      if (lifetime.signal.aborted) {
        if (!extensionManagers.has(ses) && ses.extensions.getExtension(extension.id)) ses.extensions.removeExtension(extension.id)
        return retiredExtensionLoad()
      }
      confirmPrepared(extension, extensionsDir(profileId), app.getLocale())
      void shareExtensionFiles(profileId, extension).catch(() => {})
      return extension
    } finally {
      release()
    }
  }
  for (const type of ['frame', 'service-worker'] as const) {
    ses.registerPreloadScript({ id: `openarc-extension-compat-${type}`, type, filePath: preloadPath('extension-compat') })
  }

  // Registration can lag behind the adapter's initial MV3 start on a cold launch.
  const starts = new Map<string, NodeJS.Timeout>()
  const startDelays = [500, 1000, 3000]
  const cancelStart = (scope: string): void => {
    clearTimeout(starts.get(scope))
    starts.delete(scope)
  }
  ses.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
    if (runningStatus !== 'running' || !starts.size) return
    const worker = ses.serviceWorkers.getWorkerFromVersionID(versionId)
    if (worker && starts.has(worker.scope)) cancelStart(worker.scope)
  })
  ses.extensions.on('extension-unloaded', (_e, ext) => cancelStart(ext.url))
  ses.extensions.on('extension-loaded', (_e, ext) => {
    cancelStart(ext.url)
    const manifest = ext.manifest as { manifest_version?: number; background?: { service_worker?: string } }
    if (manifest.manifest_version !== 3 || !manifest.background?.service_worker) return
    const schedule = (attempt: number): void => {
      const timer = setTimeout(async () => {
        if (starts.get(ext.url) !== timer) return
        if (lifetime.signal.aborted || !ses.extensions.getExtension(ext.id)) return cancelStart(ext.url)
        try {
          await ses.serviceWorkers.startWorkerForScope(ext.url)
        } catch (err) {
          // A running event, unload or replacement can retire the attempt while Chromium is starting it.
          if (starts.get(ext.url) !== timer) return
          if (attempt + 1 < startDelays.length) return schedule(attempt + 1)
          console.warn(`Extension worker for ${ext.name} did not start: ${(err as Error).message}`)
        }
        if (starts.get(ext.url) === timer) starts.delete(ext.url)
      }, startDelays[attempt])
      starts.set(ext.url, timer)
    }
    schedule(0)
  })

  // Registering the first network-filtering extension resets Chromium's URL loaders.
  // Include the default extension in the startup deadline or it can stop an active site worker.
  const startup = new AbortController()
  const finishStartup = holdExtensionRegistration(ses, lifetime.signal, () => startup.abort('Default extension installation exceeded startup deadline'))
  const loaded = installChromeWebStore({
    session: ses,
    signal: lifetime.signal,
    extensionsPath: extensionsDir(profileId),
    autoUpdate: true,
    loadExtensions: true,
    allowUnpackedExtensions: true,
    shouldLoad: manager.shouldLoad,
    fetch: manager.fetch,
    mutate: manager.mutate,
    reviewUpdate: manager.reviewUpdate,
    onUpdateRollback: manager.onUpdateRollback,
    isDisabled: manager.isDisabled,
    isBusy: extensionApis.isBusy,
    getDisabled: manager.getDisabled,
    beforeInstall: manager.beforeInstall,
    onSetEnabled: manager.onSetEnabled,
    onUninstall: manager.onUninstall
  })
    .then(() => manager.restoreUnpacked())
    .then(() => {
      if (lifetime.signal.aborted) return
      extensionApis.loaded()
      manager.refresh()
      return installDefaultExtensions(profileId, ses, AbortSignal.any([lifetime.signal, startup.signal]))
    })
    .catch((err) => {
      if (!lifetime.signal.aborted) console.error('Chrome Web Store setup failed', err)
    })
  void loaded.then(finishStartup)
  return () => {
    lifetime.abort('Profile deleted')
    for (const timer of starts.values()) clearTimeout(timer)
    starts.clear()
    extensionManagers.delete(ses)
    extensionApis.dispose()
    extensions.dispose()
    ses.extensions.loadExtension = retiredExtensionLoad
    for (const id of ['openarc-extension-compat-frame', 'openarc-extension-compat-service-worker', 'electron-chrome-web-store']) ses.unregisterPreloadScript(id)
  }
}

const extensionsLoading = new Map<Session, { ready: Promise<void>; pending: number; finish: () => void }>()

// Chromium can reset URL loaders during network extension activation. Only native registration
// blocks navigation after startup, never a download, an update review or a worker launch.
function holdExtensionRegistration(ses: Session, signal: AbortSignal, expired?: () => void): () => void {
  let gate = extensionsLoading.get(ses)
  if (!gate) {
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    const timeout = setTimeout(() => {
      expired?.()
      finish()
    }, 5000)
    function finish(): void {
      if (extensionsLoading.get(ses)?.ready !== ready) return
      clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
      extensionsLoading.delete(ses)
      release()
    }
    gate = { ready, pending: 0, finish }
    extensionsLoading.set(ses, gate)
    signal.addEventListener('abort', finish, { once: true })
  }
  gate.pending++
  return () => {
    if (--gate.pending === 0) gate.finish()
  }
}

export function extensionsLoadingFor(ses: Session): Promise<void> | null {
  return extensionsLoading.get(ses)?.ready ?? null
}

/** Every profile starts with these from the Web Store (uBlock Origin Lite); kept up to date like any other. */
const DEFAULT_EXTENSIONS = ['ddkjiahejlhfcafbddmgiahcphecmpfh']

/** Installs each default once per profile. Failures (offline) retry next launch; a removed one isn't re-added. */
async function installDefaultExtensions(profileId: string, ses: Session, signal: AbortSignal): Promise<void> {
  for (const id of DEFAULT_EXTENSIONS) {
    if (signal.aborted) return
    if (store.state.settings.defaultExtensionsInstalled?.[profileId]?.includes(id)) continue
    try {
      const manager = extensionManagerFor(ses)
      if (!ses.extensions.getExtension(id) && !manager.isDisabled(id)) {
        if (!net.isOnline()) continue
        await installExtension(id, { session: ses, extensionsPath: extensionsDir(profileId), signal, fetch: manager.fetch, isDisabled: manager.isDisabled, mutate: manager.mutate })
      }
      // Activation can commit before the deadline and finish staging cleanup after it.
      if (extensionManagers.get(ses) !== manager) return
      store.update((s) => {
        const map = (s.settings.defaultExtensionsInstalled ??= {})
        map[profileId] = [...(map[profileId] ?? []), id]
      })
    } catch (err) {
      if (!signal.aborted) console.warn(`Default extension ${id} not installed yet:`, (err as Error).message)
    }
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export function releaseProfileSession(profileId: string): Session | undefined {
  const ses = sessions.get(profileId)
  if (!ses) return
  sessions.delete(profileId)
  extensionsBySession.delete(ses)
  for (const ext of ses.extensions.getAllExtensions()) ses.extensions.removeExtension(ext.id)
  releaseBrowserSession(ses)
  return ses
}

function releaseSessionHooks(ses: Session): void {
  releaseSessions.get(ses)?.()
  releaseSessions.delete(ses)
  requestHub(ses).dispose(ses.isPersistent() ? 'detach' : 'cancel')
  if (!ses.isPersistent()) releasePrivateSessionSettings(ses)
}

const denyAccess = (): boolean => false
const denyRequest: NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]> = (_wc, _permission, callback) => callback(false)

async function clearPrivateData(ses: Session): Promise<boolean> {
  if (ses.isPersistent()) return false
  let complete = true
  const clear = async (operation: 'closeAllConnections' | 'clearStorageData' | 'clearData' | 'clearAuthCache' | 'clearHostResolverCache'): Promise<void> => {
    try {
      await ses[operation]()
    } catch {
      // Keep clearing independent stores even if one operation fails. Never pool a failed UI session.
      complete = false
    }
  }
  await clear('closeAllConnections')
  // The browsing-data remover covers network caches and download records but skips openarc:// storage.
  await clear('clearStorageData')
  await Promise.all([clear('clearData'), clear('clearAuthCache'), clear('clearHostResolverCache')])
  return complete
}

export function releaseBrowserSession(ses: Session): void {
  protocolHandlers.delete(ses)
  releaseSessionHooks(ses)
  const entries = allSitePermissions(ses)
  if (contentSessions.get(entries) === ses) contentSessions.delete(entries)
  releaseContentRules(ses)
  const grants = scopedPermissions.get(ses)
  if (grants) grants.entries = {}
  // A late permission callback from the retired session must not fall through to Default.
  scopedPermissions.set(ses, { entries: {} })
  certificates.delete(ses)
  releaseCertificateExceptions(ses)
  ruleWatchers.delete(ses)
  ses.setCertificateVerifyProc(null)
  ses.setDisplayMediaRequestHandler(null)
  ses.setDevicePermissionHandler(denyAccess)
  ses.setPermissionCheckHandler(denyAccess)
  ses.setPermissionRequestHandler(denyRequest)
  if (grants?.group?.pages === ses) void clearPrivateData(ses)
}

// Electron retains partitions after profile deletion. Capture only the listeners installed
// synchronously by our setup and the extension adapters, leaving other owners alone.
function watchSetupListeners(emitter: NodeJS.EventEmitter): () => () => void {
  const previous = new Set(emitter.eventNames().flatMap(name => emitter.rawListeners(name)))
  return () => {
    const owned = emitter.eventNames().flatMap(name => emitter.rawListeners(name)
      .filter(fn => !previous.has(fn)).map(fn => () => emitter.off(name, fn as () => void)))
    return () => { for (const remove of owned) remove() }
  }
}

function notificationHooks(ses: Session, profileId: string) {
  return {
    permission(origin: string, siteOnly = false): PermissionState {
      const value = decision(ses, null, origin, 'notifications')
      if (value === 'allow') return siteOnly ? 'granted' : systemPermissionState('notifications')
      return value === 'block' ? 'denied' : 'prompt'
    },
    hasVisibleTab(origin: string): boolean {
      return windows.all().some(win => {
        if (win.win.isDestroyed() || win.state?.profileId !== profileId || !win.win.isVisible() || win.win.isMinimized()) return false
        const ids = win.shownTabIds()
        if (win.state.peekTabId) ids.push(win.state.peekTabId)
        const showing = ids.some(id => {
          if (!win.isShowing(id)) return false
          const view = tabs.view(id)
          if (!view?.getVisible()) return false
          const wc = view.webContents
          if (!wc || wc.isDestroyed() || wc.isCrashed() || wc.session !== ses) return false
          const frame = wc.mainFrame
          return !frame.isDestroyed() && !frame.detached && frame.origin === origin
        })
        return showing && !nativeWindows()?.occluded(nativeWindowId(win.win))
      })
    },
    open(url: string, target?: WebContents): WebContents | undefined {
      const space = store.state.spaces.find(item => item.profileId === profileId)
      if (sessions.get(profileId) !== ses || !space) return
      // Activating a tab dismisses other overlays, including pending permission and passkey requests.
      const canActivate = (win: BrowserWindowController) => {
        const kind = win.overlayKind()
        return !kind || kind === 'sidebar' || kind === 'commandBar'
      }
      if (target) {
        if (target.isDestroyed() || target.session !== ses || target.getURL() !== url) return
        const tab = tabs.tabForWebContents(target)
        const view = tab && tabs.view(tab.id)
        if (!tab || tab.profileId !== profileId || !view || view.webContents !== target) return
        // A hidden client's row may resolve to a different document in the front window.
        const forClient = (win: BrowserWindowController | null) => {
          if (!win || win.win.isDestroyed() || win.state?.profileId !== profileId || win.kind === 'incognito') return null
          if (tab.windowScope === null ? win.kind !== 'main' : win.id !== tab.windowScope) return null
          return win.pageId(tab.sharedTabId ?? tab.id) === tab.id ? win : null
        }
        const previous = windows.pageOwner(tab.id)
        const owner = forClient(previous) ?? forClient(windows.forTab(tab.id))
        if (!owner && tab.windowScope !== null) return
        const win = owner ?? forClient(windows.anyMain(profileId)) ?? windows.createMain({ blank: true, spaceId: tab.spaceId ?? space.id })
        const peek = win.state.peekTabId
        if (peek) {
          if (win.focusedTabId() !== peek || !win.canPromptFor(peek) || tabs.get(peek)?.profileId !== profileId) return
          if (win.overlayKind() === 'commandBar') win.closeOverlay()
          if (win.overlayKind() !== 'peek') return
          if (peek === tab.id) {
            // A preview already owns focus. Selecting its transient ID would replace the parent row.
            win.reveal('window')
            win.focusActiveTab()
            return target
          }
          // Keep a live draft when a different client needs this same window.
          win.expandPeek('preserve')
          if (win.state.peekTabId) return
        }
        if (!canActivate(win)) return
        // When the previous owner switched profiles, a normal selection would replay the URL.
        if (previous && previous !== win && tab.windowScope === null) windows.claimView(win, tab.id, view)
        win.activateTab(tab.id)
        if (win.focusedTabId() !== tab.id) return
        win.reveal('tab')
      } else {
        const current = windows.anyMain(profileId)
        const win = current && !current.state.peekTabId && canActivate(current) ? current : windows.createMain({ blank: true, spaceId: space.id })
        target = tabs.view(win.newTab({ url }))?.webContents
        win.reveal('tab')
      }
      return target
    }
  }
}

function watchSessionSetup(ses: Session, profileId?: string): ReturnType<typeof watchSetupListeners>[] {
  // Loading these lazy extension APIs also installs native observers on a retained partition.
  return (profileId ? [ses, ses.extensions, ses.cookies, ses.serviceWorkers] : [ses]).map(watchSetupListeners)
}

function setupBrowserSession(ses: Session, profileId?: string): void {
  const listeners = watchSessionSetup(ses, profileId)
  applySessionSettings(ses)
  ses.setUserAgent(cleanUserAgent(ses.getUserAgent()))
  const unhandle = handleInternalProtocol(ses)
  setupBrowserIdentity(ses)
  installThreatWarnings(ses)
  const stopProtection = watchProtection(ses, profileId)
  contentSessions.set(allSitePermissions(ses), ses)
  refreshSiteContent(ses)
  watchWebSharePolicy(ses)
  setupPermissions(ses)
  setupCertificateExceptions(ses, wc => {
    const tab = tabs.tabForWebContents(wc)
    if (tab?.url.startsWith('https:') && !tab.certError) tabs.patch(tab.id, { certError: true }, true)
  }, profileId && ses.isPersistent() && /^[a-z0-9_-]+$/i.test(profileId) ? join(app.getPath('userData'), 'Profiles', profileId, 'certificate-exceptions.json') : undefined)
  setupRestrictedFiles(ses)
  const stopDownloads = setupDownloads(ses, profileId, profileId === undefined)
  if (contentOwner(ses)?.downloadPdfs === true) configurePdfDownloads(ses, true)
  const stopNotifications = profileId ? setupWebNotifications(ses, profileId, notificationHooks(ses, profileId)) : undefined
  const group = !profileId && scopedPermissions.get(ses)?.group
  if (group) group.notifications = new PrivateNotifications(ses, origin => refreshPermissions(ses, site => site === origin, 'notifications'))
  const dispose = profileId ? setupExtensions(profileId, ses) : undefined
  if (profileId) refreshNotificationProfiles(ses)
  if (profileId) serveExtensionIcons(ses)
  const detach = listeners.map(capture => capture())
  releaseSessions.set(ses, () => {
    stopProtection()
    stopDownloads()
    stopNotifications?.()
    if (group) {
      group.notifications?.dispose()
      delete group.notifications
    }
    dispose?.()
    if (profileId) ses.protocol.unhandle('crx')
    unhandle?.()
    for (const stop of detach) stop()
  })
}

export function profileIdForSession(ses: Session): string | undefined {
  for (const [id, current] of sessions) if (current === ses) return id
  return undefined
}

/** The library answers any page of the session, and would open whatever partition the address names. */
function serveExtensionIcons(ses: Session): void {
  setSessionPartitionResolver(partition => {
    const profile = store.state.profiles.find(p => p.partition === partition)
    if (!profile) throw new Error('Unknown profile')
    return profileSession(profile.id)
  })
  const protocol: Pick<Electron.Protocol, 'isProtocolHandled' | 'handle'> = {
    isProtocolHandled: () => false,
    handle: (scheme, answer) => ses.protocol.handle(scheme, request => isExtensionIcon(request.url) ? answer(request) : new Response(null, { status: 404 }))
  }
  ElectronChromeExtensions.handleCRXProtocol({ protocol } as Session)
}

export function profileSession(profileId: string): Session {
  const existing = sessions.get(profileId)
  if (existing) return existing
  const profile = store.state.profiles.find((p) => p.id === profileId)
  if (!profile) throw new Error('Unknown profile')
  const ses = session.fromPartition(profile.partition)
  if (profile.id !== 'default') {
    const dir = join(app.getPath('userData'), 'Profiles', profile.id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'site-permissions.json')
    let entries = {}
    try {
      if (existsSync(file)) entries = readPermissions(file)
    } catch {
      console.warn('Unable to read profile permissions')
    }
    scopedPermissions.set(ses, { entries, file })
  }
  sessions.set(profile.id, ses)
  initSiteAppearance(ses)
  if (ses.isPersistent() && /^[a-z0-9_-]+$/i.test(profile.id)) {
    protocolHandlers.set(ses, new WebProtocols(join(app.getPath('userData'), 'Profiles', profile.id, 'web-handlers.json')))
  }
  setupBrowserSession(ses, profile.id)
  return ses
}

// A blank private window keeps a group's website partition alive. Never reuse it after the last close.
const privateGroups = new Map<string, PrivateGroup>()

export function cookieScope(ses: Session) {
  const current = scopedPermissions.get(ses)?.group
  const id = current?.profileId ?? profileIdForSession(ses)
  if (!id) return
  const profile = store.state.profiles.find(p => p.id === id)
  const group = privateGroups.get(id)
  if (!profile || (current && (group !== current || current.pages !== ses))) return
  return { profile, group, incognito: !!current, regular: sessions.get(id) }
}

export function usedProfileSessions(): [string, Session][] {
  return [...sessions]
}

const activePrivateUi = new Map<number, { ui: Session; group: PrivateGroup }>()
const localPrivateUi = new WeakSet<Session>()
const cleanPrivateUi: Session[] = []
let privateUiCounter = 0
let incognitoCounter = 0

export function privatePageSession(windowId: number): Session | undefined {
  return activePrivateUi.get(windowId)?.group.pages
}

export function privateDownloadsOnClose(windowId: number): number {
  const group = activePrivateUi.get(windowId)?.group
  if (!group || !group.members.has(windowId) || group.members.size !== 1) return 0
  return group.downloads?.size ?? 0
}

export function privateDownloadsOnQuit(): number {
  let count = 0
  for (const group of privateGroups.values()) count += group.downloads?.size ?? 0
  return count
}

export function privateVisibilityChanged(windowId: number): void {
  activePrivateUi.get(windowId)?.group.notifications?.visibilityChanged()
}

export function activePrivatePages(): Session[] {
  return [...privateGroups.values()].flatMap(group => group.pages ?? [])
}

export function incognitoSession(windowId: number): Session {
  const group = activePrivateUi.get(windowId)?.group
  if (!group || !group.members.has(windowId)) throw new Error('Missing private window')
  if (group.pages) return group.pages
  const ses = session.fromPartition(`incognito-${++incognitoCounter}`, { cache: false })
  scopedPermissions.set(ses, { entries: group.entries, group })
  group.pages = ses
  setupBrowserSession(ses)
  return ses
}

export function leavePrivateGroup(windowId: number): Session | undefined {
  const group = activePrivateUi.get(windowId)?.group
  if (!group || !group.members.delete(windowId) || group.members.size) return
  privateGroups.delete(group.profileId)
  group.cookieExceptions.length = 0
  const regular = sessions.get(group.profileId)
  if (regular) notifyCookieSettings(regular)
  return group.pages
}

function setupUiSession(ui: Session): void {
  const unhandle = handleInternalProtocol(ui, true)
  if (unhandle) releaseSessions.set(ui, unhandle)
  ui.setPermissionCheckHandler(denyAccess)
  ui.setPermissionRequestHandler(denyRequest)
}

export function retirePrivateUiAfterUse(ses: Session): void {
  localPrivateUi.delete(ses)
}

function canReusePrivateUi(ui: Session): boolean {
  return localPrivateUi.has(ui) && !webContents.getAllWebContents().some(wc => !wc.isDestroyed() && wc.session === ui)
}

// The shell can fetch a favicon. Never lend a network-exposed partition to another window.
export function privateUiSession(windowId: number, profileId: string): Session {
  const current = activePrivateUi.get(windowId)
  if (current) return current.ui
  let ui = cleanPrivateUi.pop()
  while (ui && !canReusePrivateUi(ui)) {
    retirePrivateUiAfterUse(ui)
    releaseSessionHooks(ui)
    ui = cleanPrivateUi.pop()
  }
  if (!ui) {
    const fresh = session.fromPartition(`incognito-ui-${++privateUiCounter}`, { cache: false })
    setupUiSession(fresh)
    if (!isDev) {
      localPrivateUi.add(fresh)
      requestHub(fresh).set('beforeRequest', 'private-ui', () => retirePrivateUiAfterUse(fresh), ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'])
    }
    ui = fresh
  }
  let group = privateGroups.get(profileId)
  if (!group) {
    group = { profileId, members: new Set(), entries: {}, sessionId: uid(), cookieExceptions: [] }
    privateGroups.set(profileId, group)
  }
  group.members.add(windowId)
  const regular = sessions.get(profileId)
  if (regular && group.members.size === 1) notifyCookieSettings(regular)
  activePrivateUi.set(windowId, { ui, group })
  scopedPermissions.set(ui, { entries: group.entries, group })
  return ui
}

export async function releasePrivateUi(windowId: number, ui: Session, views: WebContents[]): Promise<void> {
  if (activePrivateUi.get(windowId)?.ui !== ui) return
  activePrivateUi.delete(windowId)
  scopedPermissions.set(ui, { entries: {} })
  try {
    await Promise.all(views.filter(wc => !wc.isDestroyed()).map(wc => new Promise<void>(resolve => wc.once('destroyed', () => resolve()))))
    if (await clearPrivateData(ui) && canReusePrivateUi(ui)) {
      cleanPrivateUi.push(ui)
      return
    }
  } catch {
    // Failed cleanup leaves this partition retired for the remainder of the process.
  }
  retirePrivateUiAfterUse(ui)
  releaseSessionHooks(ui)
}

export function initProfiles(): void {
  registerWebNotifications()
  void store.finishProfileDeletions(id => removeProfileFiles(id, store.state.profiles, true))
  loadPermissions()
  if (process.platform === 'darwin') {
    const refresh = (): void => {
      void checkNotifications(false).then(() => {
        if (!notificationAccessKnown) lastSystemState = undefined
        notificationAccessKnown = true
        if (!refreshSystemStates()) retryWebNotificationHistory()
      })
    }
    refresh()
    app.on('did-become-active', refresh)
  }
  // The profile the window opens in starts now; others (sessions, extensions, workers) start once launch settles.
  const spaceId = store.state.lastSession.activeSpaceId
  const first = store.state.spaces.find((s) => s.id === spaceId)?.profileId ?? store.state.profiles[0]?.id
  if (first) profileSession(first)
  setTimeout(() => {
    // Give pending input and network events a turn between the synchronous parts of session setup.
    const pending = store.state.profiles.filter(p => !sessions.has(p.id)).map(p => p.id)
    const next = (): void => {
      const id = pending.shift()
      if (id && !sessions.has(id) && store.state.profiles.some(p => p.id === id)) profileSession(id)
      if (pending.length) setImmediate(next)
    }
    next()
  }, 4000)
  setupUiSession(session.defaultSession)
  // The UI session shows extension icons from every profile.
  serveExtensionIcons(session.defaultSession)
}

// The extension settings file is available before its controlling extensions finish loading.
export const restorePreconnectBlocked = new WeakSet<Session>()

/** Opens connections to the sites the restored window is about to show, so DNS, TCP and TLS overlap with building the window. */
export function preconnectRestoredTabs(): void {
  const { lastSession, spaces, tabs, splits, settings } = store.state
  // A custom proxy or DNS server is applied to a new session asynchronously; nothing may connect ahead of it.
  if (settings.proxy.mode !== 'system' || !settings.secureDns.enabled || settings.secureDns.server) return
  const space = spaces.find((s) => s.id === lastSession.activeSpaceId) ?? spaces[0]
  const active = space ? tabs[lastSession.activeTabBySpace[space.id] ?? ''] : undefined
  if (!active) return
  const shown = active.splitId ? (splits[active.splitId]?.tabIds ?? []).map((id) => tabs[id]) : [active]
  const done = new Set<string>()
  for (const tab of shown) {
    // Only the profile that is already running; the others start once launch settles.
    const ses = tab && sessions.get(tab.profileId)
    if (!ses || restorePreconnectBlocked.has(ses) || !/^https?:\/\//i.test(tab.url)) continue
    try {
      const { origin } = new URL(tab.url)
      if (done.has(origin)) continue
      done.add(origin)
      ses.preconnect({ url: origin, numSockets: 2 })
    } catch {
      // Not a URL the page view could load either.
    }
  }
}
