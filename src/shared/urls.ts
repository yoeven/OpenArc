import type { SearchEngineId } from './types'

export const SEARCH_ENGINES: Record<SearchEngineId, { name: string; url: string; suggest?: string }> = {
  google: {
    name: 'Google',
    url: 'https://www.google.com/search?q=%s',
    suggest: 'https://suggestqueries.google.com/complete/search?client=firefox&q=%s'
  },
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s', suggest: 'https://duckduckgo.com/ac/?type=list&q=%s' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=%s', suggest: 'https://api.bing.com/osjson.aspx?query=%s' },
  kagi: { name: 'Kagi', url: 'https://kagi.com/search?q=%s' },
  ecosia: { name: 'Ecosia', url: 'https://www.ecosia.org/search?q=%s' },
  brave: { name: 'Brave Search', url: 'https://search.brave.com/search?q=%s' },
  perplexity: { name: 'Perplexity', url: 'https://www.perplexity.ai/search?q=%s' }
}

/** Sites that support "tab to search" in the Command Bar. */
export interface SiteShortcut {
  keyword: string
  name: string
  url: string
}

export const SITE_SEARCHES: (SiteShortcut & { domain: string })[] = [
  { keyword: 'youtube', name: 'YouTube', domain: 'youtube.com', url: 'https://www.youtube.com/results?search_query=%s' },
  { keyword: 'github', name: 'GitHub', domain: 'github.com', url: 'https://github.com/search?q=%s' },
  { keyword: 'wikipedia', name: 'Wikipedia', domain: 'wikipedia.org', url: 'https://en.wikipedia.org/w/index.php?search=%s' },
  { keyword: 'maps', name: 'Google Maps', domain: 'maps.google.com', url: 'https://www.google.com/maps/search/%s' },
  { keyword: 'amazon', name: 'Amazon', domain: 'amazon.com', url: 'https://www.amazon.com/s?k=%s' },
  { keyword: 'reddit', name: 'Reddit', domain: 'reddit.com', url: 'https://www.reddit.com/search/?q=%s' },
  { keyword: 'x', name: 'X', domain: 'x.com', url: 'https://x.com/search?q=%s' },
  { keyword: 'npm', name: 'npm', domain: 'npmjs.com', url: 'https://www.npmjs.com/search?q=%s' },
  { keyword: 'mdn', name: 'MDN', domain: 'developer.mozilla.org', url: 'https://developer.mozilla.org/en-US/search?q=%s' }
]

export function siteSearchDomain(site: SiteShortcut): string {
  return SITE_SEARCHES.find(s => s.url === site.url)?.domain ?? hostOf(site.url)
}

const engineShortcuts = new Set(Object.entries(SEARCH_ENGINES).flatMap(([id, engine]) => [id, hostOf(engine.url)]))

export function localSearchShortcut(text: string, shortcuts: SiteShortcut[] = SITE_SEARCHES): boolean {
  const key = text.trim().normalize().toLowerCase()
  return !!key && (key.startsWith('@') || Object.hasOwn(SEARCH_ENGINES, key) || shortcuts.some(site => site.keyword === key))
}

