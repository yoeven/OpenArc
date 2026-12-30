import type { Settings, Space } from './types'

export type RouteDestination = 'little' | 'recent' | `space:${string}`
export interface LinkCondition {
  match: 'app' | 'domain' | 'contains' | 'equals' | 'starts'
  value: string
}
export interface LinkRule {
  conditions: LinkCondition[]
  mode: 'all' | 'any'
  destination: RouteDestination
}
export interface LinkRouting {
  routes: LinkRule[]
  defaultSpaceId?: string
}

export interface LinkSettings {
  linkRouting: LinkRouting
  openExternalLinksInLittleArc: boolean
}

export function linkSettings(settings: Pick<Settings, 'linkRouting' | 'openExternalLinksInLittleArc'>, spaces: Space[]): LinkSettings {
  return {
    linkRouting: cleanLinkRouting(settings.linkRouting ?? { routes: [] }, spaces, 'read'),
    openExternalLinksInLittleArc: settings.openExternalLinksInLittleArc
  }
}

export function routingProfiles(spaces: Space[]): Record<string, string> {
  return Object.fromEntries(spaces.filter(s => !s.draft).map(s => [s.id, s.profileId]))
}

// A Space can keep its name and ID when it starts using another account.
export function changedDestinations(routing: LinkRouting, profiles: Record<string, string>, spaces: Space[]): Space[] {
  const used = new Set(routing.routes.map(rule => rule.destination))
  if (routing.defaultSpaceId) used.add(`space:${routing.defaultSpaceId}`)
  return spaces.filter(s => !s.draft && used.has(`space:${s.id}`) && profiles[s.id] !== s.profileId)
}

/** With no regular window, use the same saved Space for the URL and its profile. */
export function savedLinkSpace(spaces: Space[], activeId: string | null): Space | undefined {
  const active = spaces.find(s => s.id === activeId)
  const previous = active?.draft ? spaces.find(s => s.id === active.returnTo && !s.draft) : active
  return previous ?? spaces.find(s => !s.draft)
}

