import { app, type WebContents, type WebFrameMain } from 'electron'
import { CONTENT_SHIM } from '../extensionAccess'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registrableDomain } from '@shared/domains'
import { requestHub, type RequestEvent } from '../requestHub'
import { tabs } from '../tabs'
import { windows } from '../windows'
import { requestLogin, type LoginAnswer } from '../webPrompt'
import { patternTest, type ApiEvent, type ExtApi } from './core'

/**
 * chrome.webRequest and chrome.declarativeNetRequest, on the session's request hub (src/main/requestHub.ts).
 *
 * Electron has neither for extensions. Both read the same picture of a request (Chrome's ids for its tab and frame,
 * its type and initiator), so they live together. The hub is only given a stage for an event while an extension
 * listens for it or has a rule that needs it: without extensions that use these APIs no request comes through here.
 *
 * webRequest: the extension side (src/preload/extension-compat.ts) registers each listener under a key with its filter;
 * an event is sent with the keys it is for, and a blocking listener's answer comes back under a token.
 *
 * declarativeNetRequest: rules are matched here in the browser process. A ruleset is indexed by a token of each rule's
 * `urlFilter` (or by its request domains), so a request is only tested against the few rules that could match it,
 * which is what keeps a content blocker's tens of thousands of rules cheap.
 */

type Json = Record<string, unknown>
type Raw = Electron.OnBeforeRequestListenerDetails | Electron.OnBeforeSendHeadersListenerDetails | Electron.OnHeadersReceivedListenerDetails | Electron.OnCompletedListenerDetails | Electron.OnErrorOccurredListenerDetails | Electron.OnBeforeRedirectListenerDetails

const TYPES: Record<string, string> = {
  mainFrame: 'main_frame',
  subFrame: 'sub_frame',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'object',
  xhr: 'xmlhttprequest',
  ping: 'ping',
  cspReport: 'csp_report',
  media: 'media',
  webSocket: 'websocket',
  other: 'other'
}
const ALL_TYPES = [...Object.values(TYPES), 'webtransport', 'webbundle']
const METHODS = ['connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'other']
const WR_EVENTS: Record<string, RequestEvent> = {
  onBeforeRequest: 'beforeRequest',
  onBeforeSendHeaders: 'beforeSendHeaders',
  onSendHeaders: 'sendHeaders',
  onHeadersReceived: 'headersReceived',
  onBeforeRedirect: 'beforeRedirect',
  onResponseStarted: 'responseStarted',
  onCompleted: 'completed',
  onErrorOccurred: 'errorOccurred'
}
/** Chrome keeps extensions away from the store they are installed from and from its own update traffic. */
const HIDDEN = /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|clients\d*\.google\.com|clients\d*\.googleusercontent\.com\/crx|update\.googleapis\.com\/service\/update2)\//i

