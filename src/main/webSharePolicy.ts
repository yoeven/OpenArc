import type { Session, WebContents } from 'electron'
import { requestHub } from './requestHub'

// This Electron build omits web-share from document.featurePolicy. The top-frame shim
// needs the final response's decision before the document's first script runs.
const blocked = new WeakMap<WebContents, string>()

function excluded(headers: Record<string, string[]>, url: string): boolean {
  let legacy = ''
  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === 'feature-policy') legacy = values.join(';')
    if (key.toLowerCase() !== 'permissions-policy') continue
    const directive = values.join(',').match(/(?:^|,)\s*web-share\s*=\s*(\*|\([^)]*\))/i)
    if (directive) return !includesSelf(directive[1], url)
  }
  const directive = legacy.match(/(?:^|;)\s*web-share\s+([^;]*)/i)
  return !!directive && !includesSelf(directive[1], url)
}

function includesSelf(list: string, url: string): boolean {
  const target = new URL(url)
  for (const token of list.replace(/^\(|\)$/g, '').split(/\s+/)) {
    if (token === '*' || token === 'self' || token === "'self'") return true
    const item = token.replace(/^"|"$/g, '')
    if (!/^https?:\/\//i.test(item) || !URL.canParse(item)) continue
    const origin = new URL(item)
    if (origin.origin === target.origin) return true
    if (origin.hostname.startsWith('*.') && origin.protocol === target.protocol && origin.port === target.port && target.hostname.endsWith(origin.hostname.slice(1))) return true
  }
  return false
}

export function watchWebSharePolicy(session: Session): void {
  requestHub(session).set('responseStarted', 'web-share', details => {
    if (details.resourceType !== 'mainFrame' || !details.webContents || !/^https?:/i.test(details.url)) return
    if (details.statusCode === 204 || details.statusCode === 205 || (details.statusCode >= 300 && details.statusCode < 400)) return
    if (details.responseHeaders && excluded(details.responseHeaders, details.url)) blocked.set(details.webContents, details.url.split('#')[0])
    else blocked.delete(details.webContents)
  }, ['https://*/*', 'http://*/*'], ['mainFrame'])
}

export function webShareBlocked(wc: WebContents, url: string): boolean {
  const denied = blocked.get(wc)
  return denied !== undefined && denied === url.split('#')[0]
}
