import { app, screen, webContents, WebContentsView, type Display, type WebContents } from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs, readdirSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { cookieBlockingAtLaunch, cookiePreferenceListeners, permissionBlockedByDefault, setSessionOverrides, type SessionOverrides } from '../browserSettings'
import { refreshSiteControls, refreshSiteSound, siteSound, siteContentSetting, broadcastPermissionStates, contentOwner, contentSettingResolvers, getSitePermissions, pickScreenSource, restorePreconnectBlocked, type ContentSetting } from '../profiles'
import { pushNetworkReady } from '../pushNetwork'
import { requestHub } from '../requestHub'
import { setContentRules } from '../siteContent'
import { store } from '../store'
import { tabs } from '../tabs'
import { windows } from '../windows'
import { patternTest, wasInvoked, type ApiEvent, type ExtApi } from './core'
import type { TabsApi } from './tabs'

/**
 * The browser settings an extension may take control of (chrome.privacy, chrome.proxy, chrome.fontSettings,
 * chrome.contentSettings, chrome.accessibilityFeatures), and the machine it runs on (chrome.system.*, chrome.tts,
 * chrome.tabCapture, chrome.desktopCapture, chrome.pageCapture, chrome.instanceID).
 *
 * A setting for a feature OpenArc does not have says so: it is off, an extension may hold it off (and is then in
 * control of it, as in Chrome), and one that tries to turn it on is told why it cannot. An extension is never told a
 * protection is on when it is not.
 */

type Json = Record<string, unknown>
type Level = 'not_controllable' | 'controlled_by_other_extensions' | 'controllable_by_this_extension' | 'controlled_by_this_extension'

interface Pref {
  /** The value while no extension controls it. */
  base(): unknown
  /** Chrome has the feature and OpenArc does not: the setting answers `not_controllable`, and `set` is refused with this. */
  absent?: string
  /** Chrome's own rule for a value no extension may set (Privacy Sandbox): the setting stays controllable. */
  refusesOn?: string
  /** Throws for a value Chrome would refuse. */
  check?(value: unknown): void
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const boolean = (value: unknown): void => {
  if (typeof value !== 'boolean') throw new Error(`Invalid type: expected boolean, found ${typeof value}.`)
}
const pixels = (value: unknown): void => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 500) throw new Error('Invalid pixelSize.')
}
const lacks = (what: string): string => `OpenArc has no ${what}, so there is nothing for an extension to turn on.`
/** Chrome's own rule, and its wording. */
const SANDBOX = 'Extensions aren’t allowed to enable Privacy Sandbox APIs.'
const AUTOFILL_TYPES = ['contact_info', 'payments', 'identity_docs', 'travel', 'all']
const ANIMATION = { allowed: 'animate', once: 'animateOnce', none: 'noAnimation' } as const

// ---------------------------------------------------------------------------
// chrome.proxy values
// ---------------------------------------------------------------------------

const PROXY_PORTS: Record<string, number> = { http: 80, https: 443, quic: 443, socks4: 1080, socks5: 1080 }

function proxyServer(server: unknown, field: string): string {
  const s = (server ?? {}) as { scheme?: string; host?: unknown; port?: unknown }
  const scheme = s.scheme ?? 'http'
  if (!(scheme in PROXY_PORTS)) throw new Error(`Invalid 'rules.${field}.scheme'.`)
  if (typeof s.host !== 'string' || !s.host || /[\s/]/.test(s.host)) throw new Error(`Invalid 'rules.${field}.host' entry '${String(s.host ?? '')}'. Hostnames must be encoded in punycode.`)
  const port = s.port ?? PROXY_PORTS[scheme]
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid 'rules.${field}.port'.`)
  const host = s.host.includes(':') && !s.host.startsWith('[') ? `[${s.host}]` : s.host
  return `${scheme}://${host}:${port}`
}

