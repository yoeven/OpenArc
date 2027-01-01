import { app, nativeTheme, session, shell, webContents, type Session, type WebContents } from 'electron'
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ActionResult } from '@shared/actions'
import type { SystemAccessTarget, BrowserInfo, ClearRange, CookieSettingsChange, CookieSettingsInfo, ProxySettings, Settings, SiteDataEntry, SitePermissionEntry, TabMemoryEntry } from '@shared/types'
import { hostOf, shownUrl } from '@shared/urls'
import { cookieDomain, registrableDomain } from '@shared/domains'
import { cookiePattern, compileCookiePattern } from '@shared/cookiePatterns'
import { storageAccessKey } from '@shared/storageAccess'
import { forgetStorageInteraction, hasDocumentStorage } from './embeddedStorage'
import { type CookiePolicy, bindCookieFrame, nativePrivateCookies, releasePrivateCookiePolicy, setPrivateCookiePolicy, watchPrivateCookies } from './privateCookies'
import { proxyServer, validDnsServer } from '@shared/networkPreferences'
import { requestHub } from './requestHub'
import { clearWebNotifications } from './webNotifications'
import { webPushBuiltIn, webPushConfigured } from './webPushSubscriptions'
import { installHttpsFirst } from './httpsFirst'
import { profileHistory } from './history'
import { forgetCertificateExceptions } from './certificateExceptions'
import { activePrivatePages, allSitePermissions, checkRuleWatchers, contentOwner, cookieScope, extensionsLoadingFor, profileIdForSession, profileSession, resetSitePermissions, retirePrivateUiAfterUse, webProtocolsFor } from './profiles'
import { setPushNetworkAvailable, setPushProxyReady } from './pushNetwork'
import { finishStorageChecks, forgetLocalStorage, liveStorageSites, storageOrigins } from './siteData'
import { dropImportedStorage } from './storageImport'
import { readSavedState, store } from './store'
import { tabs } from './tabs'
import { widevineStatus } from './widevine'

const RANGE_MS: Record<ClearRange, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 28 * 86_400_000,
  all: 0
}

const DEFAULT_FONT_SIZE = 16

let gpuAtLaunch: boolean | null = null
let cookiesAtLaunch: boolean | null = null

/** The setting the app launched with, read from state.json: GPU switches must be set before the app is ready and the store loads. */
export function hardwareAccelerationAtLaunch(): boolean {
  gpuAtLaunch ??= readSavedState()?.settings?.hardwareAcceleration !== false
  return gpuAtLaunch
}

/** Chromium applies this across all partitions and only reads it before ready. */
export function cookieBlockingAtLaunch(): boolean {
  cookiesAtLaunch ??= readSavedState()?.settings?.thirdPartyCookies === 'block'
  return cookiesAtLaunch
}

const proxyFailures = new WeakSet<Session>()
const proxyWrites = new WeakMap<Session, Promise<void>>()
let pendingProxy: { value: ProxySettings, affected: Set<Session> } | undefined
let dnsFailed = false

export function proxyConfig(p: ProxySettings): Electron.ProxyConfig {
  if (p.mode !== 'manual') return { mode: p.mode }
  const proxyRules = proxyServer(p.server)
  if (!proxyRules) throw new Error('Enter a supported proxy server and port.')
  return { mode: 'fixed_servers', proxyRules }
}

async function changeProxy(ses: Session, config?: Electron.ProxyConfig, initial = false): Promise<void> {
  setPushProxyReady(ses, false)
  const prior = proxyWrites.get(ses)
  // A profile can open, or lose its extension override, while a Settings edit is in flight.
  if (!config) pendingProxy?.affected.add(ses)
  const fallback = pendingProxy?.value ?? store.state.settings.proxy
  const apply = async () => {
    // Restoring the profile, loading its proxy extension and editing Settings can overlap.
    if (prior) await prior.catch(() => undefined)
    await ses.setProxy(config ?? proxyConfig(fallback))
    // Chromium can reuse sockets opened under the previous proxy rules.
    if (!initial) await ses.closeAllConnections()
  }
  const write = apply()
  proxyWrites.set(ses, write)
  try {
    await write
    if (proxyWrites.get(ses) !== write) return
    proxyFailures.delete(ses)
    // An extension can install its saved proxy after the initial write resolves.
    const ready = () => {
      if (proxyWrites.get(ses) === write) setPushProxyReady(ses, true)
    }
    const loading = extensionsLoadingFor(ses)
    if (loading) void loading.then(ready)
    else ready()
  } catch {
    if (proxyWrites.get(ses) === write) proxyFailures.add(ses)
    throw new Error('OpenArc could not apply the proxy. Check the server and try again.')
  }
}

// ---------------------------------------------------------------------------
// What an extension has taken control of (chrome.fontSettings, chrome.privacy, chrome.proxy): per session, above the user's setting
// ---------------------------------------------------------------------------

