import { getDomain } from 'tldts'

function hostname(url: URL): string | null {
  const host = url.hostname.replace(/\.$/, '')
  if (host.startsWith('[')) return host
  if (host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null
  return host
}

function parse(raw: string) {
  if (typeof raw !== 'string' || /\p{Default_Ignorable_Code_Point}/u.test(raw)) return null
  // Check the original authority before URL can discard credentials, dot segments or an explicit default port.
  const match = /^(?:([a-zA-Z]+):\/\/)?(\[\*\.\])?(\[[a-fA-F\d:.]+\]|[\p{L}\p{N}\p{M}.\u3002\uff0e\uff61-]+)(?::(\d{1,5}))?\/?$/u.exec(raw)
  if (!match) return null
  const scheme = match[1]?.toLowerCase()
  if (scheme && scheme !== 'http' && scheme !== 'https') return null
  const wildcard = !!match[2]
  const port = match[4] ? Number(match[4]) : undefined
  if (port !== undefined && (port < 1 || port > 65535)) return null
  const url = URL.parse('http://' + match[3])
  const host = url && hostname(url)
  if (!host) return null
  // Reject abbreviated, octal and hexadecimal IPv4 spelling instead of saving a different address.
  if (/^[\d.]+$/.test(host) && host !== match[3]) return null
  if (wildcard && !getDomain(host, { allowPrivateDomains: true, extractHostname: false })) return null
  return { scheme, wildcard, host, port }
}

export function cookiePattern(raw: string): string | null {
  const rule = parse(raw)
  if (!rule) return null
  const { scheme, wildcard, host, port } = rule
  return (scheme ? scheme + '://' : '') + (wildcard ? '[*.]' : '') + host + (port ? ':' + port : '')
}

export function compileCookiePattern(pattern: string): ((top: URL) => boolean) | null {
  const rule = parse(pattern)
  if (!rule) return null
  return top => {
    if (top.protocol !== 'http:' && top.protocol !== 'https:') return false
    if (rule.scheme && rule.scheme + ':' !== top.protocol) return false
    if (rule.port && rule.port !== Number(top.port || (top.protocol === 'https:' ? 443 : 80))) return false
    const host = top.hostname.replace(/\.$/, '')
    return host === rule.host || (rule.wildcard && host.endsWith('.' + rule.host) && hostname(top) !== null)
  }
}

export function cookiePatternMatches(pattern: string, top: URL): boolean {
  return compileCookiePattern(pattern)?.(top) ?? false
}