/** Chrome's ProxyConfig as Electron's. Throws Chrome's errors for one that is not valid. */
function proxyConfig(value: unknown): Electron.ProxyConfig {
  const v = (value ?? {}) as { mode?: string; rules?: Json; pacScript?: { url?: unknown; data?: unknown } }
  switch (v.mode) {
    case 'direct':
    case 'auto_detect':
    case 'system':
      return { mode: v.mode }
    case 'pac_script': {
      const pac = v.pacScript ?? {}
      if (typeof pac.url === 'string' && typeof pac.data === 'string') throw new Error("Proxy mode 'pac_script' requires a 'pacScript' field with either a 'url' field or a 'data' field, not both.")
      if (typeof pac.url === 'string' && pac.url) return { mode: 'pac_script', pacScript: pac.url }
      if (typeof pac.data === 'string') return { mode: 'pac_script', pacScript: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac.data).toString('base64')}` }
      throw new Error("Proxy mode 'pac_script' requires a 'pacScript' field with either a 'url' field or a 'data' field.")
    }
    case 'fixed_servers': {
      const rules = v.rules
      if (!rules || typeof rules !== 'object') throw new Error("Proxy mode 'fixed_servers' requires a 'rules' field.")
      const perScheme: [string, string][] = [['proxyForHttp', 'http'], ['proxyForHttps', 'https'], ['proxyForFtp', 'ftp'], ['fallbackProxy', 'socks']]
      let proxyRules: string
      if (rules.singleProxy) {
        const clash = perScheme.find(([field]) => rules[field])
        if (clash) throw new Error(`Proxy rule for ${clash[0]} and singleProxy cannot be set at the same time.`)
        proxyRules = proxyServer(rules.singleProxy, 'singleProxy')
      } else {
        const parts = perScheme.filter(([field]) => rules[field]).map(([field, scheme]) => `${scheme}=${proxyServer(rules[field], field)}`)
        if (!parts.length) throw new Error("Proxy mode 'fixed_servers' requires a 'rules' field with at least one proxy.")
        proxyRules = parts.join(';')
      }
      const bypass = rules.bypassList
      if (bypass !== undefined && (!Array.isArray(bypass) || bypass.some((b) => typeof b !== 'string'))) throw new Error("Invalid 'rules.bypassList'.")
      return { mode: 'fixed_servers', proxyRules, ...(bypass?.length ? { proxyBypassRules: (bypass as string[]).join(',') } : {}) }
    }
    default:
      throw new Error(`Invalid proxy mode '${String(v.mode)}'.`)
  }
}

/** The user's own proxy setting, as chrome.proxy describes one. */
function userProxy(): Json {
  const { mode, server } = store.state.settings.proxy
  if (mode === 'direct') return { mode: 'direct' }
  const m = mode === 'manual' ? /^(?:(https?|socks[45]|quic):\/\/)?(\[[^\]]+\]|[^:/\s]+)(?::(\d+))?$/.exec(server.trim()) : null
  if (!m) return { mode: 'system' }
  const scheme = m[1] ?? 'http'
  return { mode: 'fixed_servers', rules: { singleProxy: { scheme, host: m[2], port: Number(m[3] ?? PROXY_PORTS[scheme]) } } }
}

// ---------------------------------------------------------------------------
// Settings with a value and a level of control
// ---------------------------------------------------------------------------

const off = (what: string): Pref => ({ base: () => false, absent: lacks(what), check: boolean })
/** Chromium's Privacy Sandbox is not switched on in OpenArc; as in Chrome, no extension may switch it on. */
const sandbox: Pref = { base: () => false, refusesOn: SANDBOX, check: boolean }

const GENERIC_FAMILIES = ['standard', 'sansserif', 'serif', 'fixed', 'cursive', 'fantasy', 'math']
/** Chromium's defaults on macOS. */
const DEFAULT_FONTS: Record<string, string> = { standard: 'Times', serif: 'Times', sansserif: 'Helvetica', fixed: 'Menlo', cursive: 'Apple Chancery', fantasy: 'Papyrus', math: 'STIX Two Math' }
const THIRD_PARTY_COOKIES = 'privacy.websites.thirdPartyCookiesAllowed'
const DO_NOT_TRACK = 'privacy.websites.doNotTrackEnabled'
const COOKIE_PREFERENCES = [THIRD_PARTY_COOKIES, DO_NOT_TRACK]

const PREFS: Record<string, Pref> = {
  'privacy.network.networkPredictionEnabled': { base: () => true, check: boolean },
  'privacy.network.webRTCIPHandlingPolicy': {
    base: () => 'default',
    check: (value) => {
      if (!['default', 'default_public_and_private_interfaces', 'default_public_interface_only', 'disable_non_proxied_udp'].includes(value as string)) throw new Error('Invalid value for webRTCIPHandlingPolicy.')
    }
  },
  'privacy.services.alternateErrorPagesEnabled': off('error page suggestion service'),
  'privacy.services.autofillAddressEnabled': { base: () => store.state.settings.autofillAddresses, check: boolean },
  'privacy.services.autofillCreditCardEnabled': { base: () => store.state.settings.autofillCards, check: boolean },
  // Chrome's older switch for both kinds.
  'privacy.services.autofillEnabled': { base: () => store.state.settings.autofillAddresses || store.state.settings.autofillCards, check: boolean },
  // Rules that keep kinds of autofill off the pages a pattern matches.
  'privacy.services.autofillSettings': {
    base: () => [],
    check: (value) => {
      const rule = (r: unknown): boolean => {
        const { urlPattern, blockedTypes } = (r ?? {}) as { urlPattern?: unknown; blockedTypes?: unknown }
        return !!r && typeof r === 'object' && !Array.isArray(r) && (urlPattern === undefined || typeof urlPattern === 'string') && (blockedTypes === undefined || (Array.isArray(blockedTypes) && blockedTypes.every((t) => AUTOFILL_TYPES.includes(t))))
      }
      if (!Array.isArray(value) || !value.every(rule)) throw new Error('Invalid autofillSettings.')
    }
  },
  'privacy.services.passwordSavingEnabled': off('password manager'),
  'privacy.services.safeBrowsingEnabled': off('Safe Browsing'),
  'privacy.services.safeBrowsingExtendedReportingEnabled': off('Safe Browsing'),
  'privacy.services.searchSuggestEnabled': { base: () => store.state.settings.searchSuggestions, check: boolean },
  'privacy.services.spellingServiceEnabled': off('online spelling service'),
  'privacy.services.translationServiceEnabled': { base: () => store.state.settings.translateEnabled, check: boolean },
  [THIRD_PARTY_COOKIES]: { base: () => store.state.settings.thirdPartyCookies !== 'filter', check: boolean },
  'privacy.websites.hyperlinkAuditingEnabled': { base: () => true, check: boolean },
  'privacy.websites.referrersEnabled': { base: () => true, check: boolean },
  [DO_NOT_TRACK]: { base: () => false, check: boolean },
  'privacy.websites.topicsEnabled': sandbox,
  'privacy.websites.fledgeEnabled': sandbox,
  'privacy.websites.adMeasurementEnabled': sandbox,
  'privacy.websites.relatedWebsiteSetsEnabled': sandbox,
  'proxy.settings': { base: userProxy, check: (value) => void proxyConfig(value) },
  'accessibilityFeatures.animationPolicy': {
    base: () => 'allowed',
    check: (value) => {
      if (typeof value !== 'string' || !(value in ANIMATION)) throw new Error('Invalid animationPolicy.')
    }
  },
  'fontSettings.defaultFontSize': { base: () => store.state.settings.fontSize, check: pixels },
  'fontSettings.defaultFixedFontSize': { base: () => 13, check: pixels },
  'fontSettings.minimumFontSize': { base: () => 0, check: pixels }
}
const FONT_PREF = /^fontSettings\.font\.([A-Za-z]{4})\.([a-z]+)$/

function cookieOverrideBlocked(name: string): boolean {
  return name === THIRD_PARTY_COOKIES && (cookieBlockingAtLaunch() || store.state.settings.thirdPartyCookies === 'block')
}

function prefOf(name: string): Pref | undefined {
  if (cookieOverrideBlocked(name)) return { base: () => false, check: boolean, absent: 'Third-party cookies are blocked in OpenArc.' }
  if (PREFS[name]) return PREFS[name]
  const font = FONT_PREF.exec(name)
  if (!font || !GENERIC_FAMILIES.includes(font[2])) return undefined
  return {
    base: () => (font[1] === 'Zyyy' ? DEFAULT_FONTS[font[2]] : ''),
    check: (value) => {
      if (typeof value !== 'string') throw new Error('Invalid fontId.')
    }
  }
}

// ---------------------------------------------------------------------------
// chrome.contentSettings
// ---------------------------------------------------------------------------

interface ContentRule {
  primary: string
  secondary?: string
  setting: ContentSetting
}
interface ContentType {
  values: string[]
  /** The setting while no extension has a rule for the site. */
  base(origin: string, ses: Electron.Session): string
  /** Chrome keeps these for old extensions: `set` does nothing. */
  retired?: boolean
  /** OpenArc has nothing that would follow the setting. */
  fixed?: string
}

/** What the user chose for a permission on a site, then OpenArc's default for it. */
const permissionSetting = (key: string) => (origin: string, ses: Electron.Session): string => {
  const saved = getSitePermissions(origin, ses)
  const legacy = key === 'camera' || key === 'microphone' ? saved['camera+microphone'] : undefined
  return saved[key] ?? legacy ?? (permissionBlockedByDefault(key, ses) ? 'block' : 'ask')
}
const ASKED = ['allow', 'block', 'ask']
const CONTENT: Record<string, ContentType> = {
  javascript: { values: ['allow', 'block'], base: (origin, ses) => siteContentSetting(ses, origin, 'javascript') },
  images: { values: ['allow', 'block'], base: (origin, ses) => siteContentSetting(ses, origin, 'images') },
  cookies: { values: ['allow', 'block', 'session_only'], base: () => 'allow' },
  popups: { values: ['allow', 'block'], base: (origin, ses) => getSitePermissions(origin, ses).popups ?? ((contentOwner(ses)?.allowPopups ?? store.state.settings.allowPopups) ? 'allow' : 'block') },
  location: { values: ASKED, base: permissionSetting('geolocation') },
  notifications: { values: ASKED, base: permissionSetting('notifications') },
  camera: { values: ASKED, base: permissionSetting('camera') },
  microphone: { values: ASKED, base: permissionSetting('microphone') },
  clipboard: { values: ASKED, base: permissionSetting('clipboard-read') },
  automaticDownloads: { values: ASKED, base: permissionSetting('automaticDownloads') },
  autoVerify: { values: ['allow', 'block'], base: () => 'block', fixed: 'OpenArc has no Private State Tokens, so this setting has nothing to change.' },
  sound: { values: ['allow', 'block'], base: (origin, ses) => siteSound(ses, origin, false).blocked ? 'block' : 'allow' },
  fullscreen: { values: ['allow'], base: () => 'allow', retired: true },
  mouselock: { values: ['allow'], base: () => 'allow', retired: true },
  plugins: { values: ['block'], base: () => 'block', retired: true },
  unsandboxedPlugins: { values: ['block'], base: () => 'block', retired: true }
}

/** A content setting pattern covers a site, never a path. */
const sitePattern = (pattern: string): string => (pattern === '<all_urls>' ? pattern : pattern.replace(/^([^:]+:\/\/[^/]*)\/.*$/, '$1/*'))
const wildcard = (pattern: string): boolean => pattern === '<all_urls>' || pattern === '*://*/*' || pattern === '*://*:*/*'

function invalidMediaRule(type: string, rule: ContentRule): string | undefined {
  if (type !== 'camera' && type !== 'microphone') return
  if (rule.secondary && !wildcard(rule.secondary) && rule.secondary !== rule.primary) return 'Embedded patterns are not supported for this setting.'
  if (rule.setting === 'allow' && wildcard(rule.primary)) return `'allow' is not supported as the default setting of ${type}.`
}

const specificity = (pattern: string): number => {
  if (wildcard(pattern)) return 0
  const host = /^[^:]+:\/\/([^/]*)/.exec(pattern)?.[1] ?? '*'
  return host === '*' || host === '' ? 0 : host.startsWith('*.') ? host.length : 1000 + host.length
}

// ---------------------------------------------------------------------------
// Speech: one hidden page speaks for every profile, as Chrome has one speech queue
// ---------------------------------------------------------------------------

const SPEECH_PAGE = `(() => {
  const queue = []
  let wake = null
  const push = (item) => {
    queue.push(item)
    if (wake) { const give = wake; wake = null; give() }
  }
  const voices = () => speechSynthesis.getVoices().map((v) => ({ name: v.name, lang: v.lang, local: v.localService }))
  window.oaNext = () => new Promise((resolve) => {
    const give = () => resolve(queue.splice(0))
    if (queue.length) give()
    else wake = give
  })
  window.oaVoices = () => new Promise((resolve) => {
    if (voices().length) return resolve(voices())
    const done = () => {
      clearTimeout(timer)
      speechSynthesis.removeEventListener('voiceschanged', done)
      resolve(voices())
    }
    const timer = setTimeout(done, 2500)
    speechSynthesis.addEventListener('voiceschanged', done)
  })
  speechSynthesis.addEventListener('voiceschanged', () => push({ voices: true }))
  window.oaSpeak = (id, text, o) => {
    const u = new SpeechSynthesisUtterance(text)
    const all = speechSynthesis.getVoices()
    const voice = (o.voiceName && all.find((v) => v.name === o.voiceName)) || (o.lang && (all.find((v) => v.lang === o.lang) || all.find((v) => v.lang.split('-')[0] === o.lang.split('-')[0])))
    if (voice) u.voice = voice
    if (o.lang) u.lang = o.lang
    u.rate = o.rate
    u.pitch = o.pitch
    u.volume = o.volume
    const tell = (type, e, extra) => push({ id, event: Object.assign({ type, charIndex: (e && e.charIndex) || 0 }, extra || {}) })
    u.onstart = (e) => tell('start', e)
    u.onend = (e) => tell('end', e, { charIndex: text.length })
    u.onerror = (e) => (e.error === 'interrupted' ? tell('interrupted', e) : e.error === 'canceled' ? tell('cancelled', e) : tell('error', e, { errorMessage: String(e.error) }))
    u.onboundary = (e) => tell(e.name === 'sentence' ? 'sentence' : 'word', e, e.charLength ? { length: e.charLength } : {})
    u.onmark = (e) => tell('marker', e)
    u.onpause = (e) => tell('pause', e)
    u.onresume = (e) => tell('resume', e)
    speechSynthesis.speak(u)
  }
  window.oaStop = () => speechSynthesis.cancel()
  window.oaPause = () => speechSynthesis.pause()
  window.oaResume = () => speechSynthesis.resume()
})()`

const SPEECH_EVENTS = ['start', 'end', 'word', 'sentence', 'marker', 'interrupted', 'cancelled', 'error', 'pause', 'resume']
const FINAL_EVENTS = ['end', 'interrupted', 'cancelled', 'error']

interface Utterance {
  id: number
  /** The caller's name for it: its events are sent back under this. */
  key: string
  extensionId: string
  api: ExtApi
  text: string
  options: Json
  /** The extension whose speech engine speaks it; the system's voices otherwise. */
  engine?: string
  engineApi?: ExtApi
}

const speech = {
  page: null as Promise<WebContents> | null,
  view: null as WebContentsView | null,
  queue: [] as Utterance[],
  current: null as Utterance | null,
  count: 0,
  apis: new Set<ExtApi>()
}

function speechPage(): Promise<WebContents> {
  return (speech.page ??= (async () => {
    const view = new WebContentsView({ webPreferences: { partition: 'openarc-speech', sandbox: true, contextIsolation: true, autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false } })
    speech.view = view
    const wc: WebContents = view.webContents
    const lost = (): void => {
      if (speech.view !== view) return
      speech.view = null
      speech.page = null
      const cut = speech.current
      if (cut?.engine) return
      speech.current = null
      if (cut) tellSpeaker(cut, { type: 'error', charIndex: 0, errorMessage: 'The speech service stopped.' })
      nextUtterance()
    }
    wc.on('render-process-gone', lost)
    wc.once('destroyed', lost)
    await wc.loadURL('about:blank')
    await wc.executeJavaScript(SPEECH_PAGE)
    void (async () => {
      while (speech.view === view && !wc.isDestroyed()) {
        let items: { id?: number; event?: Json; voices?: boolean }[]
        try {
          items = await wc.executeJavaScript('oaNext()')
        } catch {
          return
        }
        for (const item of items) {
          if (item.voices) for (const api of speech.apis) api.send(undefined, 'tts.onVoicesChanged')
          else if (item.event && speech.current && !speech.current.engine && speech.current.id === item.id) speechEvent(speech.current, item.event)
        }
      }
    })()
    return wc
  })())
}

const inSpeechPage = (code: string): void =>
  void speechPage()
    .then((wc) => wc.executeJavaScript(code))
    .catch((err: Error) => console.warn(`Speech: ${err.message}`))

function tellSpeaker(u: Utterance, event: Json): void {
  u.api.send(u.extensionId, 'tts.onEvent', u.key, event)
}

function speechEvent(u: Utterance, event: Json): void {
  tellSpeaker(u, event)
  if (!FINAL_EVENTS.includes(event.type as string) || speech.current !== u) return
  speech.current = null
  nextUtterance()
}

function nextUtterance(): void {
  if (speech.current || !speech.queue.length) return
  const u = (speech.current = speech.queue.shift()!)
  if (u.engine) {
    if (u.engineApi?.extension(u.engine)) u.engineApi.send(u.engine, 'ttsEngine.onSpeak', u.id, u.text, u.options)
    else speechEvent(u, { type: 'error', charIndex: 0, errorMessage: 'The speech engine is gone.' })
    return
  }
  const { voiceName, lang, rate = 1, pitch = 1, volume = 1 } = u.options
  speechPage()
    .then((wc) => {
      if (speech.current === u) return wc.executeJavaScript(`oaSpeak(${u.id}, ${JSON.stringify(u.text)}, ${JSON.stringify({ voiceName, lang, rate, pitch, volume })})`)
    })
    .catch((err: Error) => speech.current === u && speechEvent(u, { type: 'error', charIndex: 0, errorMessage: err.message }))
}

// The queue spans profiles. Retire only the departing caller's work or a lost engine's requests.
function retireSpeech(api: ExtApi, id?: string): void {
  const callerGone = (u: Utterance): boolean => u.api === api && (!id || u.extensionId === id)
  const engineGone = (u: Utterance): boolean => u.engineApi === api && (!id || u.engine === id)
  const error = { type: 'error', charIndex: 0, errorMessage: 'The speech engine is gone.' }
  speech.queue = speech.queue.filter(u => {
    if (callerGone(u)) return false
    if (!engineGone(u)) return true
    tellSpeaker(u, error)
    return false
  })
  const active = speech.current
  if (!active) return
  if (callerGone(active)) {
    speech.current = null
    if (active.engine && !engineGone(active)) active.engineApi?.send(active.engine, 'ttsEngine.onStop')
    else if (!active.engine && speech.view) inSpeechPage('oaStop()')
    nextUtterance()
  } else if (engineGone(active)) speechEvent(active, error)
}

/** Chrome's tts.stop: what is being spoken is interrupted, what waits is cancelled. */
function stopSpeaking(): void {
  const waiting = speech.queue.splice(0)
  const cut = speech.current
  speech.current = null
  if (cut) {
    if (cut.engine) cut.engineApi?.send(cut.engine, 'ttsEngine.onStop')
    else if (speech.view) inSpeechPage('oaStop()')
    tellSpeaker(cut, { type: 'interrupted', charIndex: 0 })
  }
  for (const u of waiting) tellSpeaker(u, { type: 'cancelled', charIndex: 0 })
}

// ---------------------------------------------------------------------------
// Fonts and disks of this Mac
// ---------------------------------------------------------------------------

let fontList: Promise<{ fontId: string; displayName: string }[]> | null = null
/** The font families macOS has, as AppKit lists them (what Chrome's font list is made from). */
function systemFonts(): Promise<{ fontId: string; displayName: string }[]> {
  return (fontList ??= new Promise((resolve) => {
    if (process.platform !== 'darwin') return resolve([])
    const script = 'ObjC.import("AppKit"); JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies))'
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      let names: string[] = []
      try {
        if (!err) names = JSON.parse(out)
      } catch {
        // Listed as none.
      }
      if (!names.length) fontList = null
      resolve(names.filter((n) => typeof n === 'string' && !n.startsWith('.')).sort((a, b) => a.localeCompare(b)).map((n) => ({ fontId: n, displayName: n })))
    })
  }))
}

interface Volume {
  id: string
  path: string
  name: string
  type: 'fixed' | 'removable' | 'unknown'
}
const volumeTypes = new Map<string, Promise<Volume['type']>>()
const volumeId = (path: string): string => createHash('sha1').update(path).digest('hex').slice(0, 32).toUpperCase()

function volumeType(path: string): Promise<Volume['type']> {
  let type = volumeTypes.get(path)
  if (!type) {
    type = new Promise((resolve) => {
      execFile('/usr/sbin/diskutil', ['info', '-plist', path], { timeout: 5000 }, (err, out) => {
        if (err) return resolve('unknown')
        const flag = (key: string): boolean | undefined => {
          const m = new RegExp(`<key>${key}</key>\\s*<(true|false)/>`).exec(out)
          return m ? m[1] === 'true' : undefined
        }
        const removable = flag('RemovableMediaOrExternalDevice') ?? flag('Ejectable')
        resolve(removable === undefined ? 'unknown' : removable ? 'removable' : 'fixed')
      })
    })
    volumeTypes.set(path, type)
  }
  return type
}

function volumePaths(): string[] {
  if (process.platform !== 'darwin') return ['/']
  try {
    return readdirSync('/Volumes', { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.')).map((entry) => join('/Volumes', entry.name))
  } catch {
    return ['/']
  }
}

async function volumes(): Promise<Volume[]> {
  const seen = new Set<string>()
  const out: Volume[] = []
  for (const listed of volumePaths()) {
    const path = await fs.realpath(listed).catch(() => null)
    if (!path || seen.has(path)) continue
    seen.add(path)
    out.push({ id: volumeId(path), path, name: listed === '/' ? 'Macintosh HD' : listed.slice(listed.lastIndexOf('/') + 1), type: path === '/' ? 'fixed' : await volumeType(path) })
  }
  return out
}

// ---------------------------------------------------------------------------

const pagePolicies = new WeakMap<Electron.Session, (wc: WebContents) => void>()
app.on('web-contents-created', (_e, wc) => pagePolicies.get(wc.session)?.(wc))
const displayWatchers = new Set<() => void>()
const displaysChanged = (): void => { for (const notify of displayWatchers) notify() }

export function setupSystem(api: ExtApi, tabsApi: TabsApi): void {
  const { ses } = api
  const hub = requestHub(ses)
  const unloading = new Set<string>()
  const permitted = (extensionId: string, permission: string): boolean => {
    const extension = !api.disposed && !unloading.has(extensionId) && api.extension(extensionId)
    return !!extension && api.has(extension, permission)
  }

  // -------------------------------------------------------------------------
  // Settings an extension controls
  // -------------------------------------------------------------------------

  // A same-id replacement may no longer have the permission that set the saved value.
  const controls = api.file<Record<string, { extensionId: string; value: unknown }[]>>('extension-settings.json', {})
  const prediction = controls.data?.['privacy.network.networkPredictionEnabled']
  if (controls.data?.['proxy.settings'] || (prediction && (!Array.isArray(prediction) || prediction.some(c => c?.value !== true)))) {
    restorePreconnectBlocked.add(ses)
  }
  const controlPermission = (name: string): string => name.startsWith('accessibilityFeatures.') ? 'accessibilityFeatures.modify' : name.slice(0, name.indexOf('.'))
  const enabledControl = (name: string) => controls.data[name]?.findLast(c => permitted(c.extensionId, controlPermission(name)))
  const controlOf = (name: string) => cookieOverrideBlocked(name) ? undefined : enabledControl(name)
  const valueOf = (name: string): unknown => {
    const control = controlOf(name)
    if (control) return control.value
    if (name === DO_NOT_TRACK) return !!store.state.profiles.find(p => p.id === api.profileId)?.cookieRules?.doNotTrack
    return prefOf(name)!.base()
  }
  const ownerOf = (name: string) => prefOf(name)?.absent ? null : controlOf(name)?.extensionId
  const controlLevel = (owner: string | null | undefined, extension: Electron.Extension): Level => {
    if (owner === null) return 'not_controllable'
    return !owner ? 'controllable_by_this_extension' : owner === extension.id ? 'controlled_by_this_extension' : 'controlled_by_other_extensions'
  }
  const levelOf = (name: string, extension: Electron.Extension): Level => controlLevel(ownerOf(name), extension)

  let webrtcPolicy = 'default'
  const applyWebrtc = (wc: WebContents): void => {
    try {
      wc.setWebRTCIPHandlingPolicy(webrtcPolicy as Parameters<WebContents['setWebRTCIPHandlingPolicy']>[0])
    } catch {
      // The page is going away.
    }
  }
  let animation: keyof typeof ANIMATION = 'allowed'
  const applyAnimation = (wc: WebContents): void => {
    try {
      wc.setImageAnimationPolicy(ANIMATION[animation])
    } catch {
      // The page is going away.
    }
  }
  if (!displayWatchers.size) {
    screen.on('display-added', displaysChanged)
    screen.on('display-removed', displaysChanged)
    screen.on('display-metrics-changed', displaysChanged)
  }
  const notifyDisplay = (): void => api.send(undefined, 'system.display.onDisplayChanged')
  displayWatchers.add(notifyDisplay)
  api.onDispose(() => {
    displayWatchers.delete(notifyDisplay)
    if (displayWatchers.size) return
    screen.off('display-added', displaysChanged)
    screen.off('display-removed', displaysChanged)
    screen.off('display-metrics-changed', displaysChanged)
  })
  pagePolicies.set(ses, wc => {
    if (webrtcPolicy !== 'default') applyWebrtc(wc)
    if (animation !== 'allowed') applyAnimation(wc)
  })

  // Network prediction. Electron hands a page's <link rel="preconnect"> over instead of acting on it, so the connection
  // is opened here, and not opened while an extension has prediction turned off.
  let predicting = true
  const preconnect = (_event: Electron.Event, url: string): void => {
    if (predicting && pushNetworkReady(ses)) ses.preconnect({ url, numSockets: 1 })
  }
  ses.on('preconnect', preconnect)

  let applied = ''
  let applying: Promise<void> = Promise.resolve()
  /** Puts every controlled value into effect. */
  const apply = (): Promise<void> =>
    (applying = applying.then(async () => {
      if (api.disposed) return
      const held = (name: string): unknown => controlOf(name)?.value
      const fontFamilies: Record<string, string> = {}
      for (const name of Object.keys(controls.data)) {
        const font = FONT_PREF.exec(name)
        // Electron takes one font per generic family, not one per script: the default script's is used.
        if (font && font[1] === 'Zyyy' && typeof held(name) === 'string' && held(name)) fontFamilies[font[2]] = held(name) as string
      }
      const proxy = held('proxy.settings')
      const next: SessionOverrides = {
        fontSize: held('fontSettings.defaultFontSize') as number | undefined,
        fixedFontSize: held('fontSettings.defaultFixedFontSize') as number | undefined,
        minimumFontSize: held('fontSettings.minimumFontSize') as number | undefined,
        fontFamilies: Object.keys(fontFamilies).length ? fontFamilies : undefined,
        proxy: proxy ? proxyConfig(proxy) : undefined,
        // A pending block masks this override in the network filter. Keep it ready if the user cancels the relaunch.
        thirdPartyCookies: cookieBlockingAtLaunch() ? undefined : enabledControl(THIRD_PARTY_COOKIES)?.value as boolean | undefined,
        doNotTrack: held(DO_NOT_TRACK) as boolean | undefined,
        searchSuggestions: held('privacy.services.searchSuggestEnabled') as boolean | undefined,
        translate: held('privacy.services.translationServiceEnabled') as boolean | undefined,
        autofill: held('privacy.services.autofillEnabled') as boolean | undefined,
        autofillAddresses: held('privacy.services.autofillAddressEnabled') as boolean | undefined,
        autofillCards: held('privacy.services.autofillCreditCardEnabled') as boolean | undefined,
        autofillRules: held('privacy.services.autofillSettings') as SessionOverrides['autofillRules']
      }
      const policy = (held('privacy.network.webRTCIPHandlingPolicy') as string | undefined) ?? 'default'
      const noReferrers = held('privacy.websites.referrersEnabled') === false
      const noPings = held('privacy.websites.hyperlinkAuditingEnabled') === false
      const pictures = (held('accessibilityFeatures.animationPolicy') as keyof typeof ANIMATION | undefined) ?? 'allowed'
      const predict = held('privacy.network.networkPredictionEnabled') !== false
      const now = JSON.stringify([next, policy, noReferrers, noPings, pictures, predict])
      if (now === applied) return
      applied = now
      await setSessionOverrides(ses, next).catch((err: Error) => console.warn(`Extension settings not applied: ${err.message}`))
      if (policy !== webrtcPolicy) {
        webrtcPolicy = policy
        for (const wc of webContents.getAllWebContents()) if (!wc.isDestroyed() && wc.session === ses) applyWebrtc(wc)
      }
      if (pictures !== animation) {
        animation = pictures
        for (const wc of webContents.getAllWebContents()) if (!wc.isDestroyed() && wc.session === ses) applyAnimation(wc)
      }
      predicting = predict
      // With prediction off Chrome loads nothing ahead for a page's speculation rules (a <link rel="prefetch"> is still
      // fetched), and resolves no names ahead: its links' hosts are kept from Blink with the header pages use for that.
      hub.set(
        'beforeSendHeaders',
        'prediction',
        predict
          ? null
          : (details) => {
              const header = (wanted: string): string => {
                const name = Object.keys(details.requestHeaders).find((n) => n.toLowerCase() === wanted)
                return name ? details.requestHeaders[name] : ''
              }
              return /^prefetch/i.test(header('sec-purpose')) && (details.resourceType === 'mainFrame' || header('sec-fetch-mode') === 'navigate' || /prerender/i.test(header('sec-purpose'))) ? { cancel: true } : undefined
            }
      )
      hub.set(
        'headersReceived',
        'prediction',
        predict
          ? null
          : (details) => {
              if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return
              const responseHeaders = { ...(details.responseHeaders ?? {}) }
              for (const name of Object.keys(responseHeaders)) if (name.toLowerCase() === 'x-dns-prefetch-control') delete responseHeaders[name]
              responseHeaders['X-DNS-Prefetch-Control'] = ['off']
              return { responseHeaders }
            }
      )
      hub.set(
        'beforeSendHeaders',
        'privacy',
        noReferrers
          ? (details) => {
              const requestHeaders = { ...details.requestHeaders }
              for (const name of Object.keys(requestHeaders)) if (name.toLowerCase() === 'referer') delete requestHeaders[name]
              return { requestHeaders }
            }
          : null
      )
      // <a ping> posts the word PING; navigator.sendBeacon is a ping to Electron too, and is left alone as in Chrome.
      hub.set('beforeRequest', 'privacy', noPings ? (details) => (details.resourceType === 'ping' && details.method === 'POST' && details.uploadData?.[0]?.bytes?.toString() === 'PING' ? { cancel: true } : undefined) : null)
      hub.set(
        'errorOccurred',
        'proxy',
        proxy
          ? (details) => {
              if (!/ERR_(PROXY|TUNNEL_CONNECTION_FAILED|SOCKS|PAC_|MANDATORY_PROXY)/.test(details.error)) return
              const control = controlOf('proxy.settings')
              if (control) api.send(control.extensionId, 'proxy.onProxyError', { fatal: true, error: details.error, details: '' })
            }
          : null
      )
    }))

  interface Seen {
    value: unknown
    owner: string | null | undefined
  }
  const seenNow = (name: string): Seen => ({ value: valueOf(name), owner: ownerOf(name) })
  /** How each setting tells its listeners of a change. */
  const announce = (name: string, before: Seen, after = seenNow(name)): void => {
    const changed = !same(before.value, after.value)
    const font = FONT_PREF.exec(name)
    if (font) {
      if (changed) api.sendEach('fontSettings.onFontChanged', (extension) => [{ fontId: valueOf(name), genericFamily: font[2], ...(font[1] === 'Zyyy' ? {} : { script: font[1] }), levelOfControl: levelOf(name, extension) }])
      return
    }
    const size = /^fontSettings\.(defaultFontSize|defaultFixedFontSize|minimumFontSize)$/.exec(name)
    if (size) {
      if (changed) api.sendEach(`fontSettings.on${size[1][0].toUpperCase()}${size[1].slice(1)}Changed`, (extension) => [{ pixelSize: valueOf(name), levelOfControl: levelOf(name, extension) }])
      return
    }
    // A ChromeSetting's listener hears of it when what `get` would tell it changes: the value, or who controls it.
    api.sendEach(`${name}.onChange`, extension => {
      if (COOKIE_PREFERENCES.includes(name) && !permitted(extension.id, 'privacy')) return null
      const levelOfControl = controlLevel(after.owner, extension)
      return changed || controlLevel(before.owner, extension) !== levelOfControl ? [{ levelOfControl, value: after.value }] : null
    })
  }

  // Settings edits and extension retirement can change these two values without a ChromeSetting.set call.
  const watched = new Map<string, Seen>()
  for (const name of COOKIE_PREFERENCES) {
    api.onListen(`${name}.onChange`, () => {
      if (!watched.has(name)) watched.set(name, seenNow(name))
    })
  }
  const refreshCookiePreferences = (): void => {
    if (api.disposed) return
    for (const [name, before] of watched) {
      const next = seenNow(name)
      if (before.value === next.value && before.owner === next.owner) continue
      watched.set(name, next)
      announce(name, before, next)
    }
  }
  cookiePreferenceListeners.set(ses, refreshCookiePreferences)
  api.onDispose(() => cookiePreferenceListeners.delete(ses))

  const known = (name: string): Pref => {
    const pref = prefOf(name)
    if (!pref) throw new Error(`chrome.${name} is not supported in OpenArc.`)
    return pref
  }
  /** Takes control of a setting for an extension, or with `undefined` gives it up. */
  const control = async (extension: Electron.Extension, name: string, value: unknown): Promise<void> => {
    const permission = controlPermission(name)
    if (!permitted(extension.id, permission)) throw new Error(`Missing ${permission} permission`)
    const pref = known(name)
    if (value !== undefined) pref.check?.(value)
    if (pref.absent && value !== undefined) throw new Error(pref.absent)
    if (pref.refusesOn && value !== undefined && !same(value, pref.base())) throw new Error(pref.refusesOn)
    const before = COOKIE_PREFERENCES.includes(name) ? undefined : seenNow(name)
    const rest = (controls.data[name] ?? []).filter((c) => c.extensionId !== extension.id)
    if (value !== undefined) rest.push({ extensionId: extension.id, value })
    if (rest.length) controls.data[name] = rest
    else delete controls.data[name]
    controls.save()
    await apply()
    if (before) announce(name, before)
    else refreshCookiePreferences()
  }

  // OpenArc runs no extension in Incognito windows: what Chrome tells one that is not allowed there.
  const INCOGNITO = 'You do not have permission to access incognito preferences.'
  const regular = (details: Json | undefined): void => {
    if (details?.incognito === true || (typeof details?.scope === 'string' && details.scope.startsWith('incognito'))) throw new Error(INCOGNITO)
  }
  /** chrome.types.ChromeSetting: get, set and clear. */
  const chromeSetting = async ({ extension }: ApiEvent, name: string, method: string, details: Json = {}): Promise<unknown> => {
    const pref = known(name)
    regular(details)
    // Chrome's order of keys.
    if (method === 'get') return { levelOfControl: levelOf(name, extension), value: valueOf(name) }
    if (method === 'set') {
      // A proxy configuration is refused with what is wrong with it; the plain settings with Chrome's two words.
      const plain = name !== 'proxy.settings'
      if (!details || !('value' in details) || details.value === undefined) throw new Error(plain ? 'Invalid invocation' : "Missing required property 'value'.")
      if (plain) {
        try {
          pref.check?.(details.value)
        } catch {
          throw new Error('Invalid invocation')
        }
      }
      return control(extension, name, details.value)
    }
    if (method === 'clear') return control(extension, name, undefined)
    throw new Error(`chrome.${name}.${method} is not supported in OpenArc.`)
  }
  for (const prefix of ['privacy.', 'accessibilityFeatures.']) {
    api.handleUnder(prefix, (event, rest, details) => {
      const at = rest.lastIndexOf('.')
      return chromeSetting(event, prefix + rest.slice(0, at), rest.slice(at + 1), details as Json)
    })
  }
  api.handleUnder('proxy.settings.', (event, method, details) => chromeSetting(event, 'proxy.settings', method, details as Json))

  // -------------------------------------------------------------------------
  // fontSettings
  // -------------------------------------------------------------------------

  api.handle('fontSettings.getFontList', () => systemFonts())
  for (const [kind, name] of [['DefaultFontSize', 'fontSettings.defaultFontSize'], ['DefaultFixedFontSize', 'fontSettings.defaultFixedFontSize'], ['MinimumFontSize', 'fontSettings.minimumFontSize']]) {
    api.handle(`fontSettings.get${kind}`, ({ extension }) => ({ pixelSize: valueOf(name), levelOfControl: levelOf(name, extension) }))
    api.handle(`fontSettings.set${kind}`, ({ extension }, details: Json = {}) => control(extension, name, details?.pixelSize ?? null))
    api.handle(`fontSettings.clear${kind}`, ({ extension }) => control(extension, name, undefined))
  }
  const fontPref = (details: Json | undefined): string => {
    const generic = details?.genericFamily
    const script = details?.script ?? 'Zyyy'
    if (typeof generic !== 'string' || !GENERIC_FAMILIES.includes(generic)) throw new Error('Invalid genericFamily.')
    if (typeof script !== 'string' || !/^[A-Z][a-z]{3}$/.test(script)) throw new Error('Invalid script.')
    return `fontSettings.font.${script}.${generic}`
  }
  api.handle('fontSettings.getFont', ({ extension }, details: Json) => ({ fontId: valueOf(fontPref(details)), levelOfControl: levelOf(fontPref(details), extension) }))
  api.handle('fontSettings.setFont', ({ extension }, details: Json) => control(extension, fontPref(details), details.fontId ?? null))
  api.handle('fontSettings.clearFont', ({ extension }, details: Json) => control(extension, fontPref(details), undefined))

  // -------------------------------------------------------------------------
  // contentSettings
  // -------------------------------------------------------------------------

  const contentRules = api.file<Record<string, Record<string, ContentRule[]>>>('extension-content-settings.json', {})
  /** What extensions have set for a kind of content on a page, or undefined: the most specific pattern wins, then the newest rule. */
  const matchingRule = (type: string, url: string, secondaryUrl?: string): ContentRule | undefined => {
    let best: { rule: ContentRule; score: number } | undefined
    for (const [extensionId, byType] of Object.entries(contentRules.data)) {
      if (!byType[type]?.length || !permitted(extensionId, 'contentSettings')) continue
      for (const rule of byType[type]) {
        // Older profiles may contain blanket media grants that Chrome refuses.
        if (invalidMediaRule(type, rule)) continue
        if (!patternTest(rule.primary)?.(url)) continue
        if (type !== 'camera' && type !== 'microphone' && rule.secondary && rule.secondary !== '<all_urls>' && !(secondaryUrl && patternTest(rule.secondary)?.(secondaryUrl))) continue
        const score = specificity(rule.primary)
        if (!best || score >= best.score) best = { rule, score }
      }
    }
    return best?.rule
  }
  const ruleFor = (type: string, url: string, secondaryUrl?: string) => matchingRule(type, url, secondaryUrl)?.setting
  const anyRule = (type: string, ...settings: string[]): boolean =>
    Object.entries(contentRules.data).some(([extensionId, byType]) => byType[type]?.some((rule) => settings.includes(rule.setting)) && permitted(extensionId, 'contentSettings'))
  api.track(contentSettingResolvers, (session, type, url) => (session === ses ? matchingRule(type, url) : undefined))

  const onCookie = (_event: unknown, cookie: Electron.Cookie, _cause: string, removed: boolean): void => {
    if (removed || !cookie.domain) return
    const url = `http${cookie.secure ? 's' : ''}://${cookie.domain.replace(/^\./, '')}${cookie.path ?? '/'}`
    const setting = ruleFor('cookies', url)
    if (setting === 'block') void ses.cookies.remove(url, cookie.name).catch(() => undefined)
    else if (setting === 'session_only' && cookie.expirationDate) {
      // Kept until OpenArc quits: a cookie without an expiry is not written to disk.
      const { name, value, path, secure, httpOnly, sameSite } = cookie
      void ses.cookies.set({ url, name, value, path, secure, httpOnly, sameSite, ...(cookie.hostOnly ? {} : { domain: cookie.domain }) }).catch(() => undefined)
    }
  }
  let watchingCookies = false
  const enforceContent = (): void => {
    setContentRules(ses, 'extension', {
      javascript: anyRule('javascript', 'block'),
      images: anyRule('images', 'block'),
      setting: ruleFor
    })
    const cookies = anyRule('cookies', 'block', 'session_only')
    if (cookies === watchingCookies) return
    watchingCookies = cookies
    if (cookies) ses.cookies.on('changed', onCookie)
    else ses.cookies.off('changed', onCookie)
  }

  api.handleUnder('contentSettings.', async ({ extension }, rest, raw) => {
    if (!permitted(extension.id, 'contentSettings')) throw new Error('Missing contentSettings permission')
    const [name, method] = rest.split('.')
    const type = CONTENT[name]
    const details = (raw ?? {}) as Json
    if (!type || !method) throw new Error(`chrome.contentSettings.${rest} is not supported in OpenArc.`)
    if (method === 'getResourceIdentifiers') return undefined
    if (method === 'get') {
      let url: URL
      try {
        url = new URL(String(details.primaryUrl))
      } catch {
        throw new Error(`The URL "${String(details.primaryUrl)}" is invalid.`)
      }
      const secondary = typeof details.secondaryUrl === 'string' ? details.secondaryUrl : undefined
      return { setting: (!type.fixed && !type.retired && ruleFor(name, url.href, secondary)) || type.base(url.origin, ses) }
    }
    regular(details)
    const mine = (contentRules.data[extension.id] ??= {})
    if (method === 'clear') {
      if (!mine[name]) return
      delete mine[name]
    } else if (method === 'set') {
      const primary = details.primaryPattern
      const secondary = details.secondaryPattern
      if (typeof primary !== 'string' || !patternTest(primary)) throw new Error(`The pattern "${String(primary)}" is not a valid content setting pattern.`)
      if (secondary !== undefined && (typeof secondary !== 'string' || !patternTest(secondary))) throw new Error(`The pattern "${String(secondary)}" is not a valid content setting pattern.`)
      if (typeof details.setting !== 'string' || !type.values.includes(details.setting)) throw new Error(`'${String(details.setting)}' is not a valid setting for contentSettings.${name}.`)
      if (type.retired) return
      if (type.fixed) {
        if (details.setting === type.base('', ses)) return
        throw new Error(type.fixed)
      }
      const rule: ContentRule = { primary: sitePattern(primary), ...(secondary ? { secondary: sitePattern(secondary as string) } : {}), setting: details.setting as ContentSetting }
      const error = invalidMediaRule(name, rule)
      if (error) throw new Error(error)
      mine[name] = [...(mine[name] ?? []).filter((r) => r.primary !== rule.primary || r.secondary !== rule.secondary), rule]
    } else throw new Error(`chrome.contentSettings.${rest} is not supported in OpenArc.`)
    if (!Object.keys(mine).length) delete contentRules.data[extension.id]
    contentRules.save()
    enforceContent()
    if (name === 'sound') refreshSiteSound(ses)
    if (['camera', 'microphone', 'location', 'notifications', 'clipboard'].includes(name)) broadcastPermissionStates(ses)
    else if (['popups', 'sound', 'automaticDownloads', 'javascript', 'images'].includes(name)) refreshSiteControls(ses)
  })

  // What an extension controls follows it: nothing while it is off, gone when it is removed.
  const refreshControls = (extensionId?: string): void => {
    if (api.disposed) return
    if (!extensionId || contentRules.data[extensionId]) {
      enforceContent()
      broadcastPermissionStates(ses)
      refreshSiteSound(ses)
    }
    if (!extensionId || Object.values(controls.data).some(entries => entries.some(c => c.extensionId === extensionId))) void apply().then(refreshCookiePreferences)
  }
  const extensionLoaded = (_event: Electron.Event, extension: Electron.Extension): void => {
    unloading.delete(extension.id)
    refreshControls(extension.id)
  }
  const extensionUnloaded = (_event: Electron.Event, { id }: Electron.Extension): void => {
    // Electron still resolves the retiring extension during the unload notification.
    unloading.add(id)
    setImmediate(() => unloading.delete(id))
    for (const c of captured.values()) if (c.extensionId === id) retireCapture(c, false)
    refreshControls(id)
  }
  api.onAccessChanged(refreshControls)
  ses.extensions.on('extension-loaded', extensionLoaded)
  ses.extensions.on('extension-unloaded', extensionUnloaded)
  api.onForget((extensionId) => {
    delete contentRules.data[extensionId]
    contentRules.save()
    for (const name of Object.keys(controls.data)) {
      controls.data[name] = controls.data[name].filter((c) => c.extensionId !== extensionId)
      if (!controls.data[name].length) delete controls.data[name]
    }
    controls.save()
    delete instances.data[extensionId]
    instances.save()
    engineVoices.delete(extensionId)
    refreshControls()
  })

  // -------------------------------------------------------------------------
  // tts and ttsEngine
  // -------------------------------------------------------------------------

  api.track(speech.apis, api)
  const engineVoices = new Map<string, Json[]>()
  /** The voices of the speech engines among this profile's extensions: what each updated, or else what its manifest lists. */
  const enginesVoices = (): Json[] =>
    ses.extensions.getAllExtensions().flatMap((extension) => {
      const declared = ((extension.manifest as { tts_engine?: { voices?: Json[] } }).tts_engine?.voices ?? []).map((v) => ({ voiceName: v.voice_name, lang: v.lang, remote: !!v.remote, eventTypes: v.event_types }))
      return (engineVoices.get(extension.id) ?? declared)
        .filter((v) => typeof v.voiceName === 'string')
        .map((v) => ({ voiceName: v.voiceName, ...(v.lang ? { lang: v.lang } : {}), remote: !!v.remote, extensionId: extension.id, eventTypes: Array.isArray(v.eventTypes) ? v.eventTypes : ['start', 'end', 'error'] }))
    })
  const systemVoices = async (): Promise<Json[]> => {
    const list = (await (await speechPage()).executeJavaScript('oaVoices()')) as { name: string; lang: string; local: boolean }[]
    return list.map((v) => ({ voiceName: v.name, lang: v.lang, remote: !v.local, eventTypes: SPEECH_EVENTS }))
  }
  api.handle('tts.getVoices', async () => [...(await systemVoices().catch(() => [])), ...enginesVoices()])
  api.handle('tts.isSpeaking', () => !!speech.current)
  api.handle('tts.speak', ({ extension }, text: string, options: Json = {}, key = '') => {
    if (typeof text !== 'string') throw new Error('Invalid utterance.')
    if (text.length > 32768) throw new Error('Utterance length is too long.')
    const within = (name: string, low: number, high: number): void => {
      const v = options[name]
      if (v !== undefined && (typeof v !== 'number' || !(v >= low && v <= high))) throw new Error(`Invalid ${name}.`)
    }
    within('rate', 0.1, 10)
    within('pitch', 0, 2)
    within('volume', 0, 1)
    if (options.lang !== undefined && (typeof options.lang !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(options.lang))) throw new Error('Invalid lang.')
    const engines = enginesVoices()
    const engine = options.extensionId
      ? engines.find((v) => v.extensionId === options.extensionId && (!options.voiceName || v.voiceName === options.voiceName))
      : options.voiceName
        ? engines.find((v) => v.voiceName === options.voiceName)
        : undefined
    if (options.extensionId && !engine) throw new Error('No voice of that extension found.')
    if (!options.enqueue) stopSpeaking()
    speech.queue.push({ id: ++speech.count, key: String(key), extensionId: extension.id, api, text, options, ...(engine ? { engine: engine.extensionId as string, engineApi: api } : {}) })
    nextUtterance()
  })
  api.handle('tts.stop', () => stopSpeaking())
  for (const [method, page, event] of [['pause', 'oaPause()', 'ttsEngine.onPause'], ['resume', 'oaResume()', 'ttsEngine.onResume']]) {
    api.handle(`tts.${method}`, () => {
      const u = speech.current
      if (!u) return
      if (u.engine) u.engineApi?.send(u.engine, event)
      else inSpeechPage(page)
    })
  }
  const fromEngine = ({ extension }: ApiEvent, requestId: number, event: Json): void => {
    const u = speech.current
    if (!u || u.id !== requestId || u.engineApi !== api || u.engine !== extension.id) return
    if (!event || typeof event.type !== 'string' || !SPEECH_EVENTS.includes(event.type)) throw new Error('Invalid event type.')
    speechEvent(u, { charIndex: 0, ...event })
  }
  api.handle('ttsEngine.sendTtsEvent', fromEngine)
  api.handle('ttsEngine.updateVoices', ({ extension }, voices: Json[] = []) => {
    if (!(extension.manifest as { tts_engine?: unknown }).tts_engine) throw new Error('Extension has no tts_engine in its manifest.')
    engineVoices.set(extension.id, Array.isArray(voices) ? voices : [])
    api.send(undefined, 'tts.onVoicesChanged')
  })
  api.handle('ttsEngine.updateLanguage', () => undefined)
  api.handle('ttsEngine.sendTtsAudio', () => {
    throw new Error('OpenArc does not play audio a speech engine streams to it; speak from ttsEngine.onSpeak instead.')
  })
  api.onDispose(() => retireSpeech(api))
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    engineVoices.delete(extension.id)
    retireSpeech(api, extension.id)
  })

  // -------------------------------------------------------------------------
  // system.display and system.storage (Electron answers system.cpu and system.memory itself)
  // -------------------------------------------------------------------------

  const box = (r: Electron.Rectangle): Json => ({ left: r.x, top: r.y, width: r.width, height: r.height })
  const displayInfo = (d: Display, primaryId: number): Json => ({
    id: String(d.id),
    name: d.label || 'Display',
    mirroringSourceId: '',
    mirroringDestinationIds: [],
    isPrimary: d.id === primaryId,
    isInternal: !!d.internal,
    isEnabled: true,
    activeState: 'active',
    isUnified: false,
    dpiX: 96 * d.scaleFactor,
    dpiY: 96 * d.scaleFactor,
    rotation: d.rotation,
    bounds: box(d.bounds),
    overscan: { left: 0, top: 0, right: 0, bottom: 0 },
    workArea: box(d.workArea),
    modes: [],
    hasTouchSupport: d.touchSupport === 'available',
    hasAccelerometerSupport: d.accelerometerSupport === 'available',
    availableDisplayZoomFactors: [],
    displayZoomFactor: 1
  })
  api.handle('system.display.getInfo', () => {
    const primary = screen.getPrimaryDisplay().id
    return screen.getAllDisplays().map((d) => displayInfo(d, primary))
  })
  for (const method of ['getDisplayLayout', 'setDisplayProperties', 'setDisplayLayout', 'enableUnifiedDesktop', 'overscanCalibrationStart', 'overscanCalibrationAdjust', 'overscanCalibrationReset', 'overscanCalibrationComplete', 'showNativeTouchCalibration', 'startCustomTouchCalibration', 'completeCustomTouchCalibration', 'clearTouchCalibration', 'setMirrorMode']) {
    api.handle(`system.display.${method}`, () => {
      throw new Error('Function available only on ChromeOS.')
    })
  }


  const unit = async (v: Volume): Promise<Json> => ({ id: v.id, name: v.name, type: v.type, capacity: await fs.statfs(v.path).then((s) => s.blocks * s.bsize, () => 0) })
  api.handle('system.storage.getInfo', async () => Promise.all((await volumes()).map(unit)))
  api.handle('system.storage.getAvailableCapacity', async (_event, id: string) => {
    const v = (await volumes()).find((one) => one.id === id)
    if (!v) throw new Error(`Can't find the storage unit with id ${id}.`)
    return { id, availableCapacity: await fs.statfs(v.path).then((s) => s.bavail * s.bsize, () => 0) }
  })
  api.handle('system.storage.ejectDevice', async (_event, id: string) => {
    const v = (await volumes()).find((one) => one.id === id)
    if (!v) return 'no_such_device'
    if (v.type !== 'removable' || !v.path.startsWith('/Volumes/')) return 'failure'
    return new Promise((resolve) => execFile('/usr/sbin/diskutil', ['eject', v.path], { timeout: 20000 }, (err, _out, stderr) => resolve(!err ? 'success' : /busy|in use|dissent/i.test(`${stderr}${err.message}`) ? 'in_use' : 'failure')))
  })
  // Disks are watched only while an extension wants to hear of them.
  let disks: FSWatcher | null = null
  let mounted = new Map<string, Volume>()
  const disksChanged = async (): Promise<void> => {
    const now = new Map((await volumes()).map((v) => [v.id, v]))
    for (const [id, v] of now) if (!mounted.has(id)) api.send(undefined, 'system.storage.onAttached', await unit(v))
    for (const [id, v] of mounted) {
      if (now.has(id)) continue
      volumeTypes.delete(v.path)
      api.send(undefined, 'system.storage.onDetached', id)
    }
    mounted = now
  }
  let diskTimer: NodeJS.Timeout | null = null
  const watchDisks = (): void => {
    if (disks || process.platform !== 'darwin') return
    void volumes().then((list) => {
      if (disks || api.disposed) return
      mounted = new Map(list.map((v) => [v.id, v]))
      try {
        disks = watch('/Volumes', () => {
          if (diskTimer) clearTimeout(diskTimer)
          diskTimer = setTimeout(() => void disksChanged(), 1500)
        })
      } catch {
        // Not told of disks.
      }
    })
  }
  api.onListen('system.storage.onAttached', watchDisks)
  api.onListen('system.storage.onDetached', watchDisks)

  // -------------------------------------------------------------------------
  // Capture: a page as MHTML, a tab as a stream, the screen as a stream
  // -------------------------------------------------------------------------

  const NOT_CAPTURABLE = 'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.'
  const pageOfTab = async (tabId: number): Promise<WebContents> => {
    const tab = tabsApi.tab(tabId)
    const wc = tabs.ensureView(tab.id).webContents
    if (wc.isDestroyed() || wc.session !== ses) throw new Error(`No tab with id: ${tabId}.`)
    if (wc.isLoading()) await new Promise<void>(resolve => {
      const finish = (): void => {
        clearTimeout(timer)
        wc.off('did-stop-loading', finish)
        wc.off('destroyed', finish)
        resolve()
      }
      const timer = setTimeout(finish, 10000)
      wc.once('did-stop-loading', finish)
      wc.once('destroyed', finish)
    })
    if (wc.isDestroyed() || wc !== tabsApi.contents(tabId)) throw new Error(`No tab with id: ${tabId}.`)
    return wc
  }
  api.handle('pageCapture.saveAsMHTML', async (_event, details: { tabId?: number } = {}) => {
    if (typeof details?.tabId !== 'number') throw new Error("Missing required property 'tabId'.")
    const wc = await pageOfTab(details.tabId)
    if (!/^(https?|file|data|blob|about):/.test(wc.getURL())) throw new Error("Don't have permissions required to capture this page.")
    const file = join(app.getPath('temp'), `openarc-capture-${randomBytes(8).toString('hex')}.mhtml`)
    try {
      await wc.savePage(file, 'MHTML')
      return (await fs.readFile(file)).toString('base64')
    } catch {
      throw new Error('MHTML generation failed.')
    } finally {
      fs.unlink(file).catch(() => undefined)
    }
  })

  /** The pages of an extension that could take a stream: its offscreen document, popup, panel or tabs. */
  const pagesOf = (extension: Electron.Extension): WebContents[] =>
    webContents.getAllWebContents().filter((wc) => !wc.isDestroyed() && wc.session === ses && wc.getURL().startsWith(extension.url) && !wc.getURL().endsWith('#openarc-relay'))

  interface Captured {
    tabId: number
    wc: WebContents
    status: 'pending' | 'active'
    since: number
    extensionId: string
    fullscreen: boolean
    release: () => void
  }
  const captured = new Map<number, Captured>()
  let captureWatch: NodeJS.Timeout | null = null
  const captureInfo = (c: Captured, status: string = c.status) => ({ tabId: c.tabId, status, fullscreen: c.fullscreen })
  const captureStatus = (c: Captured, status?: string): void => api.send(c.extensionId, 'tabCapture.onStatusChanged', captureInfo(c, status))
  const retireCapture = (c: Captured, notify = true): void => {
    if (captured.get(c.tabId) !== c) return
    captured.delete(c.tabId)
    c.release()
    if (!captured.size && captureWatch) {
      clearInterval(captureWatch)
      captureWatch = null
    }
    if (notify) captureStatus(c, 'stopped')
  }
  const refreshCapture = (c: Captured): void => {
    if (c.wc.isDestroyed()) return retireCapture(c)
    if (c.wc.isBeingCaptured()) {
      if (c.status === 'active') return
      c.status = 'active'
      captureStatus(c)
    } else if (c.status === 'active' || Date.now() - c.since > 15000) retireCapture(c)
  }
  api.onDispose(() => {
    pagePolicies.delete(ses)
    restorePreconnectBlocked.delete(ses)
    ses.off('preconnect', preconnect)
    if (watchingCookies) ses.cookies.off('changed', onCookie)
    ses.extensions.off('extension-loaded', extensionLoaded)
    ses.extensions.off('extension-unloaded', extensionUnloaded)
    if (diskTimer) clearTimeout(diskTimer)
    for (const c of captured.values()) retireCapture(c, false)
    disks?.close()
  })
  api.handle('tabCapture.getCapturedTabs', ({ extension }) => [...captured.values()].filter(c => c.extensionId === extension.id).map(c => captureInfo(c)))
  api.handle('tabCapture.getMediaStreamId', (event, options: { consumerTabId?: number; targetTabId?: number } = {}) => {
    const { extension } = event
    const tab = typeof options?.targetTabId === 'number' ? tabsApi.tab(options.targetTabId) : tabsApi.activeIn(event)
    const target = tab && tabs.view(tab.id)?.webContents
    if (!tab || !target || target.isDestroyed() || target.session !== ses) throw new Error('No active tab to capture.')
    const url = target.getURL()
    // As in Chrome, site access is not enough: the user must have used the extension on this tab (its button, its menu item, its shortcut).
    if (!/^(https?|file):/.test(url) || !wasInvoked(extension.id, target)) throw new Error(NOT_CAPTURABLE)
    let consumer: WebContents | undefined
    if (typeof options?.consumerTabId === 'number') consumer = tabs.view(tabsApi.tab(options.consumerTabId).id)?.webContents
    else if (event.type === 'frame') consumer = event.sender as WebContents
    else consumer = pagesOf(extension).sort((a, b) => Number(!!tabs.tabForWebContents(a)) - Number(!!tabs.tabForWebContents(b)))[0]
    if (!consumer || consumer.isDestroyed() || consumer.session !== ses) throw new Error('OpenArc needs the page that will use the stream to be open first: create the offscreen document before asking for the stream id.')
    const tabId = (tabsApi.detailsFor(target, extension)?.id as number | undefined) ?? target.id
    const previous = captured.get(tabId)
    if (previous) refreshCapture(previous)
    if (captured.has(tabId)) throw new Error('Cannot capture a tab with an active stream.')
    const streamId = target.getMediaSourceId(consumer)
    // CaptureInfo follows element fullscreen in the captured tab, independent of its browser window.
    const changed = (fullscreen: boolean): void => {
      if (captured.get(tabId) !== entry || entry.fullscreen === fullscreen) return
      entry.fullscreen = fullscreen
      if (entry.status === 'active') captureStatus(entry)
    }
    const enter = (): void => changed(true)
    const leave = (): void => changed(false)
    const stop = (): void => retireCapture(entry)
    const navigated = (): void => {
      // Do not carry an unredeemed request to the next document.
      if (entry.status === 'pending' && !target.isBeingCaptured()) stop()
    }
    const release = (): void => {
      target.off('enter-html-full-screen', enter)
      target.off('leave-html-full-screen', leave)
      target.off('did-navigate', navigated)
      target.off('destroyed', stop)
    }
    const entry: Captured = { tabId, wc: target, status: 'pending', since: Date.now(), extensionId: extension.id, fullscreen: false, release }
    captured.set(tabId, entry)
    target.on('enter-html-full-screen', enter)
    target.on('leave-html-full-screen', leave)
    target.on('did-navigate', navigated)
    target.once('destroyed', stop)
    captureWatch ??= setInterval(() => captured.forEach(refreshCapture), 500)
    captureStatus(entry)
    return streamId
  })

  setupDesktopCapture(api, tabsApi)

  // -------------------------------------------------------------------------
  // instanceID and gcm
  // -------------------------------------------------------------------------

  const NO_PUSH = 'OpenArc is not registered with Firebase Cloud Messaging, so it cannot receive push messages for extensions.'
  const instances = api.file<Record<string, { id: string; created: number }>>('extension-instance-ids.json', {})
  const instance = (extension: Electron.Extension): { id: string; created: number } => {
    if (!instances.data[extension.id]) {
      const bytes = randomBytes(8)
      // As Chrome's: eight random bytes whose first four bits are 0111.
      bytes[0] = (bytes[0] & 0x0f) | 0x70
      instances.data[extension.id] = { id: bytes.toString('base64url'), created: Date.now() }
      instances.save()
    }
    return instances.data[extension.id]
  }
  api.handle('instanceID.getID', ({ extension }) => instance(extension).id)
  api.handle('instanceID.getCreationTime', ({ extension }) => instances.data[extension.id]?.created ?? 0)
  api.handle('instanceID.deleteID', ({ extension }) => {
    delete instances.data[extension.id]
    instances.save()
  })
  api.handle('instanceID.deleteToken', () => undefined)
  api.handle('gcm.unregister', () => undefined)
  for (const name of ['instanceID.getToken', 'gcm.register', 'gcm.send']) {
    api.handle(name, () => {
      throw new Error(NO_PUSH)
    })
  }

  enforceContent()
  void apply()
}

