import { domainToUnicode } from 'node:url'

// A search alias only. Keep the canonical address for display and navigation,
// and never interpret Punycode in a path, query or fragment as a host.
function internationalPage(value: string): { url: URL; host: string } | undefined {
  if (!/xn--/i.test(value)) return
  const url = URL.parse(value)
  if (!url || !/^https?:$/.test(url.protocol) || !url.hostname.includes('xn--')) return
  const name = domainToUnicode(url.hostname)
  if (!name || name === url.hostname) return
  return { url, host: name + (url.port ? ':' + url.port : '') }
}

export function unicodeHostAddress(value: string): string | undefined {
  const page = internationalPage(value)
  if (!page) return
  const { url, host } = page
  return url.protocol + '//' + host + url.pathname + url.search + url.hash
}

export function unicodeHostPrefix(url: string, bare: string): boolean {
  const host = internationalPage(url)?.host.normalize().toLowerCase()
  if (!host) return false
  return host.startsWith(bare) || host.startsWith('www.' + bare)
}