export function linkAddress(input: string): URL | undefined {
  if (!/^https?:\/\//i.test(input)) return
  const url = URL.parse(input)
  if (url && !url.username && !url.password) return url
}

function domain(value: string): string | undefined {
  if (/^\[[a-f0-9:.]+\]$/i.test(value)) return URL.parse('https://' + value)?.hostname
  if (!value || /[\s/?#@:\\]/.test(value)) return
  return URL.parse('https://' + value)?.hostname.replace(/\.$/, '')
}

// An incomplete host can be an intentional prefix. Only parse the path
// once a delimiter fixes the end of the authority.
function addressPattern(value: string): string {
  const authority = /^https?:\/\/[^/?#\\]+/i.exec(value)?.[0]
  if (!authority) return value
  if (authority.length < value.length) {
    // Keep an unfinished '/.' or '/..' literal while resolving earlier dot
    // segments. Otherwise a prefix for hidden files can match the whole site.
    // Let the matcher distinguish typed query spaces from literal %20.
    const query = value.indexOf('?')
    const head = query < 0 ? value : value.slice(0, query + 1)
    const parsed = linkAddress(head + 'x')
    return parsed ? parsed.href.slice(0, -1) + value.slice(head.length) : value
  }
  const port = /:\d+$/.test(authority)
  if (!port && !authority.endsWith(']') && !/[%\u0080-\uffff]/.test(authority)) return value
  const parsed = linkAddress(authority)
  if (!parsed) return value
  // A complete port ends the authority, even when URL drops a default port.
  return port ? parsed.href : parsed.origin
}

function serializedPattern(value: string, start: 'path' | 'query' | 'fragment' = 'path'): string {
  // Encode literal text in the component where it occurs. Decoding the URL
  // would also turn escaped text into path or query delimiters.
  const pattern = value.replace(/["<>\u007f-\ud7ff\ue000-\u{10ffff}]+/gu, encodeURIComponent).toLowerCase()
  if (!/['{}`]/.test(pattern)) return pattern
  const query = start === 'path' ? pattern.indexOf('?') : -1
  const hash = start === 'fragment' ? 0 : pattern.indexOf('#')
  return pattern.replace(/['{}`]/g, (char, offset) => {
    if (hash >= 0 && offset >= hash) return char === '`' ? '%60' : char
    if (start === 'query' || (query >= 0 && offset > query)) return char === '\'' ? '%27' : char
    return encodeURIComponent(char).toLowerCase()
  })
}

// A typed space matches %20 anywhere and + inside the query. Do not rewrite
// every + in the address, since the same rule can require literal + or %20.
function patternIndex(url: URL, lower: string, pattern: string, from = 0, anchored = false): number {
  const spaced = pattern.includes(' ')
  if (!spaced || !url.search.includes('+')) {
    const literal = spaced ? pattern.replaceAll(' ', '%20') : pattern
    return anchored ? (lower.startsWith(literal, from) ? from : -1) : lower.indexOf(literal, from)
  }
  const query = lower.indexOf('?')
  const end = query + url.search.length
  const [first, ...rest] = pattern.split(' ')
  const matchesRest = (pos: number): boolean => {
    let offset = pos + first.length
    for (const part of rest) {
      if (lower.startsWith('%20', offset)) offset += 3
      else if (offset > query && offset < end && lower[offset] === '+') offset++
      else return false
      if (!lower.startsWith(part, offset)) return false
      offset += part.length
    }
    return true
  }
  if (anchored) return lower.startsWith(first, from) && matchesRest(from) ? from : -1
  let pos = lower.indexOf(first, from)
  while (pos >= 0 && pos < lower.length) {
    if (matchesRest(pos)) return pos
    pos = lower.indexOf(first, pos + 1)
  }
  return -1
}

function containsPattern(url: URL, lower: string, value: string): boolean {
  const pattern = serializedPattern(value)
  let pos = patternIndex(url, lower, pattern)
  // A scheme-less host:port can also occur as literal path or query text.
  if (pos >= 0 && url.port && /:\d+$/.test(pattern)) {
    const end = pos + pattern.length
    if (end > url.origin.length - url.port.length && end < url.origin.length) pos = patternIndex(url, lower, pattern, url.origin.length)
  }
  if (!/['{}`]/.test(value)) return pos >= 0
  // A substring can begin in any component. An apostrophe, for example,
  // serializes as %27 in the query but stays literal in the path.
  const fragment = url.hash ? lower.indexOf('#') : lower.length
  const query = url.search ? lower.indexOf('?') : fragment
  if (pos >= 0 && pos <= query) return true
  if (url.search) {
    const inQuery = patternIndex(url, lower, serializedPattern(value, 'query'), query + 1)
    if (inQuery >= 0 && inQuery <= fragment) return true
  }
  return !!url.hash && patternIndex(url, lower, serializedPattern(value, 'fragment'), fragment + 1) >= 0
}

function readableCondition(rule: LinkCondition): boolean {
  if (!rule || typeof rule.value !== 'string' || !rule.value.trim() || rule.value.length > 2048 || /[\x00-\x1f]/.test(rule.value)) return false
  if (rule.match === 'app') return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(rule.value.trim()) && rule.value.trim().length <= 255
  if (rule.match === 'domain') return !!domain(rule.value.trim())
  if (rule.match === 'equals') return !!linkAddress(rule.value.trim())
  return rule.match === 'contains' || rule.match === 'starts'
}

export function linkPrefixError(input: string): string | undefined {
  const value = input.trim().toLowerCase()
  if (value && ['http://', 'https://'].some(scheme => scheme.startsWith(value))) return
  const scheme = /^https?:\/\//.exec(value)?.[0]
  if (!scheme) return 'Start with http:// or https://. For a host alone, choose Domain is.'
  const rest = value.slice(scheme.length)
  const authority = rest.split(/[/?#\\]/, 1)[0]
  if (authority.includes('@')) return 'Remove sign-in details from the address.'
  // An unfinished IPv6 host or DNS label can be a useful prefix. A path,
  // port or closing bracket requires a complete, parseable host.
  if (authority === rest && (/^\[[a-f\d:.]*$/.test(authority) || /^[^\s:[\]<>^|]+$/.test(authority))) return
  const port = /:([^:\]]*)$/.exec(authority)?.[1]
  if (port && (!/^\d+$/.test(port) || Number(port) > 65535)) return 'Use a port number from 0 to 65535.'
  if (!authority || !linkAddress(value)) return 'Enter a valid host after http:// or https://.'
}

export function validLinkCondition(rule: LinkCondition): boolean {
  if (!readableCondition(rule)) return false
  const value = rule.value.trim().toLowerCase()
  if (rule.match === 'domain') {
    const host = domain(value)
    // Chromium escapes the wildcard in hostname, while Node keeps it literal.
    return !!host && !/\*|%2a/i.test(host) && host.split('.').every(Boolean)
  }
  if (rule.match === 'starts') return !linkPrefixError(value)
  return true
}

export function cleanLinkRouting(config: LinkRouting, spaces: Space[], purpose: 'read' | 'save' = 'save'): LinkRouting {
  // Keep older rules editable. Dropping an entire "any" rule at startup would
  // also discard its other, still working conditions.
  const valid = purpose === 'read' ? readableCondition : validLinkCondition
  const ids = new Set(spaces.filter(s => !s.draft).map(s => s.id))
  const routes: LinkRule[] = []
  if (Array.isArray(config?.routes)) {
    for (const rule of config.routes.slice(0, 256)) {
      if (!rule || !Array.isArray(rule.conditions) || !rule.conditions.length || rule.conditions.length > 16 ||
          !rule.conditions.every(valid) || (rule.mode !== 'all' && rule.mode !== 'any')) continue
      const { mode, conditions, destination } = rule
      if (destination === 'little' || destination === 'recent' || (typeof destination === 'string' && destination.startsWith('space:') && ids.has(destination.slice(6)))) {
        routes.push({ mode, conditions: conditions.map(({ match, value }) => ({ match, value: value.trim() })), destination })
      }
    }
  }
  const id = config?.defaultSpaceId
  return id && ids.has(id) ? { routes, defaultSpaceId: id } : { routes }
}

/** Match only initial user requests. Never apply a Space default to in-browser navigation. */
export function resolveLinkRoute(input: string, settings: Pick<Settings, 'linkRouting' | 'openExternalLinksInLittleArc'>, spaces: Space[], external = false, sourceApp?: string): { destination: RouteDestination; ruleIndex?: number } | undefined {
  const config = settings.linkRouting
  const url = config && linkAddress(input)
  if (url) {
    const host = url.hostname.replace(/\.$/, '')
    const lower = url.href.toLowerCase()
    const matches = ({ match, value }: LinkCondition): boolean => {
      if (match === 'app') return external && !!sourceApp && value.toLowerCase() === sourceApp.toLowerCase()
      if (match === 'domain') {
        const target = domain(value)
        return !!target && (host === target || host.endsWith('.' + target))
      }
      if (match === 'equals') return url.href === linkAddress(value)?.href
      const starts = (pattern: string, offset = 0): boolean => patternIndex(url, lower, pattern, offset, true) >= 0
      // A URL in a query or fragment is literal text, including ports and dot
      // segments. Resolve those only when comparing the actual address.
      if (match === 'contains' && containsPattern(url, lower, value)) return true
      if (match === 'starts' || /^https?:\/\//i.test(value)) return starts(serializedPattern(addressPattern(value)))
      // A scheme-less host can also be ordinary path text. Only try its
      // normalized spelling against the actual host, never the path.
      const bare = /^(\/\/)?(\[[a-f\d:.]+\]|[^/?#:\\\s]+)(:\d+)?/i.exec(value)
      if (!bare) return false
      const tail = value.slice(bare[0].length)
      if (!bare[3] && !bare[2].startsWith('[') && !/^[?#]|\\|\/[.%]/.test(tail) && !/[%\u0080-\uffff]/.test(bare[2])) return false
      const target = domain(bare[2])
      if (!target || (host !== target && (bare[1] || !host.endsWith('.' + target)))) return false
      const origin = url.protocol + '//' + target
      const normalized = addressPattern(origin + (bare[3] ?? '') + tail)
      const afterHost = url.protocol.length + 2 + url.hostname.length
      return starts(serializedPattern(normalized.slice(origin.length)), afterHost)
    }
    for (const [ruleIndex, { conditions, mode, destination }] of config.routes.entries()) {
      if (!(mode === 'all' ? conditions.every(matches) : conditions.some(matches))) continue
      if (destination === 'recent' || destination === 'little' || spaces.some(s => !s.draft && destination === 'space:' + s.id)) return { destination, ruleIndex }
    }
    if (external && config.defaultSpaceId && spaces.some(s => !s.draft && s.id === config.defaultSpaceId)) return { destination: `space:${config.defaultSpaceId}` }
  }
  if (external) return { destination: settings.openExternalLinksInLittleArc ? 'little' : 'recent' }
}

export function linkDestination(input: string, settings: Pick<Settings, 'linkRouting' | 'openExternalLinksInLittleArc'>, spaces: Space[], external = false, sourceApp?: string): RouteDestination | undefined {
  return resolveLinkRoute(input, settings, spaces, external, sourceApp)?.destination
}