export function setupDesktopCapture(api: ExtApi, tabsApi: TabsApi): void {
  const { ses } = api
  const pickers = new Map<string, { cancel(): void }>()
  const onUnload = (_event: Electron.Event, extension: Electron.Extension): void => {
    for (const [token, picker] of pickers) if (token.startsWith(`${extension.id}:`)) picker.cancel()
  }
  ses.extensions.on('extension-unloaded', onUnload)
  api.onDispose(() => {
    ses.extensions.off('extension-unloaded', onUnload)
    for (const picker of pickers.values()) picker.cancel()
    pickers.clear()
  })
  api.handle('desktopCapture.chooseDesktopMedia', async (event, key: string, sources: string[] = [], targetTabId: number | null = null) => {
    const { extension } = event
    const types = (['screen', 'window'] as const).filter(type => sources.includes(type))
    const none = { streamId: '', options: { canRequestAudioTrack: false } }
    const owner = windows.focused()
    if (!types.length || !owner || owner.kind === 'incognito' || owner.state.profileId !== api.profileId || !api.has(extension, 'desktopCapture')) return none
    const target = typeof targetTabId === 'number' ? tabsApi.contents(targetTabId) : undefined
    if (typeof targetTabId === 'number' && (!target || target.isDestroyed() || target.session !== ses)) return none
    const caller = event.type === 'frame' ? event.sender as WebContents : undefined
    if (caller && (caller.isDestroyed() || caller.session !== ses)) return none
    const token = `${extension.id}:${key}`
    if (pickers.has(token)) return none
    const picker = pickScreenSource(extension.name, [...types], owner)
    const pages = new Set([caller, target].filter((page): page is WebContents => !!page))
    let canceled = false
    const cancel = (): void => {
      canceled = true
      picker.cancel()
    }
    const navigate = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (!details.isSameDocument && details.isMainFrame) cancel()
    }
    pickers.set(token, { cancel })
    for (const page of pages) {
      page.once('destroyed', cancel)
      page.on('did-start-navigation', navigate)
    }
    try {
      const source = await picker.picked
      if (canceled || !source || api.disposed || !api.extension(extension.id) || owner.win.isDestroyed() || owner.state.profileId !== api.profileId) return none
      return { streamId: source.id, options: { canRequestAudioTrack: false } }
    } finally {
      pickers.delete(token)
      for (const page of pages) {
        page.off('destroyed', cancel)
        page.off('did-start-navigation', navigate)
      }
    }
  })
  api.handle('desktopCapture.cancelChooseDesktopMedia', ({ extension }, key: string) => pickers.get(`${extension.id}:${key}`)?.cancel())
}