export function siteSearchError(site: SiteShortcut, others: SiteShortcut[]): string | undefined {
  if (!site || typeof site.name !== 'string' || !site.name.trim() || site.name.length > 60 || /[\x00-\x1f]/.test(site.name)) return 'Enter a name of up to 60 characters.'
  if (typeof site.keyword !== 'string' || !/^@?[\p{L}\p{N}_.-]{1,40}$/u.test(site.keyword)) return 'Use a shortcut without spaces, like @docs.'
  const key = site.keyword.normalize().toLowerCase()
  if (engineShortcuts.has(key) || others.some(s => s.keyword.normalize().toLowerCase() === key)) return 'That shortcut is already in use.'
  if (typeof site.url !== 'string' || site.url.length > 2048 || /[\x00-\x20\\]/.test(site.url)) return 'Enter a web address without spaces.'
  const url = URL.parse(site.url)
  if (!url || url.protocol !== 'https:' || url.username || url.password || !/^https:\/\/[^/]+\//i.test(site.url)) return 'Use an HTTPS address without sign-in details.'
  const [before, after, extra] = url.href.split('%s')
  const query = /[?&][^?&=#]+=$/.test(before) && /^(?:[&#]|$)/.test(after)
  const path = !before.includes('?') && before.endsWith('/') && /^(?:[?#]|$)/.test(after)
  if (after === undefined || extra !== undefined || url.hash.includes('%s') || (!query && !path)) {
    return 'Use %s once for the search term, like https://example.com/search?q=%s.'
  }
}

export function cleanSiteSearches(value: unknown): SiteShortcut[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return
  const out: SiteShortcut[] = []
  for (const site of value) {
    if (siteSearchError(site, out)) return
    out.push({ name: site.name.trim(), keyword: site.keyword.normalize().toLowerCase(), url: new URL(site.url).href })
  }
  return out
}

const BROWSER_SCHEME = /^(https?|file|openarc|chrome|chrome-extension|about|data|view-source):|^(arc|edge):\/\//i
const IN_BROWSER = /^(?:about|blob|chrome|chrome-extension|chrome-untrusted|data|devtools|file|filesystem|https?|javascript|openarc|view-source|ws|wss):/i
// Chromium's ExternalProtocolHandler denylist, including single-letter drive schemes.
const BLOCKED_EXTERNAL = /^(?:[a-z]|afp|applescript|disk|disks|hcp|ie\.http|mk|ms-help|nntp|res|shell|vbscript|vnd\.ms\.radio):|^local\+/i

export function isExternalDestination(value: string): boolean {
  return !IN_BROWSER.test(value) && /^[a-z][a-z0-9+.-]*:/i.test(value)
}

export function externalProtocol(value: string): string | undefined {
  if (!isExternalDestination(value) || BLOCKED_EXTERNAL.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return
  const url = URL.parse(value)
  if (url && !url.username && !url.password) return url.protocol.slice(0, -1)
}

/** Host:port and search operators such as site: must not start a native application. */
export function isExternalAddress(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|facetime|facetime-audio|webcal|web\+[a-z]+):)\S/i.test(value) && !BROWSER_SCHEME.test(value) && !!externalProtocol(value)
}

// Only a subdomain can contain an underscore. "my_obj.method" is a search.
const HOSTISH = /^(localhost|(\d{1,3}\.){3}\d{1,3}|([\p{L}\p{N}\p{M}\p{Extended_Pictographic}_-]+\.)*[\p{L}\p{N}\p{M}\p{Extended_Pictographic}-]+\.(?:[\p{L}\p{M}]{2,}|xn--[a-z0-9-]+)\.?)(:\d+)?$/iu
const SINGLE_LABEL_PORT = /^(?=[^:]*[a-z])[a-z0-9_-]+:\d+$/i
// None of these endings is a public suffix, so a bare "node.js" is a search.
const FILE_NAME = /^[^/?#:]+\.(?:[cm]?[jt]s|[jt]sx|jsonc?|html?|s?css|txt|csv|xml|ya?ml|toml|sql|php|cpp|swift|vue|log|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|webp|exe|dll|dmg)$/i
const SIGN_IN = /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^\s/?#:]*:[^\s/?#]+@[^\s/?#@]+(?=[/?#]|$)/i
// Names that never have a public certificate (RFC 6762 appendix G, RFC 6761, RFC 8375).
const LOCAL_HOST = /^(?:[^.]+|(?:\d{1,3}\.){3}\d{1,3})$|\.(?:localhost|local|localdomain|internal|intranet|private|corp|home|lan|test|home\.arpa)\.?$/i
const ABSOLUTE_PATH = /^\/[^/\s]/

export function isRelativeFilePath(input: string): boolean {
  return /^(?:~|\.{1,2})\//.test(input)
}

/** Match IDNA label separators in the authority only. A full-width dot in a path is literal data. */
function inputAuthority(value: string): string {
  const end = value.search(/[/?#]/)
  return (end < 0 ? value : value.slice(0, end)).replace(/[\u3002\uff0e\uff61]/g, '.')
}

export function isLikelyUrl(input: string): boolean {
  const s = input.trim()
  if (isExternalAddress(s) || ABSOLUTE_PATH.test(s) || isRelativeFilePath(s)) return true
  if (BROWSER_SCHEME.test(s) && !/\s/.test(s)) return true
  // Spaces in an explicit path are URL data, including when editing a local development address.
  if (/^(?:view-source:)?(?:file:\/|(?:https?|openarc|chrome(?:-extension)?|arc|edge):\/\/[^\s/?#]+[/?#]|data:(?:[^\s,/]+\/[^,]*|;[^,]*)?,)/i.test(s)) return true
  // A typed name:password@host must never reach a search engine, even if nothing can open it.
  if (SIGN_IN.test(s) && !/^javascript:/i.test(s)) return true
  const authority = inputAuthority(s)
  const host = authority.startsWith('[') ? /^\[[0-9a-f:.]+\](?::\d+)?$/i.test(authority) : !FILE_NAME.test(s) && (HOSTISH.test(authority) || SINGLE_LABEL_PORT.test(authority))
  // An impossible port or IP address could only open a blank page.
  return host && URL.canParse('http://' + authority)
}

/** Clipboard text and suggestions may contain a lone UTF-16 surrogate. Keep valid pairs intact. */
export function encodeInput(value: string): string {
  return encodeURIComponent(value.replace(/[\ud800-\udfff]/gu, '\ufffd'))
}

export function searchUrl(query: string, engine: SearchEngineId): string {
  return SEARCH_ENGINES[engine].url.replace('%s', encodeInput(query))
}

/** Turns Command Bar input into a URL to load. */
export function normalizeInput(input: string, engine: SearchEngineId): string {
  const s = input.trim()
  if (!s) return 'about:blank'
  if (ABSOLUTE_PATH.test(s)) return 'file://' + s.split('/').map(encodeInput).join('/')
  if (isLikelyUrl(s)) {
    if (/^file:\//i.test(s)) return URL.parse(s)?.href ?? s
    if (BROWSER_SCHEME.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || isExternalAddress(s) || isRelativeFilePath(s)) return s
    const authority = inputAuthority(s)
    const host = authority.slice(authority.lastIndexOf('@') + 1)
    const port = /:(\d+)$/.exec(host)
    const http = port ? Number(port[1]) !== 443
      : host.startsWith('[') ? /^\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]{1,4})\]$/i.test(URL.parse('http://' + host)?.hostname ?? '')
      : LOCAL_HOST.test(host)
    return `${http ? 'http' : 'https'}://${s}`
  }
  return searchUrl(s, engine)
}

/** chrome:// pages Electron renders itself. */
export const NATIVE_CHROME_PAGES = [
  'gpu',
  'process-internals',
  'media-internals',
  'webrtc-internals',
  'accessibility',
  'serviceworker-internals',
  'indexeddb-internals',
  'quota-internals',
  'histograms',
  'tracing',
  'blob-internals',
  'ukm'
]

/** chrome:// pages Electron doesn't ship, replaced by OpenArc pages. */
export const MAPPED_CHROME_PAGES: Record<string, string> = {
  settings: 'openarc://browser-settings',
  extensions: 'openarc://extensions',
  history: 'openarc://history',
  downloads: 'openarc://library/downloads',
  bookmarks: 'openarc://library',
  version: 'openarc://browser-settings/about',
  about: 'openarc://browser-settings/about',
  newtab: 'about:blank',
  'chrome-urls': 'openarc://chrome-urls'
}

/** Canonical Chrome paths where a settings section has a different name. */
const CHROME_SETTINGS_PATHS: Record<string, string> = {
  'privacy/security': 'security',
  'privacy/clear': 'clearBrowserData',
  'privacy/cookies': 'cookies',
  'privacy/content': 'content',
  'privacy/content/siteData': 'content/siteData',
  'privacy/content/handlers': 'handlers',
  'privacy/content/bluetooth': 'content/bluetoothDevices',
  'privacy/content/usb': 'content/usbDevices',
  'privacy/content/hid': 'content/hidDevices',
  'privacy/content/serial': 'content/serialPorts',
  'search/searchEngines': 'searchEngines'
}

/** chrome://settings subpages (lowercased) to openarc://browser-settings sections. */
const SETTINGS_SECTIONS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(CHROME_SETTINGS_PATHS).map(([section, path]) => [path.toLowerCase(), section])),
  privacy: 'privacy',
  sitedata: 'privacy/content/all',
  'content/handlers': 'privacy/content/handlers',
  'content/all': 'privacy/content/all',
  'content/cookies': 'privacy/cookies',
  'content/javascript': 'privacy/content/javascript',
  'content/images': 'privacy/content/images',
  thirdpartycookies: 'privacy/cookies',
  'content/pdfdocuments': 'privacy/content/pdfDocuments',
  performance: 'performance',
  efficiency: 'performance',
  appearance: 'appearance',
  fonts: 'appearance',
  search: 'search',
  defaultbrowser: 'defaultBrowser',
  onstartup: 'onStartup',
  languages: 'languages',
  downloads: 'downloads',
  system: 'system',
  reset: 'reset',
  resetprofilesettings: 'reset',
  help: 'about'
}

const CHROME_URL = /^(?:chrome|arc|edge):\/\/([^/?#]*)\/?([^?#]*)(\?[^#]*)?/i
const SITE_DETAILS = 'openarc://browser-settings/privacy/content/site/'

/** Permissions belong to an exact origin, including its scheme and any non-default port. */
export function siteSettingsOrigin(value: string): string | null {
  // Reject ambiguous authorities before URL parsing can repair them or silently discard empty userinfo.
  const authority = /^https?:\/\/([^/?#\\]+)(?=[/?#]|$)/i.exec(value)?.[1]
  if (!authority || /[@*%\s\u0000-\u001f\u007f]/.test(authority) || authority.endsWith(':')) return null
  const url = URL.parse(value)
  if (!url || url.username || url.password || !/^(?:\[[0-9a-f:]+\]|[\w-]+(?:\.[\w-]+)*\.?)$/i.test(url.hostname)) return null
  return url.origin
}

export function siteSettingsUrl(value: string): string | null {
  const origin = siteSettingsOrigin(value)
  return origin ? SITE_DETAILS + encodeURIComponent(origin) : null
}

/** Maps chrome:// (and arc://, edge://) URLs Electron can't render to their OpenArc equivalents. */
export function internalUrlFor(url: string): string {
  const m = CHROME_URL.exec(url)
  if (!m) return url
  const host = m[1].toLowerCase()
  if (NATIVE_CHROME_PAGES.includes(host)) return url.replace(/^[a-z]+:/i, 'chrome:')
  if (host === 'settings') {
    const path = m[2].replace(/\/+$/, '')
    // Unmapped paths pass through: the settings page resolves Chrome's names (autofill, content/location, …) itself.
    const key = path.toLowerCase()
    const params = new URLSearchParams(m[3] ?? '')
    if (key === 'content/sitedetails') {
      const sites = params.getAll('site')
      return (sites.length === 1 && siteSettingsUrl(sites[0])) || 'openarc://browser-settings/privacy/content/all'
    }
    const section = Object.hasOwn(SETTINGS_SECTIONS, key) ? SETTINGS_SECTIONS[key] : path
    const search = params.get('search')
    return `openarc://browser-settings${section ? `/${section}` : ''}${search ? `?search=${encodeURIComponent(search)}` : ''}`
  }
  return Object.hasOwn(MAPPED_CHROME_PAGES, host) ? MAPPED_CHROME_PAGES[host] : `openarc://chrome-urls?from=${encodeInput(url)}`
}

/** The other way round: how an OpenArc page is named to an extension, which knows Chrome's pages only. */
export function chromeUrlFor(url: string): string {
  if (!url || url === 'about:blank') return 'chrome://newtab/'
  if (!url.startsWith('openarc://')) return url
  if (url.startsWith(SITE_DETAILS)) {
    const encoded = url.slice(SITE_DETAILS.length).split(/[?#]/, 1)[0]
    if (/^https?%3a/i.test(encoded)) {
      try {
        const origin = decodeURIComponent(encoded)
        if (siteSettingsOrigin(origin) === origin) return 'chrome://settings/content/siteDetails?site=' + encodeURIComponent(origin)
      } catch {
        // Invalid escaping must not expose an untrusted site parameter to extensions.
      }
    }
    // Domain groups have no single origin to send as a siteDetails parameter.
    return 'chrome://settings/content/all'
  }
  const section = /^openarc:\/\/browser-settings\/([^?#]+?)\/?([?#].*)?$/.exec(url)
  if (section) {
    const [, path, suffix = ''] = section
    if (Object.hasOwn(CHROME_SETTINGS_PATHS, path)) return 'chrome://settings/' + CHROME_SETTINGS_PATHS[path] + suffix
    if (/^privacy\/content\/site(?:details)?$/i.test(path)) return 'chrome://settings/content/all'
    if (/^privacy\/content\/[a-z]+$/i.test(path)) return 'chrome://settings/' + path.slice('privacy/'.length) + suffix
  }
  const exact = Object.entries(MAPPED_CHROME_PAGES).find(([, mapped]) => mapped === url)
  if (exact) return `chrome://${exact[0]}/`
  if (url.startsWith('openarc://browser-settings')) return `chrome://settings${url.slice('openarc://browser-settings'.length)}`
  return url
}

export function isSignInUrl(url: string): boolean {
  return url.startsWith('https://accounts.google.com/')
}

/**
 * Google signs in Electron apps that say so, but rejects ("This browser or app may not be secure") a Chrome
 * user agent whose platform checks an embedded runtime can't pass. Its sign-in pages get the Electron token back.
 */
export function signInUserAgent(chromeUserAgent: string, electronVersion: string): string {
  return chromeUserAgent.replace(' Safari/', ` Electron/${electronVersion} Safari/`)
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** Keep an explicitly typed www. prefix during address matching. */
export function hostPortOf(url: string, keepWWW = false): string {
  try {
    const host = new URL(url).host
    return keepWWW ? host : host.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** Plain ASCII words and domain fragments use the literal search path. */
export function needsAddressDecoding(term: string): boolean {
  return /[^\w.~%-]/.test(term)
}

/** Search text only. Decode once, after distinguishing form spaces from escaped plus signs. */
export function addressSearchText(url: string): string {
  const readable = url.includes('+') ? url.replace(/^([^?#]*\?)([^#]*)/, (_, prefix, query) => prefix + query.replace(/\+/g, ' ')) : url
  if (!readable.includes('%')) return readable
  try {
    return decodeURIComponent(readable)
  } catch {
    // Decode escape runs tolerantly so one malformed byte cannot hide adjacent search terms.
    return readable.replace(/(?:%[\da-f]{2})+/gi, run => new URLSearchParams('q=' + run).get('q')!)
  }
}

/** Remove only the userinfo of a saved address. Preserve literal path, query and fragment text. */
export function pageLink(raw: string): string {
  if (!raw.includes('@')) return raw
  const clean = raw.replace(/^((?:view-source:)?https?:\/\/)[^/?#\\]+@/i, '$1')
  if (clean !== raw) return clean
  // Other schemes and noncanonical separators still follow the browser's URL parser.
  const prefix = /^view-source:/i.exec(raw)?.[0] ?? ''
  const url = URL.parse(raw.slice(prefix.length))
  if (!url || (!url.username && !url.password)) return raw
  url.username = ''
  url.password = ''
  return prefix + url.href
}

/** Existing page addresses only. An in-progress edit must stay exactly as entered. */
export function addressText(url: string, mode: 'full' | 'dev' | 'suggestion' = 'full'): string {
  if (mode === 'full') return url === 'about:blank' ? '' : pageLink(url)
  const address = pageLink(url).replace(/^(https?:\/\/[^/?#]+)\/$/i, '$1')
  return mode === 'dev' ? address : address.replace(/^https?:\/\/(www\.)?/i, '')
}

/** Arc-style compact URL for Command Bar subtitles: strips scheme/www and middle-truncates long paths. */
export function compactUrl(url: string, maxPath = 28): string {
  try {
    const u = new URL(url)
    if (u.protocol === 'openarc:') return `openarc://${u.host}${u.pathname === '/' ? '' : u.pathname}`
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return pageLink(url)
    const host = u.host.replace(/^www\./, '')
    const path = `${u.pathname === '/' ? '' : u.pathname}${u.search}`
    if (!path) return host
    if (path.length <= maxPath) return `${host}${path}`
    const head = Math.max(3, Math.floor(maxPath * 0.25))
    const tail = Math.max(8, maxPath - head - 1)
    return `${host}${path.slice(0, head)}…${path.slice(-tail)}`
  } catch {
    return pageLink(url)
  }
}

/** What a tab may claim to show. Never a requested site while another page can still write into the document. */
export function shownUrl(tab: { url: string; uncommitted?: boolean }): string {
  return tab.uncommitted ? 'about:blank' : tab.url
}

export function displayUrl(url: string): string {
  if (!url || url === 'about:blank') return ''
  try {
    const u = new URL(url)
    if (u.protocol === 'openarc:') return `openarc://${u.hostname}`
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname.replace(/^www\./, '')
    return pageLink(url)
  } catch {
    return pageLink(url)
  }
}

/** The site a window title or notice speaks for. A long host loses its start: its end is the domain someone registered. */
export function siteName(url: string, room: number): string {
  const host = displayUrl(url.startsWith('blob:') ? URL.parse(url)?.origin ?? '' : url)
  return host.length > room ? '…' + host.slice(1 - room) : host
}

/** Arc's per-site Developer Mode: on for localhost by default, and for any site toggled on in Site Controls. */
export function isDevModeSite(url: string, settings: { developerModeOnLocalhost: boolean; devModeSites?: string[]; localDevModeOverrides?: Record<string, boolean> }, overrides?: Record<string, boolean>): boolean {
  const u = URL.parse(url)
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false
  const host = u.hostname
  if (overrides && Object.hasOwn(overrides, host)) return overrides[host]
  if (isLocalDevHost(host)) return settings.localDevModeOverrides?.[host] ?? settings.developerModeOnLocalhost
  return !!settings.devModeSites?.includes(host)
}

export function isLocalDevHost(host: string): boolean {
  return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(host) || host.endsWith('.localhost')
}