export interface SessionOverrides {
  fontSize?: number
  /** Applied to pages opened afterwards: Electron takes these only when a page view is created. */
  fixedFontSize?: number
  minimumFontSize?: number
  fontFamilies?: Record<string, string>
  proxy?: Electron.ProxyConfig
  thirdPartyCookies?: boolean
  doNotTrack?: boolean
  searchSuggestions?: boolean
  /** chrome.privacy.services.translationServiceEnabled, while an extension holds it. */
  translate?: boolean
  /** chrome.privacy.services.autofillEnabled (both kinds), autofillAddressEnabled and autofillCreditCardEnabled. */
  autofill?: boolean
  autofillAddresses?: boolean
  autofillCards?: boolean
  /** chrome.privacy.services.autofillSettings: kinds of autofill kept off the pages a pattern matches (all pages without one). */
  autofillRules?: { urlPattern?: string; blockedTypes?: string[] }[]
}
const overrides = new WeakMap<Session, SessionOverrides>()
/** Told after extensions change what they control (page translation re-checks its offers). */
export const overrideListeners = new Set<() => void>()

export function sessionOverrides(ses: Session): SessionOverrides {
  return overrides.get(ses) ?? {}
}

/** Replaces what extensions control in a session and applies what changed. Resolves once the proxy is in use. */
export async function setSessionOverrides(ses: Session, next: SessionOverrides): Promise<void> {
  const before = sessionOverrides(ses)
  overrides.set(ses, next)
  if (before.fontSize !== next.fontSize) for (const wc of tabs.allWebContents()) if (wc.session === ses) applyFontSize(wc)
  if (before.thirdPartyCookies !== next.thirdPartyCookies || before.doNotTrack !== next.doNotTrack) {
    installCookieFilter(ses)
    notifyCookieSettings(ses)
  }
  if (before.translate !== next.translate || before.autofill !== next.autofill || before.autofillAddresses !== next.autofillAddresses || before.autofillCards !== next.autofillCards) for (const told of overrideListeners) told()
  if (proxyFailures.has(ses) || JSON.stringify(before.proxy) !== JSON.stringify(next.proxy)) {
    await changeProxy(ses, next.proxy)
  }
}

/** Font preferences for a new page view of the session. */
export function pageFontPreferences(ses: Session): Pick<Electron.WebPreferences, 'defaultFontFamily' | 'defaultMonospaceFontSize' | 'minimumFontSize'> {
  const o = sessionOverrides(ses)
  const f = o.fontFamilies ?? {}
  const families = { standard: f.standard, serif: f.serif, sansSerif: f.sansserif, monospace: f.fixed, cursive: f.cursive, fantasy: f.fantasy, math: f.math }
  const set = Object.fromEntries(Object.entries(families).filter(([, font]) => font))
  return {
    ...(Object.keys(set).length ? { defaultFontFamily: set as Electron.DefaultFontFamily } : {}),
    ...(o.fixedFontSize ? { defaultMonospaceFontSize: o.fixedFontSize } : {}),
    ...(o.minimumFontSize ? { minimumFontSize: o.minimumFontSize } : {})
  }
}

function applySpellcheck(ses: Session): void {
  const { spellcheck, spellcheckLanguages } = store.state.settings
  ses.setSpellCheckerEnabled(spellcheck)
  const langs = spellcheckLanguages.filter((l) => ses.availableSpellCheckerLanguages.includes(l))
  if (langs.length) ses.setSpellCheckerLanguages(langs)
}

/** Accept-Language for requests; Electron has no other way to set it per session. */
function applyLanguages(ses: Session, reset = false): void {
  const langs = store.state.settings.preferredLanguages
  if (!langs.length && !reset) return
  ses.setUserAgent(ses.getUserAgent(), (langs.length ? langs : app.getPreferredSystemLanguages()).join(','))
}

function applySecureDns({ enabled, server }: Settings['secureDns']): void {
  if (enabled && server && !validDnsServer(server)) throw new Error('Enter a valid HTTPS DNS provider address.')
  try {
    app.configureHostResolver({ secureDnsMode: !enabled ? 'off' : server ? 'secure' : 'automatic', secureDnsServers: enabled && server ? [server] : [] })
    dnsFailed = false
  } catch {
    // Electron includes the full resolver URL in its template error.
    throw new Error('OpenArc could not apply secure DNS. Check the provider address and try again.')
  }
}

// ---------------------------------------------------------------------------
// Font size
// ---------------------------------------------------------------------------

const fontSheets = new WeakMap<WebContents, Promise<string | null>>()

function applyFontSize(wc: WebContents): void {
  if (wc.isDestroyed() || !tabs.tabForWebContents(wc) || !/^(https?|file):/.test(wc.getURL())) return
  const previous = fontSheets.get(wc)
  fontSheets.delete(wc)
  previous?.then((key) => {
    if (key && !wc.isDestroyed()) void wc.removeInsertedCSS(key).catch(() => undefined)
  })
  const size = sessionOverrides(wc.session).fontSize ?? store.state.settings.fontSize
  if (size === DEFAULT_FONT_SIZE) return
  // Electron 44 cannot remove a user-origin sheet by key. An anonymous layer lets page styles win.
  const css = `@layer { :where(:root) { font-size: ${size}px } }`
  fontSheets.set(wc, wc.insertCSS(css).catch(() => null))
}

