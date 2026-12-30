import { getDomain } from 'tldts'
import { cookiePattern } from './cookiePatterns'

export function cookieDomain(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const host = cookiePattern(raw.trim())
  if (!host || host.includes('/') || host.startsWith('[*.]')) return null
  if (host.startsWith('[')) return host.endsWith(']') ? host : null
  if (host.includes(':')) return null
  if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host
  return getDomain(host, { allowPrivateDomains: true, extractHostname: false })
}

export function isRpSuffix(host: string, rpId: string): boolean {
  return host.endsWith(`.${rpId}`) && !!getDomain(rpId, { allowPrivateDomains: true, extractHostname: false })
}

export function registrableDomain(url: string | URL): string {
  try {
    const host = typeof url === 'string' ? new URL(url).hostname : url.hostname
    return getDomain(host, { allowPrivateDomains: true, extractHostname: false }) ?? host
  } catch {
    return ''
  }
}