const attempt = <T>(read: () => T): T | undefined => {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** A request as both APIs see it. */
interface View {
  id: string
  url: string
  method: string
  type: string
  tabId: number
  frameId: number
  parentFrameId: number
  initiator?: string
  wc?: WebContents
  /** No page, frame, worker or extension made this request. */
  browser?: boolean
  /** Frame tree nodes from the requesting frame up to the top one. */
  chain: number[]
}

// ---------------------------------------------------------------------------
// declarativeNetRequest: rules
// ---------------------------------------------------------------------------

interface HeaderOp {
  header: string
  operation: 'append' | 'set' | 'remove'
  value?: string
}
interface HeaderCondition {
  header: string
  values?: string[]
  excludedValues?: string[]
}
interface Rule {
  id: number
  priority?: number
  action: {
    type: 'block' | 'redirect' | 'allow' | 'upgradeScheme' | 'modifyHeaders' | 'allowAllRequests'
    redirect?: { url?: string; extensionPath?: string; regexSubstitution?: string; transform?: Json }
    requestHeaders?: HeaderOp[]
    responseHeaders?: HeaderOp[]
  }
  condition: {
    urlFilter?: string
    regexFilter?: string
    isUrlFilterCaseSensitive?: boolean
    initiatorDomains?: string[]
    excludedInitiatorDomains?: string[]
    requestDomains?: string[]
    excludedRequestDomains?: string[]
    domains?: string[]
    excludedDomains?: string[]
    resourceTypes?: string[]
    excludedResourceTypes?: string[]
    requestMethods?: string[]
    excludedRequestMethods?: string[]
    domainType?: 'firstParty' | 'thirdParty'
    tabIds?: number[]
    excludedTabIds?: number[]
    responseHeaders?: HeaderCondition[]
    excludedResponseHeaders?: HeaderCondition[]
  }
}
interface Compiled {
  rule: Rule
  id: number
  priority: number
  rulesetId: string
  kind: Rule['action']['type']
  /** The URL test, built the first time the rule is a candidate. */
  re?: RegExp | null
  types: Set<string> | null
  notTypes: Set<string> | null
  methods: Set<string> | null
  notMethods: Set<string> | null
  initiators: Set<string> | null
  notInitiators: Set<string> | null
  hosts: Set<string> | null
  notHosts: Set<string> | null
  tabs: Set<number> | null
  notTabs: Set<number> | null
  /** Has a condition on the response's headers: it is matched when they arrive. */
  late: boolean
}
interface Ruleset {
  id: string
  rules: Compiled[]
  byToken: Map<string, Compiled[]>
  byHost: Map<string, Compiled[]>
  byInitiator: Map<string, Compiled[]>
  rest: Compiled[]
  restByType: Map<string, Compiled[]>
  late: Compiled[]
  requestHeaders: boolean
  responseHeaders: boolean
}
interface StaticSet {
  id: string
  path: string
  enabled: boolean
  ruleset: Ruleset | null
  loading: Promise<void> | null
}
interface ExtRules {
  extension: Electron.Extension
  statics: Map<string, StaticSet>
  dynamic: Ruleset
  session: Ruleset
  disabled: Map<string, Set<number>>
  /** Holds `declarativeNetRequestWithHostAccess` only: every rule needs access to the site. */
  hostOnly: boolean
  badge: boolean
  matched: { rule: { ruleId: number; rulesetId: string }; timeStamp: number; tabId: number }[]
}
interface Saved {
  version?: string
  badge?: boolean
  dynamic?: Rule[]
  enabled?: Record<string, boolean>
  disabledRules?: Record<string, number[]>
}

const LIMITS = { dynamic: 30000, session: 5000, regex: 1000, staticPool: 330000 }
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const ruleError = (id: unknown, text: string): Error => new Error(`Rule with id ${id} ${text}`)

/** RE2, which Chrome uses for `regexFilter`, as a JavaScript RegExp; null for what RE2 would refuse (or JavaScript can't read). */
function re2(source: string, caseSensitive: boolean): RegExp | null {
  if (typeof source !== 'string' || !source || /\(\?<?[=!]|\\[1-9]|\\k</.test(source)) return null
  let flags = caseSensitive ? '' : 'i'
  let body = source
  const inline = /^\(\?([ims]+)\)/.exec(body)
  if (inline) {
    body = body.slice(inline[0].length)
    for (const flag of inline[1]) if (!flags.includes(flag)) flags += flag
  }
  body = body.replace(/\(\?P</g, '(?<').replace(/\\A/g, '^').replace(/\\z/g, '$')
  try {
    return new RegExp(body, flags)
  } catch {
    return null
  }
}

/** A `urlFilter` (`*` any run, `^` a separator, `|` the URL's start or end, `||` the start of a domain) as a RegExp. */
function filterRegExp(filter: string, caseSensitive: boolean): RegExp {
  let rest = filter
  let head = ''
  let tail = ''
  if (rest.startsWith('||')) {
    head = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^\\/?#]*\\.)?'
    rest = rest.slice(2)
  } else if (rest.startsWith('|')) {
    head = '^'
    rest = rest.slice(1)
  }
  if (rest.endsWith('|')) {
    tail = '$'
    rest = rest.slice(0, -1)
  }
  const body = [...rest].map((c) => (c === '*' ? '.*' : c === '^' ? '(?:[^\\w.%-]|$)' : literal(c))).join('')
  return new RegExp(head + body + tail, caseSensitive ? '' : 'i')
}

const COMMON = new Set(['http', 'https', 'www', 'com', 'net', 'org', 'js', 'html', 'php', 'ads', 'api'])
/** A run of letters and digits in the filter that must stand whole in any URL it matches, to index the rule by. */
function filterToken(filter: string): string | null {
  let rest = filter.toLowerCase()
  let anchoredStart = false
  let anchoredEnd = false
  if (rest.startsWith('||')) {
    anchoredStart = true
    rest = rest.slice(2)
  } else if (rest.startsWith('|')) {
    anchoredStart = true
    rest = rest.slice(1)
  }
  if (rest.endsWith('|')) {
    anchoredEnd = true
    rest = rest.slice(0, -1)
  }
  let best: string | null = null
  const run = /[a-z0-9%]+/g
  for (let m = run.exec(rest); m; m = run.exec(rest)) {
    const before = m.index === 0 ? (anchoredStart ? '|' : '*') : rest[m.index - 1]
    const end = m.index + m[0].length
    const after = end === rest.length ? (anchoredEnd ? '|' : '*') : rest[end]
    if (before === '*' || after === '*') continue
    const token = m[0]
    if (!best || (COMMON.has(best) && !COMMON.has(token)) || (COMMON.has(best) === COMMON.has(token) && token.length > best.length)) best = token
  }
  return best
}

const domainSet = (list: unknown, id: number, key: string): Set<string> | null => {
  if (list === undefined || list === null) return null
  if (!Array.isArray(list) || list.some((d) => typeof d !== 'string')) throw ruleError(id, `specified an invalid value for the "${key}" key.`)
  if (!list.length && !key.startsWith('excluded')) throw ruleError(id, `specified an empty list for the "${key}" key.`)
  return list.length ? new Set(list.map((d: string) => d.toLowerCase())) : null
}
const hostIn = (set: Set<string>, host: string): boolean => {
  for (let h = host; h; ) {
    if (set.has(h)) return true
    const dot = h.indexOf('.')
    if (dot < 0) return false
    h = h.slice(dot + 1)
  }
  return false
}

function compileRule(rule: Rule, rulesetId: string): Compiled {
  const id = rule?.id
  if (!rule || typeof rule !== 'object' || !Number.isInteger(id) || id < 1) throw new Error(`Rule with id ${id} has an invalid id: it must be an integer of 1 or more.`)
  const { action, condition } = rule
  if (!action || typeof action !== 'object' || !['block', 'redirect', 'allow', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests'].includes(action.type)) throw ruleError(id, 'specified an invalid value for the "action.type" key.')
  if (!condition || typeof condition !== 'object') throw ruleError(id, 'does not have a condition.')
  const priority = rule.priority ?? 1
  if (!Number.isInteger(priority) || priority < 1) throw ruleError(id, 'specified an invalid value for the "priority" key.')
  if (condition.urlFilter !== undefined && condition.regexFilter !== undefined) throw ruleError(id, 'can not specify both the "regexFilter" and "urlFilter" keys.')
  let re: RegExp | null | undefined
  if (condition.urlFilter !== undefined) {
    const f = condition.urlFilter
    if (typeof f !== 'string' || !f) throw ruleError(id, 'specified an empty value for the "urlFilter" key.')
    if (f.startsWith('||*')) throw ruleError(id, 'specified a "urlFilter" that starts with "||*": use "*" instead.')
    // eslint-disable-next-line no-control-regex
    if (/[^\x00-\x7f]/.test(f)) throw ruleError(id, 'can not specify non-ASCII characters for the "urlFilter" key.')
  } else if (condition.regexFilter !== undefined) {
    re = re2(condition.regexFilter, !!condition.isUrlFilterCaseSensitive)
    if (!re) throw ruleError(id, 'specified an invalid value for the "regexFilter" key.')
  } else re = null
  if (condition.resourceTypes !== undefined && condition.excludedResourceTypes !== undefined && condition.resourceTypes.some((t) => condition.excludedResourceTypes!.includes(t))) throw ruleError(id, 'specifies a resource type in both the "resourceTypes" and "excludedResourceTypes" keys.')
  if (Array.isArray(condition.resourceTypes) && !condition.resourceTypes.length) throw ruleError(id, 'specified an empty list for the "resourceTypes" key.')
  for (const t of [...(condition.resourceTypes ?? []), ...(condition.excludedResourceTypes ?? [])]) if (!ALL_TYPES.includes(t)) throw ruleError(id, `specified an invalid value for the "resourceTypes" key: ${t}.`)
  if (Array.isArray(condition.requestMethods) && !condition.requestMethods.length) throw ruleError(id, 'specified an empty list for the "requestMethods" key.')
  for (const m of [...(condition.requestMethods ?? []), ...(condition.excludedRequestMethods ?? [])]) if (!METHODS.includes(m)) throw ruleError(id, `specified an invalid value for the "requestMethods" key: ${m}.`)
  if ((condition.tabIds !== undefined || condition.excludedTabIds !== undefined) && rulesetId !== '_session') throw ruleError(id, 'specified the "tabIds" or "excludedTabIds" key, which only session rules may.')
  if (Array.isArray(condition.tabIds) && !condition.tabIds.length) throw ruleError(id, 'specified an empty list for the "tabIds" key.')
  if (action.type === 'redirect') {
    const r = action.redirect
    if (!r || typeof r !== 'object' || (r.url === undefined && r.extensionPath === undefined && r.transform === undefined && r.regexSubstitution === undefined)) throw ruleError(id, 'does not specify the value for the "action.redirect" key. This is required for redirect rules.')
    if (r.url !== undefined && (!URL.canParse(r.url) || /^javascript:/i.test(r.url))) throw ruleError(id, 'does not provide a valid URL for the "action.redirect.url" key.')
    if (r.extensionPath !== undefined && (typeof r.extensionPath !== 'string' || !r.extensionPath.startsWith('/'))) throw ruleError(id, 'does not provide a valid URL for the "action.redirect.extensionPath" key.')
    if (r.regexSubstitution !== undefined && condition.regexFilter === undefined) throw ruleError(id, 'specifies "action.redirect.regexSubstitution" without specifying the "regexFilter" key.')
  }
  if (action.type === 'modifyHeaders') {
    const lists = [action.requestHeaders, action.responseHeaders]
    if (!lists.some((l) => Array.isArray(l) && l.length)) throw ruleError(id, 'does not specify a value for the "action.requestHeaders" or the "action.responseHeaders" key. At least one of these keys must be specified with a non-empty list.')
    for (const op of lists.flatMap((l) => l ?? [])) {
      if (!op || typeof op.header !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9a-z]+$/i.test(op.header)) throw ruleError(id, 'must specify a valid header name to be modified.')
      if (!['append', 'set', 'remove'].includes(op.operation)) throw ruleError(id, 'specified an invalid header operation.')
      if (op.operation === 'remove' ? op.value !== undefined : typeof op.value !== 'string') throw ruleError(id, op.operation === 'remove' ? 'must not provide a header value for a header to be removed.' : 'must provide a value for a header to be appended/set.')
    }
  }
  if (action.type === 'allowAllRequests') {
    const t = condition.resourceTypes
    if (!Array.isArray(t) || !t.length || t.some((x) => x !== 'main_frame' && x !== 'sub_frame')) throw ruleError(id, 'is an "allowAllRequests" rule and must specify the "resourceTypes" key. It may only include the "main_frame" and "sub_frame" resource types.')
  }
  const numbers = (list: unknown): Set<number> | null => (Array.isArray(list) && list.length ? new Set(list as number[]) : null)
  const strings = (list: unknown): Set<string> | null => (Array.isArray(list) && list.length ? new Set(list as string[]) : null)
  return {
    rule,
    id,
    priority,
    rulesetId,
    kind: action.type,
    re,
    types: strings(condition.resourceTypes),
    notTypes: strings(condition.excludedResourceTypes),
    methods: strings(condition.requestMethods),
    notMethods: strings(condition.excludedRequestMethods),
    initiators: domainSet(condition.initiatorDomains ?? condition.domains, id, 'initiatorDomains'),
    notInitiators: domainSet(condition.excludedInitiatorDomains ?? condition.excludedDomains, id, 'excludedInitiatorDomains'),
    hosts: domainSet(condition.requestDomains, id, 'requestDomains'),
    notHosts: domainSet(condition.excludedRequestDomains, id, 'excludedRequestDomains'),
    tabs: numbers(condition.tabIds),
    notTabs: numbers(condition.excludedTabIds),
    late: !!(condition.responseHeaders?.length || condition.excludedResponseHeaders?.length)
  }
}

function buildRuleset(id: string, rules: Compiled[]): Ruleset {
  const set: Ruleset = { id, rules, byToken: new Map(), byHost: new Map(), byInitiator: new Map(), rest: [], restByType: new Map(), late: [], requestHeaders: false, responseHeaders: false }
  const add = (map: Map<string, Compiled[]>, key: string, rule: Compiled): void => {
    const list = map.get(key)
    if (list) list.push(rule)
    else map.set(key, [rule])
  }
  for (const rule of rules) {
    if (rule.kind === 'modifyHeaders') {
      if (rule.rule.action.requestHeaders?.length) set.requestHeaders = true
      if (rule.rule.action.responseHeaders?.length) set.responseHeaders = true
    }
    if (rule.late) {
      set.late.push(rule)
      continue
    }
    const token = rule.rule.condition.urlFilter !== undefined ? filterToken(rule.rule.condition.urlFilter) : null
    if (token) add(set.byToken, token, rule)
    else if (rule.hosts) for (const host of rule.hosts) add(set.byHost, host, rule)
    else if (rule.initiators) for (const host of rule.initiators) add(set.byInitiator, host, rule)
    else set.rest.push(rule)
  }
  return set
}

/** What a rule is matched against. */
interface Subject {
  url: string
  type: string
  method: string
  tabId: number
  host: string
  initiatorHost: string
  thirdParty: boolean
  tokens: string[]
  /** The host and each parent domain of it. */
  hostChain: string[]
  /** The initiator host and each parent domain of it. */
  initiatorChain: string[]
  responseHeaders?: Record<string, string[]>
}

function domainChain(host: string): string[] {
  const chain: string[] = []
  for (let h = host; h; ) {
    chain.push(h)
    const dot = h.indexOf('.')
    if (dot < 0) break
    h = h.slice(dot + 1)
  }
  return chain
}

function subject(url: string, type: string, method: string, tabId: number, initiator: string | undefined): Subject | null {
  const parsed = attempt(() => new URL(url))
  if (!parsed || !/^(https?|wss?):$/.test(parsed.protocol)) return null
  const host = parsed.hostname.toLowerCase()
  const from = initiator ? attempt(() => new URL(initiator)) : undefined
  const initiatorHost = from?.hostname.toLowerCase() ?? ''
  const m = method.toLowerCase()
  return {
    url,
    type,
    method: METHODS.includes(m) ? m : 'other',
    tabId,
    host,
    initiatorHost,
    // As in Chromium: a request nobody initiated counts as third-party.
    thirdParty: !from || !from.hostname || registrableDomain(parsed) !== registrableDomain(from),
    tokens: url.toLowerCase().match(/[a-z0-9%]+/g) ?? [],
    hostChain: domainChain(host),
    initiatorChain: domainChain(initiatorHost)
  }
}

const glob = (pattern: string, value: string): boolean => new RegExp(`^${pattern.split('*').map((part) => part.split('?').map(literal).join('.')).join('.*')}$`, 'i').test(value)
const headerHit = (conditions: HeaderCondition[] | undefined, headers: Record<string, string[]>): boolean =>
  !!conditions?.some((c) => {
    const name = Object.keys(headers).find((k) => k.toLowerCase() === c.header.toLowerCase())
    if (!name) return false
    const values = headers[name]
    if (c.excludedValues?.length && values.some((v) => c.excludedValues!.some((p) => glob(p, v)))) return false
    return !c.values?.length || values.some((v) => c.values!.some((p) => glob(p, v)))
  })

function matchesResource(c: Compiled, s: Subject): boolean {
  if (c.types ? !c.types.has(s.type) : c.notTypes ? c.notTypes.has(s.type) : s.type === 'main_frame') return false
  const party = c.rule.condition.domainType
  return !party || (party === 'thirdParty') === s.thirdParty
}

function ruleMatches(c: Compiled, s: Subject): boolean {
  if (!matchesResource(c, s)) return false
  if (c.methods && !c.methods.has(s.method)) return false
  if (c.notMethods?.has(s.method)) return false
  if (c.tabs && !c.tabs.has(s.tabId)) return false
  if (c.notTabs?.has(s.tabId)) return false
  if (c.hosts && !hostIn(c.hosts, s.host)) return false
  if (c.notHosts && hostIn(c.notHosts, s.host)) return false
  if (c.initiators && (!s.initiatorHost || !hostIn(c.initiators, s.initiatorHost))) return false
  if (c.notInitiators && s.initiatorHost && hostIn(c.notInitiators, s.initiatorHost)) return false
  if (c.kind === 'upgradeScheme' && !/^(http|ws):/i.test(s.url)) return false
  if (c.re === undefined) c.re = filterRegExp(c.rule.condition.urlFilter!, !!c.rule.condition.isUrlFilterCaseSensitive)
  if (c.re && !c.re.test(s.url)) return false
  if (c.late) {
    if (!s.responseHeaders) return false
    const { responseHeaders, excludedResponseHeaders } = c.rule.condition
    if (responseHeaders?.length && !headerHit(responseHeaders, s.responseHeaders)) return false
    if (excludedResponseHeaders?.length && headerHit(excludedResponseHeaders, s.responseHeaders)) return false
  }
  return true
}

function candidates(set: Ruleset, s: Subject, late: boolean): Compiled[] {
  if (late) return set.late
  let out = set.rest
  // Rules without a URL or domain index otherwise run even on every unrelated image or script.
  if (out.length && ALL_TYPES.includes(s.type)) {
    const key = s.thirdParty ? 'third:' + s.type : s.type
    const cached = set.restByType.get(key)
    if (cached) out = cached
    else {
      out = out.filter((rule) => matchesResource(rule, s))
      set.restByType.set(key, out)
    }
  }
  let own = false
  const take = (list: Compiled[] | undefined): void => {
    if (!list) return
    if (!own) {
      out = [...out]
      own = true
    }
    for (const rule of list) out.push(rule)
  }
  if (set.byToken.size) for (const token of s.tokens) take(set.byToken.get(token))
  if (set.byHost.size) for (const host of s.hostChain) take(set.byHost.get(host))
  if (set.byInitiator.size) for (const host of s.initiatorChain) take(set.byInitiator.get(host))
  // An address can repeat a rule's token or host.
  return own ? [...new Set(out)] : out
}

/** Chrome's order between rules of one priority. */
const RANK: Record<string, number> = { allow: 0, allowAllRequests: 1, block: 2, upgradeScheme: 3, redirect: 4 }

function redirectTarget(c: Compiled, url: string, extensionId: string): string | null {
  if (c.kind === 'upgradeScheme') return url.replace(/^http:/i, 'https:').replace(/^ws:/i, 'wss:')
  const r = c.rule.action.redirect ?? {}
  if (typeof r.url === 'string') return r.url
  if (typeof r.extensionPath === 'string') return `chrome-extension://${extensionId}${r.extensionPath}`
  if (typeof r.regexSubstitution === 'string' && c.re) {
    const template = r.regexSubstitution
    return url.replace(c.re, (...m: unknown[]) => {
      const groups = m.findIndex((x, i) => i > 0 && typeof x === 'number')
      return template.replace(/\\(\d)/g, (_all, n: string) => (Number(n) < groups && typeof m[Number(n)] === 'string' ? (m[Number(n)] as string) : ''))
    })
  }
  const t = r.transform as
    | { scheme?: string; host?: string; port?: string; path?: string; query?: string; fragment?: string; username?: string; password?: string; queryTransform?: { removeParams?: string[]; addOrReplaceParams?: { key: string; value: string; replaceOnly?: boolean }[] } }
    | undefined
  if (!t) return null
  const u = attempt(() => new URL(url))
  if (!u) return null
  if (t.scheme) u.protocol = `${t.scheme}:`
  if (t.host) u.hostname = t.host
  if (t.port !== undefined) u.port = t.port
  if (t.path !== undefined) u.pathname = t.path
  if (t.query !== undefined) u.search = t.query
  else if (t.queryTransform) {
    const remove = new Set(t.queryTransform.removeParams ?? [])
    let pairs = u.search
      .slice(1)
      .split('&')
      .filter(Boolean)
      .map((pair) => {
        const eq = pair.indexOf('=')
        return eq < 0 ? [pair, null] : [pair.slice(0, eq), pair.slice(eq + 1)]
      }) as [string, string | null][]
    pairs = pairs.filter(([key]) => !remove.has(key))
    for (const { key, value, replaceOnly } of t.queryTransform.addOrReplaceParams ?? []) {
      const k = encodeURIComponent(key)
      const v = encodeURIComponent(value)
      const at = pairs.filter(([name]) => name === k || name === key)
      if (at.length) for (const pair of at) pair[1] = v
      else if (!replaceOnly) pairs.push([k, v])
    }
    u.search = pairs.map(([key, value]) => (value === null ? key : `${key}=${value}`)).join('&')
  }
  if (t.fragment !== undefined) u.hash = t.fragment
  if (t.username !== undefined) u.username = t.username
  if (t.password !== undefined) u.password = t.password
  return u.href
}

/** Applies header rules, highest priority first: what a rule removed stays removed, and what one set can only be added to. */
function applyHeaderOps<V>(rules: Compiled[], pick: (c: Compiled) => HeaderOp[] | undefined, headers: Record<string, V>, write: { set(value: string): V; append(old: V | undefined, value: string): V }): boolean {
  const done = new Map<string, string>()
  let changed = false
  const drop = (name: string): void => {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name) delete headers[key]
  }
  for (const rule of rules) {
    for (const op of pick(rule) ?? []) {
      const name = op.header.toLowerCase()
      const state = done.get(name)
      if (op.operation === 'remove') {
        if (state) continue
        drop(name)
        done.set(name, 'removed')
      } else if (op.operation === 'set') {
        if (state) continue
        drop(name)
        headers[op.header] = write.set(op.value ?? '')
        done.set(name, 'set')
      } else {
        if (state === 'removed') continue
        const key = Object.keys(headers).find((k) => k.toLowerCase() === name)
        headers[key ?? op.header] = write.append(key ? headers[key] : undefined, op.value ?? '')
        done.set(name, state ?? 'appended')
      }
      changed = true
    }
  }
  return changed
}

// ---------------------------------------------------------------------------

interface Listener {
  key: string
  event: string
  extensionId: string
  urls: ((url: string) => boolean)[]
  types: Set<string> | null
  tabId?: number
  windowId?: number
  spec: Set<string>
  blocking: boolean
  host?: WebContents
}
interface Wait {
  extensionId: string
  event: string
  owner?: WebContents
  left: Set<string>
  answers: Json[]
  done(answers: Json[]): void
  timer: NodeJS.Timeout
}

type LoginHandler = (wc: WebContents, details: Electron.AuthenticationResponseDetails, authInfo: Electron.AuthInfo) => Promise<LoginAnswer> | undefined
const loginHandlers = new WeakMap<Electron.Session, LoginHandler>()
app.on('login', (event, wc, details, authInfo, callback) => {
  if (!wc || wc.isDestroyed() || event.defaultPrevented) return
  event.preventDefault()
  requestLogin(wc, details, authInfo, callback, loginHandlers.get(wc.session)?.(wc, details, authInfo))
})

export function setupNet(api: ExtApi): void {
  const { ses } = api
  const hub = requestHub(ses)

  const loaded = new Map<string, Electron.Extension>()
  const version = (extension: Electron.Extension): number => (extension.manifest as { manifest_version?: number }).manifest_version ?? 2

  // -------------------------------------------------------------------------
  // The request
  // -------------------------------------------------------------------------

  const views = new Map<number, View>()
  const pendingHeaders = new Map<string, Verdict[]>()
  const requestOwners = new WeakMap<WebContents, { pending: number; close(): void }>()
  const releaseOwner = (wc?: WebContents): void => {
    if (!wc) return
    const owner = requestOwners.get(wc)
    if (owner && --owner.pending === 0) {
      wc.off('destroyed', owner.close)
      requestOwners.delete(wc)
    }
  }
  const finishRequest = (id: number): void => {
    releaseOwner(views.get(id)?.wc)
    views.delete(id)
    pendingHeaders.delete(String(id))
  }
  const clearRequests = (): void => {
    for (const v of views.values()) releaseOwner(v.wc)
    views.clear()
    pendingHeaders.clear()
  }
  const watchOwner = (wc: WebContents): void => {
    const owner = requestOwners.get(wc)
    if (owner) {
      owner.pending++
      return
    }
    // A page can disappear before the network service reports an aborted request.
    const close = (): void => {
      requestOwners.delete(wc)
      for (const [id, v] of views) if (v.wc === wc) finishRequest(id)
      for (const wait of waits.values()) if (wait.owner === wc) wait.done([])
    }
    requestOwners.set(wc, { pending: 1, close })
    wc.once('destroyed', close)
  }
  const nodeOf = (frame: WebFrameMain): number => attempt(() => frame.frameTreeNodeId) ?? -1
  const view = (raw: Raw, remember = true): View => {
    const known = views.get(raw.id)
    if (known) {
      // A redirect goes on under the same id.
      known.url = raw.url
      known.method = raw.method
      return known
    }
    const type = TYPES[raw.resourceType] ?? 'other'
    const wc = raw.webContents && !raw.webContents.isDestroyed() ? raw.webContents : undefined
    const frame = attempt(() => raw.frame) ?? undefined
    const chain: number[] = []
    for (let f: WebFrameMain | null | undefined = frame, depth = 0; f && depth < 30; f = attempt(() => f!.parent), depth++) chain.push(nodeOf(f))
    let frameId = -1
    let parentFrameId = -1
    if (type === 'main_frame') frameId = 0
    else if (chain.length) {
      frameId = chain.length === 1 ? 0 : chain[0]
      parentFrameId = chain.length === 1 ? -1 : chain.length === 2 ? 0 : chain[1]
    }
    const initiator = raw.initiatorOrigin && raw.initiatorOrigin !== 'null' ? raw.initiatorOrigin : undefined
    const made: View = { id: String(raw.id), url: raw.url, method: raw.method, type, tabId: wc && tabs.tabForWebContents(wc) ? wc.id : -1, frameId, parentFrameId, wc, browser: !raw.webContents && !raw.initiatorOrigin && type !== 'main_frame' && type !== 'sub_frame', chain: type === 'main_frame' ? chain.slice(-1) : chain, ...(initiator ? { initiator } : {}) }
    if (remember) {
      if (wc) watchOwner(wc)
      views.set(raw.id, made)
      if (views.size > 4000) finishRequest(views.keys().next().value!)
    }
    return made
  }
  // -------------------------------------------------------------------------
  // Web accessible resources
  // -------------------------------------------------------------------------

  // Chrome lets a web page (and a content script, which asks as its page) load only the files an extension lists under
  // `web_accessible_resources`. Electron checks this in the browser process alone, and there every file of an
  // extension that has a `devtools_page` passes (React DevTools and the like could be read by any site).
  type Opened = (path: string, origin: string) => boolean
  const accessible = new Map<string, Opened>()
  const fileGlob = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/^\//, '').split('*').map(literal).join('.*')}$`)
  const texts = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [])
  const webAccessible = (extension: Electron.Extension): Opened => {
    const known = accessible.get(extension.id)
    if (known) return known
    const declared = (extension.manifest as { web_accessible_resources?: unknown }).web_accessible_resources
    const groups: { files: RegExp[]; open(origin: string): boolean }[] = []
    if (Array.isArray(declared) && version(extension) < 3) groups.push({ files: texts(declared).map(fileGlob), open: () => true })
    else if (Array.isArray(declared)) {
      for (const entry of declared as { resources?: unknown; matches?: unknown; extension_ids?: unknown }[]) {
        if (!entry || typeof entry !== 'object') continue
        const sites = texts(entry.matches).map((pattern) => patternTest(pattern))
        const ids = texts(entry.extension_ids)
        groups.push({
          files: texts(entry.resources).map(fileGlob),
          open: (origin) => (origin.startsWith('chrome-extension://') ? ids.includes('*') || ids.includes(origin.slice(19)) : sites.some((test) => test?.(`${origin}/`)))
        })
      }
    }
    const test: Opened = (path, origin) => groups.some((group) => group.open(origin) && group.files.some((file) => file.test(path)))
    accessible.set(extension.id, test)
    return test
  }
  hub.set(
    'beforeRequest',
    'extension-resources',
    (raw) => {
      if (!raw.url.startsWith('chrome-extension://') || raw.resourceType === 'mainFrame' || raw.resourceType === 'subFrame') return
      const origin = attempt(() => raw.frame?.origin)
      const url = attempt(() => new URL(raw.url))
      // OpenArc's content shim holds the key its content scripts reach the browser with: nobody but the extension reads it,
      // whatever its manifest opens to the web.
      if (url && url.pathname === `/${CONTENT_SHIM}`) {
        const asker = raw.initiatorOrigin ?? origin
        return asker && asker !== `chrome-extension://${url.host}` ? { cancel: true } : undefined
      }
      // Only what a site's page (or another extension's) asks for: the extension's own pages, DevTools and the browser pass.
      if (!origin || !/^(https?|chrome-extension):/.test(origin)) return
      if (!url || origin === `chrome-extension://${url.host}`) return
      const extension = loaded.get(url.host)
      if (!extension) return
      const path = attempt(() => decodeURIComponent(url.pathname.slice(1))) ?? url.pathname.slice(1)
      if (!webAccessible(extension)(path, origin)) return { cancel: true }
    },
    ['chrome-extension://*/*']
  )

  /** An extension never sees another extension's requests, the store's, or what the browser asks for itself (search suggestions, Translate, updates), as in Chrome. */
  const hidden = (extensionId: string, v: View): boolean => !!v.browser || HIDDEN.test(v.url) || (!!v.initiator && v.initiator.startsWith('chrome-extension://') && v.initiator !== `chrome-extension://${extensionId}`)

  // -------------------------------------------------------------------------
  // declarativeNetRequest: state
  // -------------------------------------------------------------------------

  const saved = api.file<Record<string, Saved>>('extension-dnr.json', {})
  const rules = new Map<string, ExtRules>()
  let anyRules = false
  let anyRequestHeaders = false
  let anyLate = false
  const activeSets = (ext: ExtRules): Ruleset[] => {
    const out: Ruleset[] = []
    for (const s of ext.statics.values()) if (s.enabled && s.ruleset) out.push(s.ruleset)
    if (ext.dynamic.rules.length) out.push(ext.dynamic)
    if (ext.session.rules.length) out.push(ext.session)
    return out
  }
  const recount = (): void => {
    anyRules = anyRequestHeaders = anyLate = false
    for (const ext of rules.values()) {
      for (const set of activeSets(ext)) {
        if (set.rules.length) anyRules = true
        if (set.requestHeaders) anyRequestHeaders = true
        if (set.responseHeaders || set.late.length) anyLate = true
      }
    }
    sync()
  }
  const compileAll = (list: unknown, rulesetId: string, extension: Electron.Extension): Compiled[] => {
    const out: Compiled[] = []
    const seen = new Set<number>()
    let skipped = 0
    for (const rule of Array.isArray(list) ? (list as Rule[]) : []) {
      try {
        const compiled = compileRule(rule, rulesetId)
        if (seen.has(compiled.id)) throw ruleError(compiled.id, 'does not have a unique ID.')
        seen.add(compiled.id)
        out.push(compiled)
      } catch (err) {
        // As Chrome does with a packed ruleset: a rule it can't read is left out, the rest apply.
        if (!skipped++) console.warn(`${extension.name}: rule skipped in ruleset ${rulesetId}: ${(err as Error).message}`)
      }
    }
    if (skipped > 1) console.warn(`${extension.name}: ${skipped} rules skipped in ruleset ${rulesetId}`)
    return out
  }
  const loadStatic = (ext: ExtRules, set: StaticSet): Promise<void> =>
    (set.loading ??= readFile(join(ext.extension.path, set.path), 'utf8')
      .then((text) => {
        if (api.disposed || rules.get(ext.extension.id) !== ext) return
        set.ruleset = buildRuleset(set.id, compileAll(JSON.parse(text), set.id, ext.extension))
      })
      .catch((err: Error) => {
        if (api.disposed || rules.get(ext.extension.id) !== ext) return
        console.warn(`${ext.extension.name}: ruleset ${set.id} not loaded: ${err.message}`)
        set.ruleset = buildRuleset(set.id, [])
      })
      .then(() => {
        if (!api.disposed && rules.get(ext.extension.id) === ext) recount()
      }))
  const mayRule = (extension: Electron.Extension): boolean => api.has(extension, 'declarativeNetRequest') || api.has(extension, 'declarativeNetRequestWithHostAccess')
  const adopt = (extension: Electron.Extension): void => {
    loaded.set(extension.id, extension)
    accessible.delete(extension.id)
    const manifest = extension.manifest as { declarative_net_request?: { rule_resources?: { id: string; enabled: boolean; path: string }[] } }
    if (!mayRule(extension)) return
    const state = saved.data[extension.id] ?? {}
    // As in Chrome, choices about the packaged rules last until an update. Dynamic rules and the badge stay.
    if (saved.data[extension.id] && state.version !== extension.version) {
      if (state.version) {
        delete state.enabled
        delete state.disabledRules
      }
      state.version = extension.version
      saved.save()
    }
    const ext: ExtRules = {
      extension,
      statics: new Map(),
      dynamic: buildRuleset('_dynamic', compileAll(state.dynamic, '_dynamic', extension)),
      session: buildRuleset('_session', []),
      disabled: new Map(Object.entries(state.disabledRules ?? {}).map(([id, ids]) => [id, new Set(ids)])),
      hostOnly: !api.has(extension, 'declarativeNetRequest'),
      badge: !!state.badge,
      matched: []
    }
    for (const resource of manifest.declarative_net_request?.rule_resources ?? []) {
      if (!resource || typeof resource.id !== 'string' || typeof resource.path !== 'string' || resource.id.startsWith('_')) continue
      const set: StaticSet = { id: resource.id, path: resource.path, enabled: state.enabled?.[resource.id] ?? !!resource.enabled, ruleset: null, loading: null }
      ext.statics.set(set.id, set)
      if (set.enabled) void loadStatic(ext, set)
    }
    rules.set(extension.id, ext)
    recount()
  }
  const clearPendingHeaders = (extensionId?: string): void => {
    if (!extensionId) return pendingHeaders.clear()
    for (const [id, pending] of pendingHeaders) {
      const keep = pending.filter(verdict => verdict.ext.extension.id !== extensionId)
      if (!keep.length) pendingHeaders.delete(id)
      else if (keep.length !== pending.length) pendingHeaders.set(id, keep)
    }
  }
  ses.extensions.on('extension-loaded', (_e, extension) => adopt(extension))
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    loaded.delete(extension.id)
    accessible.delete(extension.id)
    rules.delete(extension.id)
    clearPendingHeaders(extension.id)
    forgetListeners(l => l.extensionId === extension.id)
    recount()
  })
  api.onForget((id) => {
    if (!saved.data[id]) return
    delete saved.data[id]
    saved.save()
  })

  // -------------------------------------------------------------------------
  // declarativeNetRequest: matching
  // -------------------------------------------------------------------------

  /** `allowAllRequests` rules a frame's document matched, by extension: they cover everything the frame then loads. */
  const frameAllows = new WeakMap<WebContents, Map<number, Map<string, { priority: number; rule: Compiled }>>>()
  const counts = new WeakMap<WebContents, Map<string, number>>()
  const badgeTimers = new Map<string, NodeJS.Timeout>()

  interface Verdict {
    ext: ExtRules
    /** The rule that decides the request, if any. */
    action: Compiled | null
    allowPriority: number
    modify: Compiled[]
  }
  const judge = (ext: ExtRules, s: Subject, v: View | null, late: boolean): Verdict => {
    let action: Compiled | null = null
    const modify: Compiled[] = []
    for (const set of activeSets(ext)) {
      const off = ext.disabled.get(set.id)
      for (const rule of candidates(set, s, late)) {
        if (off?.has(rule.id) || !ruleMatches(rule, s)) continue
        if (rule.kind === 'modifyHeaders') modify.push(rule)
        else if (!action || rule.priority > action.priority || (rule.priority === action.priority && RANK[rule.kind] < RANK[action.kind])) action = rule
      }
    }
    let allowPriority = action && (action.kind === 'allow' || action.kind === 'allowAllRequests') ? action.priority : 0
    // What an ancestor frame's document was allowed counts for this request too.
    if (v?.wc && s.type !== 'main_frame') {
      const frames = frameAllows.get(v.wc)
      for (const node of frames ? (s.type === 'sub_frame' ? v.chain.slice(1) : v.chain) : []) {
        const allowed = frames!.get(node)?.get(ext.extension.id)
        if (!allowed) continue
        if (!action || allowed.priority >= action.priority) action = allowed.rule
        allowPriority = Math.max(allowPriority, allowed.priority)
      }
    }
    return { ext, action, allowPriority, modify: modify.filter((rule) => rule.priority > allowPriority).sort((a, b) => b.priority - a.priority) }
  }
  const mayTouch = (extension: Electron.Extension, v: View): boolean => api.canAccess(extension, v.url) && (!v.initiator || !/^https?:/.test(v.initiator) || v.type === 'main_frame' || api.canAccess(extension, v.initiator))
  const report = (ext: ExtRules, rule: Compiled, v: View): void => {
    const info = { ruleId: rule.id, rulesetId: rule.rulesetId }
    ext.matched.push({ rule: info, timeStamp: Date.now(), tabId: v.tabId })
    if (ext.matched.length > 1000) ext.matched.splice(0, 200)
    if (!api.has(ext.extension, 'declarativeNetRequestFeedback') || !api.listening('declarativeNetRequest.onRuleMatchedDebug').includes(ext.extension.id)) return
    api.send(ext.extension.id, 'declarativeNetRequest.onRuleMatchedDebug', {
      rule: info,
      request: { requestId: v.id, url: v.url, method: v.method, type: v.type, tabId: v.tabId, frameId: v.frameId, parentFrameId: v.parentFrameId, ...(v.initiator ? { initiator: v.initiator } : {}), ...(v.frameId >= 0 ? { documentLifecycle: 'active', frameType: v.frameId === 0 ? 'outermost_frame' : 'sub_frame' } : {}) }
    })
  }
  const setBadge = (ext: ExtRules, wc: WebContents, text: string): void => {
    const set = api.handlerFor('action.setBadgeText')
    if (!set || wc.isDestroyed()) return
    void Promise.resolve()
      .then(() => set({ type: 'frame', sender: wc, extension: ext.extension }, { tabId: wc.id, text }))
      .catch(() => undefined)
  }
  const counted = (ext: ExtRules, v: View, by = 1): void => {
    if (!v.wc || v.tabId < 0) return
    const wc = v.wc
    let per = counts.get(wc)
    if (!per) counts.set(wc, (per = new Map()))
    per.set(ext.extension.id, Math.max(0, (per.get(ext.extension.id) ?? 0) + by))
    if (!ext.badge) return
    const key = `${ext.extension.id}:${wc.id}`
    if (badgeTimers.has(key)) return
    badgeTimers.set(
      key,
      setTimeout(() => {
        badgeTimers.delete(key)
        const n = counts.get(wc)?.get(ext.extension.id) ?? 0
        if (ext.badge) setBadge(ext, wc, n ? String(n) : '')
      }, 300)
    )
  }

  /** Header rules that matched a request, kept until its headers go out and come back. */
  const dnrBeforeRequest = (v: View): { cancel?: boolean; redirectURL?: string } | null => {
    const s = subject(v.url, v.type, v.method, v.tabId, v.initiator)
    if (!s) return null
    if (v.wc && v.type === 'main_frame') {
      frameAllows.delete(v.wc)
      counts.delete(v.wc)
    } else if (v.wc && v.type === 'sub_frame' && v.chain.length) frameAllows.get(v.wc)?.delete(v.chain[0])
    let cancel = false
    let redirectURL: string | undefined
    const header: Verdict[] = []
    for (const ext of rules.values()) {
      if (hidden(ext.extension.id, v)) continue
      const access = mayTouch(ext.extension, v)
      if (ext.hostOnly && !access) continue
      const verdict = judge(ext, s, v, false)
      const { action } = verdict
      if (action) {
        if (action.kind === 'block') {
          cancel = true
          report(ext, action, v)
          counted(ext, v)
        } else if (action.kind === 'redirect' || action.kind === 'upgradeScheme') {
          const target = access || action.kind === 'upgradeScheme' ? redirectTarget(action, v.url, ext.extension.id) : null
          if (target && target !== v.url && URL.canParse(target)) {
            redirectURL ??= target
            report(ext, action, v)
            counted(ext, v)
          }
        } else {
          report(ext, action, v)
          if (action.kind === 'allowAllRequests' && v.wc && v.chain.length && (v.type === 'main_frame' || v.type === 'sub_frame') && action.rule.action.type === 'allowAllRequests') {
            let frames = frameAllows.get(v.wc)
            if (!frames) frameAllows.set(v.wc, (frames = new Map()))
            let byExtension = frames.get(v.chain[0])
            if (!byExtension) frames.set(v.chain[0], (byExtension = new Map()))
            byExtension.set(ext.extension.id, { priority: action.priority, rule: action })
          }
        }
      }
      if (verdict.modify.length && access) header.push(verdict)
    }
    if (header.length && !cancel) {
      pendingHeaders.set(v.id, header)
      if (pendingHeaders.size > 4000) pendingHeaders.delete(pendingHeaders.keys().next().value!)
    } else pendingHeaders.delete(v.id)
    return cancel ? { cancel: true } : redirectURL ? { redirectURL } : null
  }
  const dnrRequestHeaders = (v: View, headers: Record<string, string>): Record<string, string> | null => {
    const verdicts = pendingHeaders.get(v.id)
    if (!verdicts) return null
    const next = { ...headers }
    let changed = false
    for (const verdict of verdicts) {
      const with_ = verdict.modify.filter((rule) => rule.rule.action.requestHeaders?.length)
      if (!with_.length) continue
      if (applyHeaderOps(with_, (c) => c.rule.action.requestHeaders, next, { set: (value) => value, append: (old, value) => (old ? `${old}, ${value}` : value) })) changed = true
      for (const rule of with_) report(verdict.ext, rule, v)
    }
    return changed ? next : null
  }
  const dnrResponseHeaders = (v: View, headers: Record<string, string[]>): { cancel?: boolean; responseHeaders?: Record<string, string[]> } | null => {
    const verdicts = [...(pendingHeaders.get(v.id) ?? [])]
    pendingHeaders.delete(v.id)
    let cancel = false
    if (anyLate) {
      const s = subject(v.url, v.type, v.method, v.tabId, v.initiator)
      if (s) {
        s.responseHeaders = headers
        for (const ext of rules.values()) {
          if (!activeSets(ext).some((set) => set.late.length) || hidden(ext.extension.id, v)) continue
          const access = mayTouch(ext.extension, v)
          if (ext.hostOnly && !access) continue
          const verdict = judge(ext, s, v, true)
          if (verdict.action?.kind === 'block') {
            cancel = true
            report(ext, verdict.action, v)
            counted(ext, v)
          } else if (verdict.action) report(ext, verdict.action, v)
          if (verdict.modify.length && access) verdicts.push(verdict)
        }
      }
    }
    if (cancel) return { cancel: true }
    if (!verdicts.length) return null
    const next = { ...headers }
    let changed = false
    for (const verdict of verdicts) {
      const with_ = verdict.modify.filter((rule) => rule.rule.action.responseHeaders?.length)
      if (!with_.length) continue
      if (applyHeaderOps(with_, (c) => c.rule.action.responseHeaders, next, { set: (value) => [value], append: (old, value) => [...(old ?? []), value] })) changed = true
      for (const rule of with_) if (!rule.rule.action.requestHeaders?.length || rule.late) report(verdict.ext, rule, v)
    }
    return changed ? { responseHeaders: next } : null
  }

  // -------------------------------------------------------------------------
  // declarativeNetRequest: the API
  // -------------------------------------------------------------------------

  const mine = ({ extension }: ApiEvent): ExtRules => {
    const ext = rules.get(extension.id)
    if (!ext) throw new Error('This extension has no declarativeNetRequest permission.')
    return ext
  }
  const persist = (ext: ExtRules): void => {
    const enabled: Record<string, boolean> = {}
    for (const set of ext.statics.values()) enabled[set.id] = set.enabled
    saved.data[ext.extension.id] = { version: ext.extension.version, badge: ext.badge, dynamic: ext.dynamic.rules.map((c) => c.rule), enabled, disabledRules: Object.fromEntries([...ext.disabled].filter(([, ids]) => ids.size).map(([id, ids]) => [id, [...ids]])) }
    saved.save()
  }
  const filtered = (set: Ruleset, filter?: { ruleIds?: number[] }): Rule[] => set.rules.filter((c) => !Array.isArray(filter?.ruleIds) || filter!.ruleIds!.includes(c.id)).map((c) => c.rule)
  const update = (ext: ExtRules, which: 'dynamic' | 'session', options: { removeRuleIds?: number[]; addRules?: Rule[] } = {}): void => {
    const id = which === 'dynamic' ? '_dynamic' : '_session'
    const remove = new Set(options.removeRuleIds ?? [])
    const kept = ext[which].rules.filter((c) => !remove.has(c.id))
    const ids = new Set(kept.map((c) => c.id))
    const added: Compiled[] = []
    for (const rule of options.addRules ?? []) {
      const compiled = compileRule(JSON.parse(JSON.stringify(rule)) as Rule, id)
      if (ids.has(compiled.id)) throw ruleError(compiled.id, 'does not have a unique ID.')
      ids.add(compiled.id)
      added.push(compiled)
    }
    const next = [...kept, ...added]
    if (next.length > LIMITS[which]) throw new Error(which === 'dynamic' ? 'Dynamic rule count exceeded.' : 'Session rule count exceeded.')
    if (next.filter((c) => c.rule.condition.regexFilter !== undefined).length > LIMITS.regex) throw new Error(which === 'dynamic' ? 'Dynamic rule count for regex rules exceeded.' : 'Session rule count for regex rules exceeded.')
    ext[which] = buildRuleset(id, next)
    if (which === 'dynamic') persist(ext)
    recount()
  }
  api.handle('declarativeNetRequest.getDynamicRules', (event, filter?: { ruleIds?: number[] }) => filtered(mine(event).dynamic, filter))
  api.handle('declarativeNetRequest.getSessionRules', (event, filter?: { ruleIds?: number[] }) => filtered(mine(event).session, filter))
  api.handle('declarativeNetRequest.updateDynamicRules', (event, options) => update(mine(event), 'dynamic', options))
  api.handle('declarativeNetRequest.updateSessionRules', (event, options) => update(mine(event), 'session', options))
  api.handle('declarativeNetRequest.getEnabledRulesets', (event) => [...mine(event).statics.values()].filter((s) => s.enabled).map((s) => s.id))
  api.handle('declarativeNetRequest.updateEnabledRulesets', async (event, options: { disableRulesetIds?: string[]; enableRulesetIds?: string[] } = {}) => {
    const ext = mine(event)
    const named = [...(options.disableRulesetIds ?? []), ...(options.enableRulesetIds ?? [])]
    const unknown = named.find((id) => !ext.statics.has(id))
    if (unknown !== undefined) throw new Error(`Invalid ruleset id: ${unknown}.`)
    for (const id of options.disableRulesetIds ?? []) ext.statics.get(id)!.enabled = false
    // A ruleset named in both lists ends up enabled.
    const loading: Promise<void>[] = []
    for (const id of options.enableRulesetIds ?? []) {
      const set = ext.statics.get(id)!
      set.enabled = true
      loading.push(loadStatic(ext, set))
    }
    await Promise.all(loading)
    persist(ext)
    recount()
  })
  api.handle('declarativeNetRequest.getAvailableStaticRuleCount', (event) => {
    let used = 0
    for (const set of mine(event).statics.values()) if (set.enabled) used += set.ruleset?.rules.length ?? 0
    return Math.max(0, LIMITS.staticPool - used)
  })
  const staticSet = (ext: ExtRules, id: unknown): StaticSet => {
    const set = typeof id === 'string' ? ext.statics.get(id) : undefined
    if (!set) throw new Error(`Invalid ruleset id: ${id}.`)
    return set
  }
  api.handle('declarativeNetRequest.getDisabledRuleIds', (event, options: { rulesetId?: string } = {}) => {
    const ext = mine(event)
    return [...(ext.disabled.get(staticSet(ext, options.rulesetId).id) ?? [])].sort((a, b) => a - b)
  })
  api.handle('declarativeNetRequest.updateStaticRules', (event, options: { rulesetId?: string; disableRuleIds?: number[]; enableRuleIds?: number[] } = {}) => {
    const ext = mine(event)
    const set = staticSet(ext, options.rulesetId)
    const off = new Set(ext.disabled.get(set.id) ?? [])
    for (const id of options.disableRuleIds ?? []) off.add(id)
    for (const id of options.enableRuleIds ?? []) off.delete(id)
    if (off.size > 5000) throw new Error('The number of disabled static rules exceeds the disabled rule count limit.')
    ext.disabled.set(set.id, off)
    persist(ext)
  })
  api.handle('declarativeNetRequest.isRegexSupported', (_event, options: { regex?: string; isCaseSensitive?: boolean } = {}) =>
    re2(options.regex ?? '', options.isCaseSensitive !== false) ? { isSupported: true } : { isSupported: false, reason: 'syntaxError' }
  )
  api.handle('declarativeNetRequest.testMatchOutcome', (event, request: { url?: string; initiator?: string; type?: string; method?: string; tabId?: number; responseHeaders?: Record<string, string[]> } = {}) => {
    const ext = mine(event)
    if (typeof request.url !== 'string' || !URL.canParse(request.url)) throw new Error('Invalid URL.')
    const s = subject(request.url, request.type ?? 'other', request.method ?? 'get', request.tabId ?? -1, request.initiator)
    if (!s) return { matchedRules: [] }
    const early = judge(ext, s, null, false)
    const out = [...(early.action ? [early.action] : []), ...(early.action?.kind === 'block' || early.action?.kind === 'redirect' || early.action?.kind === 'upgradeScheme' ? [] : early.modify)]
    if (request.responseHeaders && !(early.action && ['block', 'redirect', 'upgradeScheme'].includes(early.action.kind))) {
      s.responseHeaders = request.responseHeaders
      const late = judge(ext, s, null, true)
      out.push(...(late.action ? [late.action] : []), ...late.modify)
    }
    return { matchedRules: out.map((c) => ({ ruleId: c.id, rulesetId: c.rulesetId })) }
  })
  api.handle('declarativeNetRequest.getMatchedRules', (event, filter: { tabId?: number; minTimeStamp?: number } = {}) => {
    const ext = mine(event)
    if (!api.has(ext.extension, 'declarativeNetRequestFeedback') && typeof filter?.tabId !== 'number') throw new Error('The extension must have the declarativeNetRequestFeedback permission or have activeTab granted for the specified tab ID.')
    return { rulesMatchedInfo: ext.matched.filter((m) => (typeof filter?.tabId !== 'number' || m.tabId === filter.tabId) && (typeof filter?.minTimeStamp !== 'number' || m.timeStamp >= filter.minTimeStamp)) }
  })
  api.handle('declarativeNetRequest.setExtensionActionOptions', (event, options: { displayActionCountAsBadgeText?: boolean; tabUpdate?: { tabId: number; increment: number } } = {}) => {
    const ext = mine(event)
    if (typeof options.displayActionCountAsBadgeText === 'boolean' && options.displayActionCountAsBadgeText !== ext.badge) {
      ext.badge = options.displayActionCountAsBadgeText
      persist(ext)
      for (const wc of tabs.allWebContents()) {
        if (wc.session !== ses) continue
        const n = counts.get(wc)?.get(ext.extension.id) ?? 0
        if (ext.badge ? n : true) setBadge(ext, wc, ext.badge && n ? String(n) : '')
      }
    }
    const tab = options.tabUpdate
    if (tab && typeof tab.tabId === 'number' && typeof tab.increment === 'number') {
      const wc = tabs.allWebContents().find(w => w.id === tab.tabId && w.session === ses)
      if (!wc) throw new Error(`No tab with id: ${tab.tabId}.`)
      counted(ext, { id: '', url: '', method: '', type: '', tabId: wc.id, frameId: 0, parentFrameId: -1, wc, chain: [] }, tab.increment)
    }
  })

  // -------------------------------------------------------------------------
  // webRequest: listeners
  // -------------------------------------------------------------------------

  const listeners = new Map<string, Map<string, Listener>>()
  const waits = new Map<string, Wait>()
  api.onAccessChanged(id => {
    clearPendingHeaders(id)
    const extension = id && loaded.get(id)
    if (extension && mayRule(extension) !== rules.has(id)) {
      if (rules.delete(id)) recount()
      else adopt(extension)
    }
    for (const wait of waits.values()) if (!id || id === wait.extensionId) wait.done([])
  })
  let tokens = 0
  const watched = new WeakSet<WebContents>()
  // Workers in different extensions generate identical listener keys on startup.
  const listenerKey = (id: string, key: string): string => `${id}:${key}`
  const removeListener = (map: Map<string, Listener>, listener: Listener): void => {
    map.delete(listenerKey(listener.extensionId, listener.key))
    for (const wait of waits.values()) {
      if (wait.extensionId !== listener.extensionId || wait.event !== listener.event) continue
      if (wait.left.delete(listener.key) && !wait.left.size) wait.done(wait.answers)
    }
  }
  const forgetListeners = (matches: (l: Listener) => boolean): void => {
    for (const map of listeners.values()) for (const l of map.values()) if (matches(l)) removeListener(map, l)
  }

  api.handle('webRequest.addListener', (event, name: string, key: string, filter: { urls?: string[]; types?: string[]; tabId?: number; windowId?: number } = {}, spec: string[] = []) => {
    const { extension } = event
    if (name !== 'onAuthRequired' && !WR_EVENTS[name]) throw new Error(`webRequest.${name} is not an event.`)
    const wants = new Set(Array.isArray(spec) ? spec : [])
    const blocking = wants.has('blocking') || wants.has('asyncBlocking')
    if (blocking) {
      const allowed = name === 'onAuthRequired' ? api.has(extension, 'webRequestAuthProvider') || api.has(extension, 'webRequestBlocking') : version(extension) < 3 && api.has(extension, 'webRequestBlocking')
      if (!allowed) throw new Error('You do not have permission to use blocking webRequest listeners. Be sure to declare the webRequestBlocking permission in your manifest. Note that webRequestBlocking is only allowed for extensions that are installed using ExtensionInstallForcelist.')
    }
    const urls: ((url: string) => boolean)[] = []
    for (const pattern of Array.isArray(filter.urls) ? filter.urls : []) {
      const test = patternTest(pattern)
      if (!test) throw new Error(`'${pattern}' is not a valid URL pattern.`)
      urls.push(test)
    }
    const host = event.type === 'frame' ? (event.sender as WebContents) : undefined
    let map = listeners.get(name)
    if (!map) listeners.set(name, (map = new Map()))
    map.set(listenerKey(extension.id, key), { key, event: name, extensionId: extension.id, urls, types: Array.isArray(filter.types) && filter.types.length ? new Set(filter.types) : null, tabId: typeof filter.tabId === 'number' ? filter.tabId : undefined, windowId: typeof filter.windowId === 'number' ? filter.windowId : undefined, spec: wants, blocking, host })
    if (host && !watched.has(host)) {
      watched.add(host)
      const detach = (): void => {
        if (api.disposed) return
        forgetListeners(l => l.host === host)
        sync()
      }
      host.on('did-navigate', detach)
      host.on('render-process-gone', detach)
      host.once('destroyed', detach)
    }
    sync()
  })
  api.handle('webRequest.removeListener', ({ extension }, name: string, key: string) => {
    const map = listeners.get(name)
    const listener = map?.get(listenerKey(extension.id, key))
    if (!map || !listener) return
    removeListener(map, listener)
    sync()
  })
  api.handle('webRequest.reply', ({ extension }, token: string, key: string, response: Json | null) => {
    const wait = waits.get(token)
    if (!wait || wait.extensionId !== extension.id || !wait.left.delete(key)) return
    if (response && typeof response === 'object') wait.answers.push(response)
    if (!wait.left.size) wait.done(wait.answers)
  })
  // Requests always come through here; there is no cache of decisions to flush.
  api.handle('webRequest.handlerBehaviorChanged', () => undefined)

  const windowOf = (v: View): number | undefined => {
    const tab = v.wc && tabs.tabForWebContents(v.wc)
    return tab ? windows.forTab(tab.id)?.id : undefined
  }
  /**
   * Sends a webRequest event to the listeners it is for. When some of them are blocking, the promise of their answers.
   * `extras`: the event's own fields, given the `extraInfoSpec` words the listeners asked with.
   */
  const dispatch = (name: string, v: View, raw: { timestamp?: number }, extras: (wants: Set<string>) => Json): Promise<Json[]> | null => {
    const map = listeners.get(name)
    if (!map?.size) return null
    const hits = new Map<string, Listener[]>()
    for (const l of map.values()) {
      if (l.types && !l.types.has(v.type)) continue
      if (l.tabId !== undefined && l.tabId !== v.tabId) continue
      if (l.urls.length && !l.urls.some((test) => test(v.url))) continue
      if (l.windowId !== undefined && l.windowId !== windowOf(v)) continue
      const list = hits.get(l.extensionId)
      if (list) list.push(l)
      else hits.set(l.extensionId, [l])
    }
    if (!hits.size) return null
    const base = {
      requestId: v.id,
      url: v.url,
      method: v.method,
      frameId: v.frameId,
      parentFrameId: v.parentFrameId,
      tabId: v.tabId,
      type: v.type,
      timeStamp: raw.timestamp ?? Date.now(),
      ...(v.initiator ? { initiator: v.initiator } : {}),
      ...(v.frameId >= 0 ? { documentLifecycle: 'active', frameType: v.frameId === 0 ? 'outermost_frame' : 'sub_frame' } : {})
    }
    const pending: Promise<Json[]>[] = []
    for (const [extensionId, list] of hits) {
      const extension = loaded.get(extensionId)
      if (!extension || !api.has(extension, 'webRequest') || hidden(extensionId, v) || !mayTouch(extension, v)) continue
      const wants = new Set<string>()
      for (const l of list) for (const word of l.spec) wants.add(word)
      const blockers = list.filter((l) => l.blocking)
      let token: string | undefined
      if (blockers.length) {
        if (v.wc) watchOwner(v.wc)
        token = `${++tokens}`
        const id = token
        pending.push(
          new Promise<Json[]>((resolve) => {
            const done = (answers: Json[]): void => {
              if (!waits.delete(id)) return
              clearTimeout(wait.timer)
              releaseOwner(wait.owner)
              resolve(answers)
            }
            // A listener whose page went away, or that never answers, must not hold the request for good.
            const wait: Wait = { extensionId, event: name, owner: v.wc, left: new Set(blockers.map((l) => l.key)), answers: [], done, timer: setTimeout(() => done(wait.answers), name === 'onAuthRequired' ? 120000 : 15000) }
            waits.set(id, wait)
          })
        )
      }
      api.send(extensionId, `webRequest.${name}`, list.map((l) => l.key), { ...base, ...extras(wants) }, ...(token ? [token] : []))
    }
    return pending.length ? Promise.all(pending).then((all) => all.flat()) : null
  }

  const headerList = (headers: Record<string, string | string[]> | undefined): { name: string; value: string }[] => Object.entries(headers ?? {}).flatMap(([name, value]) => (Array.isArray(value) ? value.map((one) => ({ name, value: one })) : [{ name, value }]))
  const response = (raw: { statusCode?: number; statusLine?: string; responseHeaders?: Record<string, string[]>; ip?: string; fromCache?: boolean }, wants: Set<string>): Json => ({
    statusCode: raw.statusCode ?? 0,
    statusLine: raw.statusLine ?? '',
    ...(raw.fromCache !== undefined ? { fromCache: raw.fromCache } : {}),
    ...(raw.ip ? { ip: raw.ip } : {}),
    ...(wants.has('responseHeaders') ? { responseHeaders: headerList(raw.responseHeaders) } : {})
  })
  const FORM = /^[\w.~%+*\-[\]]+=[\w.~%+*-]*(?:&[\w.~%+*\-[\]]+=[\w.~%+*-]*)*$/
  /** `requestBody`. The content type isn't known this early, so a body is read as a form when it has the exact shape of one. */
  const requestBody = (raw: Raw): Json | undefined => {
    const parts = (raw as Electron.OnBeforeRequestListenerDetails).uploadData
    if (!parts?.length) return undefined
    const whole = parts.every((p) => p.bytes) ? Buffer.concat(parts.map((p) => p.bytes)) : null
    if (whole && whole.length < 1 << 20) {
      const text = whole.toString('utf8')
      const formData: Record<string, string[]> = {}
      const put = (key: string, value: string): void => void (formData[key] ??= []).push(value)
      if (FORM.test(text)) {
        for (const [key, value] of new URLSearchParams(text)) put(key, value)
        return { formData }
      }
      const boundary = /^--([^\r\n]+)\r\nContent-Disposition: form-data/i.exec(text)?.[1]
      if (boundary) {
        for (const part of text.split(`--${boundary}`).slice(1)) {
          const split = part.indexOf('\r\n\r\n')
          const head = split < 0 ? '' : part.slice(0, split)
          const field = /name="([^"]*)"/i.exec(head)?.[1]
          if (field === undefined) continue
          const file = /filename="([^"]*)"/i.exec(head)?.[1]
          put(field, file ?? part.slice(split + 4).replace(/\r\n$/, ''))
        }
        return { formData }
      }
    }
    return { raw: parts.map((p) => (p.file ? { file: p.file } : { bytes64: (p.bytes ?? Buffer.alloc(0)).toString('base64') })) }
  }

  /** Changes several listeners made to the same headers, each taken as its difference from what it was shown. */
  const mergeHeaders = (shown: { name: string; value: string }[], answers: Json[], key: 'requestHeaders' | 'responseHeaders'): { name: string; value: string }[] | null => {
    const lists = answers.map((a) => a[key]).filter((list): list is { name: string; value?: string; binaryValue?: number[] }[] => Array.isArray(list))
    if (!lists.length) return null
    const group = (list: { name: string; value?: string; binaryValue?: number[] }[]): Map<string, { name: string; values: string[] }> => {
      const out = new Map<string, { name: string; values: string[] }>()
      for (const h of list) {
        if (!h || typeof h.name !== 'string') continue
        const value = typeof h.value === 'string' ? h.value : Array.isArray(h.binaryValue) ? Buffer.from(h.binaryValue).toString('latin1') : ''
        const entry = out.get(h.name.toLowerCase())
        if (entry) entry.values.push(value)
        else out.set(h.name.toLowerCase(), { name: h.name, values: [value] })
      }
      return out
    }
    const before = group(shown)
    const result = group(shown)
    for (const list of lists) {
      const after = group(list)
      for (const name of before.keys()) if (!after.has(name)) result.delete(name)
      for (const [name, entry] of after) if (JSON.stringify(before.get(name)?.values) !== JSON.stringify(entry.values)) result.set(name, entry)
    }
    return [...result.values()].flatMap((entry) => entry.values.map((value) => ({ name: entry.name, value })))
  }

  // -------------------------------------------------------------------------
  // The stages
  // -------------------------------------------------------------------------

  /**
   * A tab sent to one of the extension's own pages (a blocker's "this site is blocked"). Chrome follows such a redirect
   * whatever the page; Chromium alone refuses one that is not web accessible (ERR_BLOCKED_BY_CLIENT), so the tab is
   * loaded there directly, which ends the request it was making.
   */
  const intoExtension = (v: View, target: string): { cancel?: boolean; redirectURL?: string } => {
    if (v.type !== 'main_frame' || !target.startsWith('chrome-extension://') || !v.wc || v.wc.isDestroyed() || !loaded.has(attempt(() => new URL(target).host) ?? '')) return { redirectURL: target }
    v.wc.loadURL(target).catch(() => undefined)
    return { cancel: true }
  }

  const stages: { [E in RequestEvent]?: string } = {}
  const DNR_URLS = ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']
  const put = <E extends RequestEvent>(event: E, on: boolean, stage: Parameters<typeof hub.set<E>>[2], urls?: string[]): void => {
    const key = on ? (urls ? 'dnr' : 'all') : ''
    if (stages[event] === key) return
    stages[event] = key
    hub.set(event, 'extensions', on ? stage : null, urls)
  }
  const heard = (name: string): boolean => !!listeners.get(name)?.size
  function sync(): void {
    const wrBefore = heard('onBeforeRequest')
    put(
      'beforeRequest',
      anyRules || wrBefore,
      (raw) => {
        if (!wrBefore && !/^(https?|wss?):/i.test(raw.url)) return
        const v = view(raw)
        const verdict = anyRules ? dnrBeforeRequest(v) : null
        const answers = wrBefore
          ? dispatch('onBeforeRequest', v, raw, (wants) => {
              const body = wants.has('requestBody') ? requestBody(raw) : undefined
              return body ? { requestBody: body } : {}
            })
          : null
        if (verdict) return verdict.redirectURL ? intoExtension(v, verdict.redirectURL) : verdict
        if (!answers) return
        return answers.then((all) => {
          if (all.some((a) => a.cancel === true)) return { cancel: true }
          const to = all.map((a) => a.redirectUrl).find((url): url is string => typeof url === 'string' && URL.canParse(url) && url !== v.url)
          return to ? intoExtension(v, to) : undefined
        })
      },
      wrBefore ? undefined : DNR_URLS
    )
    const wrBeforeSend = heard('onBeforeSendHeaders')
    put(
      'beforeSendHeaders',
      anyRequestHeaders || wrBeforeSend,
      (raw) => {
        if (!wrBeforeSend && !/^(https?|wss?):/i.test(raw.url)) return
        const v = view(raw)
        const ruled = anyRequestHeaders ? dnrRequestHeaders(v, raw.requestHeaders) : null
        if (!wrBeforeSend) return ruled ? { requestHeaders: ruled } : undefined
        const headers = ruled ?? raw.requestHeaders
        const shown = headerList(headers)
        const answers = dispatch('onBeforeSendHeaders', v, raw, (wants) => (wants.has('requestHeaders') ? { requestHeaders: shown } : {}))
        if (!answers) return ruled ? { requestHeaders: ruled } : undefined
        return answers.then((all) => {
          if (all.some((a) => a.cancel === true)) return { cancel: true }
          const merged = mergeHeaders(shown, all, 'requestHeaders')
          if (merged) return { requestHeaders: Object.fromEntries(merged.map((h) => [h.name, h.value])) }
          return ruled ? { requestHeaders: ruled } : undefined
        })
      },
      wrBeforeSend ? undefined : DNR_URLS
    )
    put('sendHeaders', heard('onSendHeaders'), (raw) => void dispatch('onSendHeaders', view(raw), raw, (wants) => (wants.has('requestHeaders') ? { requestHeaders: headerList(raw.requestHeaders) } : {})))
    const wrHeaders = heard('onHeadersReceived')
    put(
      'headersReceived',
      anyLate || wrHeaders,
      (raw) => {
        if (!wrHeaders && !/^(https?|wss?):/i.test(raw.url)) return
        const v = view(raw)
        const ruled = anyRules ? dnrResponseHeaders(v, raw.responseHeaders ?? {}) : null
        if (ruled?.cancel) return { cancel: true }
        const out = ruled?.responseHeaders ? { responseHeaders: ruled.responseHeaders } : undefined
        if (!wrHeaders) return out
        const headers = ruled?.responseHeaders ?? raw.responseHeaders ?? {}
        const shown = headerList(headers)
        const answers = dispatch('onHeadersReceived', v, raw, (wants) => response({ ...raw, responseHeaders: headers }, wants))
        if (!answers) return out
        return answers.then((all) => {
          if (all.some((a) => a.cancel === true)) return { cancel: true }
          const merged = mergeHeaders(shown, all, 'responseHeaders')
          const next: Record<string, string[]> = merged ? {} : { ...headers }
          for (const h of merged ?? []) (next[h.name] ??= []).push(h.value)
          // Electron takes no redirect at this point: the response is turned into one.
          const to = all.map((a) => a.redirectUrl).find((url): url is string => typeof url === 'string' && URL.canParse(url))
          if (to) {
            for (const name of Object.keys(next)) if (name.toLowerCase() === 'location') delete next[name]
            return { responseHeaders: { ...next, Location: [to] }, statusLine: 'HTTP/1.1 302 Found' }
          }
          return merged ? { responseHeaders: next } : out
        })
      },
      wrHeaders ? undefined : DNR_URLS
    )
    put('beforeRedirect', heard('onBeforeRedirect'), (raw) => void dispatch('onBeforeRedirect', view(raw), raw, (wants) => ({ ...response(raw, wants), redirectUrl: raw.redirectURL })))
    put('responseStarted', heard('onResponseStarted'), (raw) => void dispatch('onResponseStarted', view(raw), raw, (wants) => response(raw, wants)))
    // Rule-only extensions need cleanup too. Never build a terminal view just to discard it.
    const tracking = anyRules || Object.keys(WR_EVENTS).some(name => name !== 'onCompleted' && name !== 'onErrorOccurred' && heard(name))
    if (!tracking) clearRequests()
    put('completed', tracking || heard('onCompleted'), (raw) => {
      try {
        if (heard('onCompleted')) void dispatch('onCompleted', view(raw, false), raw, (wants) => response(raw, wants))
      } finally {
        finishRequest(raw.id)
      }
    })
    put('errorOccurred', tracking || heard('onErrorOccurred'), (raw) => {
      try {
        if (heard('onErrorOccurred')) void dispatch('onErrorOccurred', view(raw, false), raw, () => ({ error: raw.error, fromCache: raw.fromCache, ...((raw as { ip?: string }).ip ? { ip: (raw as { ip?: string }).ip } : {}) }))
      } finally {
        finishRequest(raw.id)
      }
    })
  }

  // -------------------------------------------------------------------------
  // webRequest.onAuthRequired
  // -------------------------------------------------------------------------

  let auths = 0
  api.onDispose(() => {
    loginHandlers.delete(ses)
    for (const wait of waits.values()) wait.done([])
    clearRequests()
    listeners.clear()
    rules.clear()
    loaded.clear()
    accessible.clear()
  })
  loginHandlers.set(ses, (wc, details, authInfo) => {
    if (!wc || wc.isDestroyed() || wc.session !== ses || !heard('onAuthRequired')) return
    const isTab = !!tabs.tabForWebContents(wc)
    const v: View = { id: `auth-${++auths}`, url: details.url, method: 'GET', type: isTab ? 'main_frame' : 'other', tabId: isTab ? wc.id : -1, frameId: isTab ? 0 : -1, parentFrameId: -1, wc, chain: [] }
    const answers = dispatch('onAuthRequired', v, {}, () => ({
      scheme: authInfo.scheme,
      realm: authInfo.realm,
      challenger: { host: authInfo.host, port: authInfo.port },
      isProxy: authInfo.isProxy,
      statusCode: authInfo.isProxy ? 407 : 401,
      statusLine: authInfo.isProxy ? 'HTTP/1.1 407 Proxy Authentication Required' : 'HTTP/1.1 401 Unauthorized'
    }))
    if (!answers) return
    return answers.then((all) => {
      if (api.disposed || wc.isDestroyed() || all.some((a) => a.cancel === true)) return null
      for (const a of all) {
        const given = a.authCredentials as { username?: string; password?: string } | undefined
        if (typeof given?.username === 'string' && typeof given.password === 'string') return [given.username, given.password]
      }
    })
  })

  for (const extension of ses.extensions.getAllExtensions()) adopt(extension)
}