function watchFontSize(wc: WebContents): void {
  wc.on('dom-ready', () => applyFontSize(wc))
}

let appSettingsApplied = false

/** App-wide settings, applied once when the first page session is set up (after the app is ready). */
function applyAppSettings(): void {
  if (appSettingsApplied || !app.isReady()) return
  appSettingsApplied = true
  nativeTheme.themeSource = store.state.settings.appearance
  const dns = store.state.settings.secureDns
  if (!dns.enabled || dns.server) {
    try {
      applySecureDns(dns)
    } catch {
      dnsFailed = true
      setPushNetworkAvailable(false)
      console.warn('Unable to apply saved secure DNS settings')
    }
  }
  for (const wc of webContents.getAllWebContents()) watchFontSize(wc)
  app.on('web-contents-created', (_e, wc) => {
    watchFontSize(wc)
    watchPrivateCookies(wc)
  })
}

// ---------------------------------------------------------------------------
// Third-party cookies and HTTPS-first (session webRequest filters)
// ---------------------------------------------------------------------------

export const cookiePreferenceListeners = new WeakMap<Session, () => void>()

export function notifyCookieSettings(ses: Session): void {
  for (const page of tabs.allWebContents()) {
    if (!page.isDestroyed() && page.session === ses && /^openarc:\/\/browser-settings(?:[/?#]|$)/.test(page.getURL())) page.send('cookieSettingsChanged')
  }
}

type CookieScope = NonNullable<ReturnType<typeof cookieScope>>

function updateCookieSessions(scope: CookieScope): void {
  for (const ses of [scope.regular, scope.group?.pages]) {
    if (!ses) continue
    installCookieFilter(ses)
    cookiePreferenceListeners.get(ses)?.()
    notifyCookieSettings(ses)
  }
}

export function cookieSettings(ses: Session, change: CookieSettingsChange): CookieSettingsInfo {
  const scope = cookieScope(ses)
  if (!scope) throw Error('This profile is no longer available')
  const { profile, group, incognito } = scope
  const rules = profile.cookieRules ?? {}
  const override = sessionOverrides(ses)
  const save = (patch: typeof rules) => {
    if (incognito) throw Error('Open this setting in a regular window')
    store.commitCookieRules(profile, { ...rules, ...patch })
  }

  switch (change.action) {
    case 'list':
      break
    case 'tracking':
      if (override.doNotTrack !== undefined || typeof change.enabled !== 'boolean') throw Error('Cannot change Do Not Track')
      save({ doNotTrack: change.enabled })
      break
    case 'exit': {
      const { mode, domains, previous } = change
      const current = rules.onExit ?? { mode: 'allow', domains: [] }
      if (previous?.mode !== current.mode || !Array.isArray(previous.domains) || previous.domains.length !== current.domains.length ||
          current.domains.some((domain, i) => previous.domains[i] !== domain)) throw Error('Site data settings changed')
      if (!['allow', 'clear'].includes(mode) || !Array.isArray(domains) || [...domains].some(d => typeof d !== 'string' || cookieDomain(d) !== d)) throw Error('Invalid site data settings')
      save({ onExit: { mode, domains: [...new Set(domains)] } })
      break
    }
    case 'add':
    case 'edit':
    case 'remove': {
      const { action, privateOnly } = change
      if (typeof privateOnly !== 'boolean' || (incognito && !privateOnly)) throw Error('Invalid exception scope')
      if (privateOnly && (!group || group.sessionId !== change.sessionId)) throw Error('This Incognito session has ended')
      const pattern = cookiePattern(change.pattern)
      if (!pattern || (action !== 'remove' && (cookieBlockingAtLaunch() || store.state.settings.thirdPartyCookies === 'block' || (!privateOnly && override.thirdPartyCookies === false)))) {
        throw Error('Cannot allow this site with the current cookie settings')
      }
      const items = [...((privateOnly ? group?.cookieExceptions : rules.exceptions) ?? [])]
      const index = items.indexOf(action === 'edit' ? change.previous ?? '' : pattern)
      if (action !== 'add' && index < 0) throw Error('This exception has already changed')
      if (action !== 'remove' && items.some((item, i) => item === pattern && (action === 'add' || i !== index))) throw Error('Site already added')
      if (action === 'remove') items.splice(index, 1)
      else if (action === 'edit') items[index] = pattern
      else items.push(pattern)
      if (privateOnly && group) group.cookieExceptions = items
      else save({ exceptions: items })
      break
    }
    default:
      throw Error('Unknown cookie setting')
  }
  if (change.action !== 'list') updateCookieSessions(scope)
  const saved = profile.cookieRules
  const exceptions = [
    ...(saved?.exceptions ?? []).map(pattern => ({ pattern, privateOnly: false })),
    ...(group?.cookieExceptions ?? []).map(pattern => ({ pattern, privateOnly: true }))
  ]
  return {
    exceptions,
    incognitoOpen: !!group,
    sessionId: group?.sessionId,
    private: incognito,
    doNotTrack: override.doNotTrack ?? !!saved?.doNotTrack,
    trackingControlled: override.doNotTrack !== undefined,
    onExit: !incognito && saved?.onExit ? structuredClone(saved.onExit) : { mode: 'allow', domains: [] }
  }
}

/** Network and storage clears can yield to a newer edit in another Settings tab. */
export function prepareCookieReset(ses: Session, exceptionsOnly = false, domain?: string): () => void {
  const before = cookieScope(ses)
  const rules = before?.profile.cookieRules
  const exceptions = new Set(before?.incognito ? before.group?.cookieExceptions : rules?.exceptions)
  const retain = (pattern: string) => !exceptions.has(pattern) || (!!domain && registrableDomain('https://' + pattern.replace(/^https?:\/\//, '').replace(/^\[\*\.\]/, '')) !== domain)
  return () => {
    const scope = cookieScope(ses)
    if (!before || !scope || scope.profile !== before.profile || scope.incognito !== before.incognito) return
    const { profile, group, incognito } = scope
    if (incognito) {
      if (!group || group !== before.group) return
      group.cookieExceptions = group.cookieExceptions.filter(retain)
    } else if (profile.cookieRules) {
      const next = { ...profile.cookieRules }
      if (next.exceptions) {
        next.exceptions = next.exceptions.filter(retain)
        if (!next.exceptions.length) delete next.exceptions
      }
      if (!exceptionsOnly) {
        if (next.doNotTrack === rules?.doNotTrack) delete next.doNotTrack
        if (JSON.stringify(next.onExit) === JSON.stringify(rules?.onExit)) delete next.onExit
      }
      if (JSON.stringify(next) !== JSON.stringify(profile.cookieRules)) store.commitCookieRules(profile, Object.keys(next).length ? next : undefined)
    }
    updateCookieSessions(scope)
  }
}

export function resetCookieSettings(ses: Session, exceptionsOnly = false, domain?: string): void {
  prepareCookieReset(ses, exceptionsOnly, domain)()
}

const cookiePolicies = new WeakMap<Session, CookiePolicy>()

/** Blink routes requestStorageAccess through Electron even when cookies are already available. */
export function embeddedCookieMode(ses: Session, origin: string, parent: string): CookiePolicy['mode'] {
  const top = URL.parse(parent)
  const frame = URL.parse(origin)
  if (!top || !frame || !/^https?:$/.test(top.protocol) || !/^https?:$/.test(frame.protocol)) return 'block'
  if (top.protocol === frame.protocol && registrableDomain(top) === registrableDomain(frame)) return 'allow'
  const policy = cookiePolicies.get(ses)
  if (!policy || policy.mode === 'block') return 'block'
  if (policy.mode === 'allow' || policy.exceptions.some(matches => matches(top))) return 'allow'
  return 'filter'
}

function grantedDocument(ses: Session, frame: Electron.WebFrameMain, url: string, parent: string): boolean {
  if (!hasDocumentStorage(frame, url, parent)) return false
  const key = storageAccessKey(parent)
  return !!key && allSitePermissions(ses)[frame.origin]?.[key] === 'allow'
}

export function hasEmbeddedCookieAccess(ses: Session, frame: Electron.WebFrameMain): boolean {
  const parent = frame.top?.origin
  if (!parent) return false
  const mode = embeddedCookieMode(ses, frame.origin, parent)
  return mode === 'allow' || (mode === 'filter' && grantedDocument(ses, frame, frame.origin, parent))
}

function filterCookies(ses: Session, details: { url: string; resourceType: string; frame?: Electron.WebFrameMain | null; webContents?: WebContents }, policy: CookiePolicy): boolean {
  if (details.resourceType === 'mainFrame' || !/^(https?|wss?):/.test(details.url)) return false
  if (details.webContents && nativePrivateCookies(details.webContents, details.frame)) return false
  let top: URL | null
  try {
    top = URL.parse(details.frame?.top?.url || details.webContents?.getURL() || '')
  } catch {
    return false
  }
  if (!top || (top.protocol !== 'http:' && top.protocol !== 'https:')) return false
  const secure = /^(https|wss):/.test(details.url)
  if (secure === (top.protocol === 'https:') && registrableDomain(top) === registrableDomain(details.url)) return false
  if (policy.mode === 'block') return true
  if (policy.exceptions.some(matches => matches(top))) return false
  return !details.frame || !grantedDocument(ses, details.frame, details.url, top.origin)
}

/** Only the fallback needs header filtering. Native blocking can distinguish partitioned cookies. */
function installCookieFilter(ses: Session): void {
  const hub = requestHub(ses)
  const scope = cookieScope(ses)
  const rules = scope?.profile.cookieRules
  const override = sessionOverrides(ses)
  const dnt = override.doNotTrack ?? rules?.doNotTrack
  const mode = store.state.settings.thirdPartyCookies
  const blocked = cookieBlockingAtLaunch() || mode === 'block' || override.thirdPartyCookies === false
  const restricted = !blocked && override.thirdPartyCookies === undefined && (mode === 'filter' || (mode === 'incognito' && !ses.isPersistent()))
  const filter = !cookieBlockingAtLaunch() && (blocked || restricted)
  const exceptions = restricted
    ? [...(rules?.exceptions ?? []), ...(scope?.incognito ? scope.group?.cookieExceptions ?? [] : [])].map(compileCookiePattern).filter(m => m !== null)
    : []
  const policy: CookiePolicy = { mode: blocked ? 'block' : restricted ? 'filter' : 'allow', exceptions }
  cookiePolicies.set(ses, policy)
  if (scope?.incognito && !cookieBlockingAtLaunch()) setPrivateCookiePolicy(ses, policy)
  checkRuleWatchers(ses)
  hub.set('beforeSendHeaders', 'cookies', !filter && !dnt ? null : details => {
    const strip = filter && filterCookies(ses, details, policy)
    if (!strip && !dnt) return
    const requestHeaders = { ...details.requestHeaders }
    for (const key of Object.keys(requestHeaders)) {
      if ((strip && key.toLowerCase() === 'cookie') || (dnt && key.toLowerCase() === 'dnt')) delete requestHeaders[key]
    }
    if (dnt) requestHeaders.DNT = '1'
    return { requestHeaders }
  })
  hub.set('headersReceived', 'cookies', !filter ? null : details => {
    if (details.resourceType === 'subFrame' && details.webContents && details.statusCode >= 200 && details.statusCode < 300) bindCookieFrame(details.webContents)
    if (!details.responseHeaders || !filterCookies(ses, details, policy)) return
    return { responseHeaders: Object.fromEntries(Object.entries(details.responseHeaders).filter(([name]) => name.toLowerCase() !== 'set-cookie')) }
  })
}

/** Applies session-level settings to a newly created session. */
export function applySessionSettings(ses: Session): void {
  applyAppSettings()
  applySpellcheck(ses)
  applyLanguages(ses)
  void changeProxy(ses, sessionOverrides(ses).proxy, true).catch(() => undefined)
  installHttpsFirst(ses, store.state.settings.httpsFirst)
  installCookieFilter(ses)
}

// Electron keeps the partition alive, so WeakMap keys can survive the last private window.
export function releasePrivateSessionSettings(ses: Session): void {
  cookiePolicies.delete(ses)
  releasePrivateCookiePolicy(ses)
  forgetStorageInteraction(ses)
  pendingProxy?.affected.delete(ses)
  proxyWrites.delete(ses)
  proxyFailures.delete(ses)
  setPushProxyReady(ses, false)
}

/** Every page session in use: all profiles plus live incognito sessions. */
function pageSessions(): Session[] {
  const all = new Set(store.state.profiles.map((p) => profileSession(p.id)))
  for (const ses of activePrivatePages()) all.add(ses)
  for (const wc of webContents.getAllWebContents()) if (wc.session !== session.defaultSession) all.add(wc.session)
  // A proxy update and its rollback can finish after the original private window closes.
  for (const ses of all) retirePrivateUiAfterUse(ses)
  return [...all]
}

let networkUpdate = Promise.resolve()

// Serialize edits from multiple Settings tabs. Persist only after every affected session has accepted them.
export function applyNetworkSettings(patch: Partial<Settings>): Promise<void> {
  const update = networkUpdate.then(async () => {
    const { proxy, secureDns } = patch
    if ('proxy' in patch) {
      if (!proxy || !['system', 'direct', 'manual'].includes(proxy.mode) || typeof proxy.server !== 'string') throw new Error('Invalid proxy setting.')
      const server = proxyServer(proxy.server)
      if (proxy.mode === 'manual' && !server) throw new Error('Enter a supported proxy server and port.')
      patch.proxy = { mode: proxy.mode, server: server ?? '' }
    }
    if ('secureDns' in patch) {
      if (!secureDns || typeof secureDns.enabled !== 'boolean' || typeof secureDns.server !== 'string') throw new Error('Invalid secure DNS setting.')
      const server = secureDns.server.trim()
      if (secureDns.enabled && server && !validDnsServer(server)) throw new Error('Enter a valid HTTPS DNS provider address.')
      patch.secureDns = { enabled: secureDns.enabled, server: validDnsServer(server) ? server : '' }
    }
    const previous = store.state.settings.proxy
    const affected = new Set(patch.proxy ? pageSessions().filter(ses => !sessionOverrides(ses).proxy) : [])
    const apply = async (value: ProxySettings): Promise<boolean> => {
      pendingProxy = { value, affected }
      const results = await Promise.allSettled([...affected].filter(ses => !sessionOverrides(ses).proxy).map(ses => changeProxy(ses)))
      return results.every(result => result.status === 'fulfilled')
    }
    // Do not connect through provisional settings before the edit (or rollback) finishes.
    setPushNetworkAvailable(false)
    try {
      if (patch.proxy && !await apply(patch.proxy)) throw new Error('OpenArc could not apply the proxy. Check the server and try again.')
      if (patch.secureDns) applySecureDns(patch.secureDns)
    } catch (error) {
      if (affected.size && !await apply(previous).catch(() => false)) {
        throw new Error('OpenArc could not restore the previous proxy. Relaunch before browsing.')
      }
      throw error
    } finally {
      pendingProxy = undefined
      setPushNetworkAvailable(!dnsFailed)
    }
  })
  networkUpdate = update.catch(() => undefined)
  return update
}

/** Re-applies non-network settings after they change. */
export function applyBrowserSettings(patch: Partial<Settings>): void {
  if (patch.appearance) nativeTheme.themeSource = patch.appearance
  if (patch.fontSize !== undefined) for (const wc of tabs.allWebContents()) applyFontSize(wc)
  if (patch.defaultZoom !== undefined || patch.siteZoom !== undefined) tabs.syncZoom()
  const spell = patch.spellcheck !== undefined || !!patch.spellcheckLanguages
  if (!spell && !patch.thirdPartyCookies && patch.httpsFirst === undefined && !patch.preferredLanguages) return
  for (const ses of pageSessions()) {
    if (spell) applySpellcheck(ses)
    if (patch.thirdPartyCookies) {
      installCookieFilter(ses)
      cookiePreferenceListeners.get(ses)?.()
      notifyCookieSettings(ses)
    }
    if (patch.httpsFirst !== undefined) installHttpsFirst(ses, store.state.settings.httpsFirst)
    if (patch.preferredLanguages) applyLanguages(ses, true)
  }
}

/** Chrome's "Don't allow sites to …" defaults: these requests are denied without asking. */
export function permissionBlockedByDefault(permission: string, ses?: Session): boolean {
  const blocked = (ses && contentOwner(ses)?.blockedPermissions) ?? store.state.settings.blockedPermissions
  if (permission === 'camera+microphone') return blocked.includes('camera') || blocked.includes('microphone')
  if (permission === 'geolocation-approximate' && blocked.includes('geolocation')) return true
  return blocked.includes(permission)
}

export function browserInfo(wc: WebContents): BrowserInfo {
  const v = process.versions
  const profileId = profileIdForSession(wc.session)
  const profile = store.state.profiles.find((p) => p.id === profileId)
  return {
    versions: { app: app.getVersion(), electron: v.electron, chrome: v.chrome, node: v.node, v8: v.v8 },
    userData: app.getPath('userData'),
    downloads: app.getPath('downloads'),
    profileName: profile?.name ?? 'Incognito',
    proxyControlled: !!sessionOverrides(wc.session).proxy,
    proxyFailed: proxyFailures.has(wc.session),
    dnsFailed,
    spellcheckLanguages: wc.session.availableSpellCheckerLanguages,
    activeSpellcheckLanguages: wc.session.getSpellCheckerLanguages(),
    hardwareAcceleration: hardwareAccelerationAtLaunch(),
    nativeCookieBlocking: cookieBlockingAtLaunch(),
    cookieExtension: sessionOverrides(wc.session).thirdPartyCookies,
    widevine: widevineStatus(),
    webPushBuiltIn,
    webPushConfigured: !!profile && webPushConfigured(),
    profileId: profile?.id ?? null,
    arch: process.arch,
    packaged: app.isPackaged,
    systemLanguages: app.getPreferredSystemLanguages()
  }
}

/** Electron can't clear cookies, site data or cache by time, so the range only applies to history, downloads and archived tabs. */
export async function clearBrowsingData(
  wc: WebContents,
  opts: { range: ClearRange; history: boolean; cookies: boolean; cache: boolean; downloads?: boolean; archive?: boolean; siteSettings?: boolean }
): Promise<void> {
  if (!Object.hasOwn(RANGE_MS, opts.range)) throw new Error('Invalid browsing data range')
  const since = opts.range === 'all' ? 0 : Date.now() - RANGE_MS[opts.range]
  const ses = wc.session
  const profileId = profileIdForSession(ses)
  if (opts.cookies || opts.siteSettings || opts.history) forgetStorageInteraction(ses)
  if (opts.history && profileId) await profileHistory(profileId).deleteHistory(since ? { since } : { all: true })
  // As in Chrome, any range clears them: they name sites that were visited.
  if (opts.history) forgetCertificateExceptions(ses)
  const privateId = opts.downloads && !profileId ? store.privateWindowFor(wc) : undefined
  if (privateId !== undefined) store.clearPrivateDownloads(privateId, false, since)
  if (opts.downloads && profileId) store.update((s) => (s.downloads = s.downloads.filter((d) => d.state === 'progressing' || d.state === 'paused' || d.canResume || (d.profileId ?? 'default') !== profileId || d.startedAt < since)))
  if (opts.archive && profileId) {
    store.forgetSidebar(profileId, undefined, since)
    store.removeArchived((a) => a.profileId === profileId && a.archivedAt >= since)
  }
  if ((opts.downloads || opts.archive) && profileId) store.retireBackup()
  if (opts.siteSettings) {
    resetSitePermissions(undefined, ses)
    resetCookieSettings(ses, true)
  }
  if (opts.cookies) {
    await finishStorageChecks(ses)
    await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem'] })
    forgetLocalStorage(ses)
    await clearWebNotifications(ses)
    await ses.clearAuthCache()
  }
  if (opts.cache) await ses.clearCache()
  if (opts.cookies && profileId) await dropImportedStorage(profileId)
}

const cookieHost = (c: Electron.Cookie): string => (c.domain ?? '').replace(/^\./, '')
const cookieSite = (c: Electron.Cookie): string => registrableDomain(`https://${cookieHost(c)}`)

// Keep large directory walks off the main thread. du does not follow nested symlinks.
async function folderBytes(root: string, names: string[]): Promise<number | null> {
  try {
    const paths: string[] = []
    for (const name of names) {
      try {
        if (!(await lstat(join(root, name))).isDirectory()) return null
        paths.push(name)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    if (!paths.length) return 0
    const { stdout } = await promisify(execFile)('/usr/bin/du', ['-sk', ...paths], { cwd: root, timeout: 15000 })
    const kb = stdout.trim().split('\n').reduce((total, row) => total + parseInt(row, 10), 0)
    return Number.isFinite(kb) ? kb * 1024 : null
  } catch {
    return null
  }
}

type StorageUsage = ActionResult<'browser.storageUsage'>
const scans = new WeakMap<Session, Promise<StorageUsage>>()

export async function storageUsage(ses: Session): Promise<StorageUsage> {
  const id = profileIdForSession(ses)
  const root = ses.storagePath
  if (!id || !root || !/^[a-z0-9_-]+$/i.test(id)) return null
  const running = scans.get(ses)
  if (running) return running
  const scan = Promise.all([
    ses.getCacheSize().catch(() => null),
    folderBytes(root, ['Code Cache']),
    folderBytes(root, ['IndexedDB', 'Service Worker', 'Local Storage', 'Session Storage', 'File System', 'WebStorage', 'databases']),
    folderBytes(join(app.getPath('userData'), 'Profiles', id), ['Extensions'])
  ]).then(([cache, code, sites, extensions]) => ({ cache, code, sites, extensions }))
  scans.set(ses, scan)
  try {
    return await scan
  } finally {
    scans.delete(ses)
  }
}

export async function listSites(ses: Session): Promise<SiteDataEntry[]> {
  const counts = new Map<string, number>()
  for (const c of await ses.cookies.get({})) {
    const site = cookieSite(c)
    if (site) counts.set(site, (counts.get(site) ?? 0) + 1)
  }
  await finishStorageChecks(ses)
  for (const origin of storageOrigins(ses)) {
    const site = registrableDomain(origin)
    if (!counts.has(site)) counts.set(site, 0)
  }
  for (const site of await liveStorageSites(ses, counts)) counts.set(site, 0)
  return [...counts].map(([domain, cookies]) => ({ domain, cookies })).sort((a, b) => a.domain.localeCompare(b.domain))
}

/** Deletes one site's (registrable domain's) cookies; returns the hosts they belonged to. */
export async function deleteSiteCookies(ses: Session, domain: string): Promise<string[]> {
  if (!domain || registrableDomain(`https://${domain}`) !== domain) throw Error('Invalid cookie domain')
  forgetStorageInteraction(ses, domain)
  const cookies = (await ses.cookies.get({})).filter((c) => cookieSite(c) === domain)
  // Chromium also removes partitioned cookies and cookies with non-root paths.
  await ses.clearData({ dataTypes: ['cookies'], origins: [`https://${domain}`] })
  return cookies.map(cookieHost)
}

/** All sites also resets permissions. The Usage button on site details only deletes stored data. */
export async function deleteSite(ses: Session, domain?: string, resetPermissions = false): Promise<void> {
  const resetExceptions = resetPermissions ? prepareCookieReset(ses, true, domain) : undefined
  await finishStorageChecks(ses)
  if (domain === undefined) {
    forgetStorageInteraction(ses)
    await ses.clearStorageData()
    await clearWebNotifications(ses)
    forgetLocalStorage(ses)
    await ses.clearAuthCache()
    if (resetPermissions) {
      resetSitePermissions(undefined, ses)
      resetExceptions?.()
    }
    const owner = profileIdForSession(ses)
    if (owner) await dropImportedStorage(owner)
    return
  }
  if (!domain || registrableDomain(`https://${domain}`) !== domain) throw new Error('Invalid site domain')
  const matches = (origin: string | URL): boolean => registrableDomain(origin) === domain
  // Cookies omit ports. Storage is keyed by the full origin, including non-default ports.
  const origins = new Set<string>()
  const include = (candidate: string): void => {
    const url = URL.parse(candidate)
    if (url && (url.protocol === 'https:' || url.protocol === 'http:') && matches(url)) origins.add(url.origin)
  }
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed() || wc.session !== ses || wc.isCrashed()) continue
    for (const frame of wc.mainFrame.framesInSubtree) if (!frame.detached) include(frame.origin)
  }
  for (const origin of Object.keys(allSitePermissions(ses))) include(origin)
  for (const handler of webProtocolsFor(ses)?.settings({ action: 'list' })?.entries ?? []) include(handler.origin)
  for (const origin of storageOrigins(ses, true)) include(origin)
  const profileId = profileIdForSession(ses)
  if (profileId) {
    // A missing history index must not prevent deletion of the site's known data.
    try {
      for (const origin of profileHistory(profileId).siteOrigins(domain)) include(origin)
    } catch { /* continue with current, archived and stored origins */ }
    for (const entry of store.state.archive) if (entry.profileId === profileId) include(entry.url)
  }
  const hosts = new Set([domain, `www.${domain}`, ...(await deleteSiteCookies(ses, domain))])
  for (const host of hosts) {
    include(`https://${host}`)
    include(`http://${host}`)
  }
  // clearStorageData({ origin }) alone misses the same origin embedded under a different top-level site.
  await ses.clearData({ origins: [...origins], dataTypes: ['localStorage', 'indexedDB', 'fileSystems', 'serviceWorkers', 'backgroundFetch', 'cache'], originMatchingMode: 'origin-in-all-contexts' })
  await Promise.all([...origins].map((origin) => ses.clearStorageData({ origin })))
  forgetLocalStorage(ses, matches)
  await clearWebNotifications(ses, matches)
  if (resetPermissions) {
    resetSitePermissions(matches, ses)
    resetExceptions?.()
  }
}

export function listPermissions(ses: Session): SitePermissionEntry[] {
  return Object.entries(allSitePermissions(ses))
    .flatMap(([origin, perms]) => Object.entries(perms).map(([permission, setting]) => ({ origin, permission, setting })))
    .sort((a, b) => a.origin.localeCompare(b.origin) || a.permission.localeCompare(b.permission))
}

function memoryTabIds(privateWindow?: number): string[] {
  return tabs.liveTabIds().filter((id) => {
    const tab = tabs.get(id)
    if (!tab) return false
    const owner = tab.windowScope !== null && store.state.windows[tab.windowScope]?.kind === 'incognito' ? tab.windowScope : undefined
    return owner === privateWindow
  })
}

/** Memory and CPU of each loaded tab's renderer process. */
export function tabMemory(privateWindow?: number): { tabs: TabMemoryEntry[]; appMB: number } {
  const metrics = app.getAppMetrics()
  const byPid = new Map(metrics.map((m) => [m.pid, m]))
  const list = memoryTabIds(privateWindow).flatMap((tabId): TabMemoryEntry[] => {
    const tab = tabs.get(tabId)
    const wc = tabs.view(tabId)?.webContents
    if (!tab || !wc || wc.isDestroyed()) return []
    const m = byPid.get(wc.getOSProcessId())
    const blocker = tabs.sleepBlocker(tabId)
    return [
      {
        tabId,
        title: tab.customTitle || tab.title || hostOf(shownUrl(tab)) || 'New Tab',
        url: shownUrl(tab),
        favicon: tab.favicon,
        pid: m?.pid ?? 0,
        memoryMB: m ? m.memory.workingSetSize / 1024 : 0,
        cpu: m?.cpu.percentCPUUsage ?? 0,
        visible: blocker === 'visible',
        sleepBlocker: blocker,
        audible: tab.audible
      }
    ]
  })
  return { tabs: list.sort((a, b) => b.memoryMB - a.memoryMB), appMB: metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024 }
}

/** An explicit single-tab unload can override Memory Saver, but never unload a displayed pane. */
export async function unloadTabs(tabId?: string, privateWindow?: number): Promise<number> {
  const pending = []
  for (const id of memoryTabIds(privateWindow)) {
    if (tabId !== undefined && tabId !== id) continue
    const blocker = tabs.sleepBlocker(id)
    if (blocker === 'visible' || (tabId === undefined && blocker)) continue
    pending.push(tabs.sleep(id, tabId !== undefined))
  }
  return (await Promise.all(pending)).filter(Boolean).length
}

const SYSTEM_PANES = {
  localNetwork: 'x-apple.systempreferences:com.apple.preference.security',
  files: 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders',
  clipboard: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Pasteboard',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  bluetooth: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Bluetooth',
  camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  location: 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices',
  notifications: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
  proxy: 'x-apple.systempreferences:com.apple.Network-Settings.extension',
  accessibility: 'x-apple.systempreferences:com.apple.preference.universalaccess',
  passwords: 'x-apple.systempreferences:com.apple.Passwords-Settings.extension'
}

export function openSystem(target: 'proxy' | 'accessibility' | 'passwords' | 'certificates' | 'localNetwork' | 'bluetooth' | 'clipboard' | 'files' | 'screen' | SystemAccessTarget): void | Promise<void> {
  if (process.platform !== 'darwin') return
  if ((target === 'certificates' || target === 'passwords') && app.commandLine.hasSwitch('oa-isolated-test') && app.commandLine.hasSwitch('user-data-dir')) return
  if (target === 'certificates') return void execFile('open', ['-b', 'com.apple.keychainaccess'])
  if (target === 'passwords') return void execFile('open', ['-b', 'com.apple.Passwords'], (err) => err && shell.openExternal(SYSTEM_PANES.passwords))
  if (Object.hasOwn(SYSTEM_PANES, target)) return shell.openExternal(SYSTEM_PANES[target])
}

let restarting = false
let confirmed = false

export function relaunchRequested(): boolean {
  return restarting
}

/** The update prompt already asked, so quitting only stops for unsaved work. */
export function relaunchConfirmed(): boolean {
  return confirmed
}

export function relaunch(asked = false): void {
  if (restarting) return
  restarting = true
  confirmed = asked
  try {
    app.quit()
  } finally {
    restarting = false
    confirmed = false
  }
}
