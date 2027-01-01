import type { Session, WebContents } from 'electron'
import { requestHub } from './requestHub'

const NOT_UPGRADED = /^(localhost|[\d.]+|\[[\da-f:.]+\])$|\.(localhost|local|internal|test|lan|home\.arpa)$/i
const UNAVAILABLE = new Set([
  'ERR_SSL_PROTOCOL_ERROR', 'ERR_SSL_VERSION_OR_CIPHER_MISMATCH', 'ERR_CONNECTION_REFUSED',
  'ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT', 'ERR_EMPTY_RESPONSE', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED'
])

interface Upgrade {
  id: number
  http: string
  https: string
  redirected?: boolean
}

const warnings = new WeakMap<WebContents, { url: string; error: string; proceed: () => void }>()
const wifiChecks = new WeakSet<WebContents>()
export const WIFI_CHECK_URL = 'http://captive.apple.com/hotspot-detect.html'

// A captive network can return its sign-in page for this one plain HTTP request.
export function openWifiSignIn(wc: WebContents): void {
  wifiChecks.add(wc)
  void wc.loadURL(WIFI_CHECK_URL).catch(() => undefined).finally(() => wifiChecks.delete(wc))
}

export function takeHttpFallback(wc: WebContents, url: string, error: string): (() => void) | undefined {
  const warning = warnings.get(wc)
  warnings.delete(wc)
  return warning?.url === url && warning.error === error ? warning.proceed : undefined
}

export function installHttpsFirst(ses: Session, enabled: boolean): void {
  const hub = requestHub(ses)
  if (!enabled) {
    hub.set('beforeRequest', 'https-first', null)
    hub.set('responseStarted', 'https-first', null)
    hub.set('errorOccurred', 'https-first', null)
    return
  }

  // A redirect keeps its request ID. Other tabs, retries and separately entered HTTPS URLs
  // must never inherit a failed upgrade or an exception for that host.
  const pending = new WeakMap<WebContents, Upgrade>()
  const approved = new WeakMap<WebContents, Upgrade>()
  hub.set('beforeRequest', 'https-first', (details) => {
    const wc = details.webContents
    if (!wc || details.resourceType !== 'mainFrame' || !details.url.startsWith('http://')) return
    warnings.delete(wc)
    const permit = approved.get(wc)
    approved.delete(wc)
    if (wifiChecks.delete(wc) && details.url === WIFI_CHECK_URL && details.method === 'GET') return
    if (details.method !== 'GET' || permit?.http === details.url) return
    let url: URL
    try {
      url = new URL(details.url)
    } catch {
      return
    }
    if (url.port || !url.hostname.includes('.') || NOT_UPGRADED.test(url.hostname)) return
    const upgrade = pending.get(wc)
    if (upgrade?.id === details.id && upgrade.http === details.url) {
      upgrade.redirected = true
      return { cancel: true }
    }
    url.protocol = 'https:'
    pending.set(wc, { id: details.id, http: details.url, https: url.href })
    return { redirectURL: url.href }
  }, ['http://*/*'], ['mainFrame'])
  hub.set('responseStarted', 'https-first', (details) => {
    const wc = details.webContents
    if (wc && details.resourceType === 'mainFrame' && pending.get(wc)?.id === details.id) pending.delete(wc)
  }, ['https://*/*'], ['mainFrame'])
  hub.set('errorOccurred', 'https-first', (details) => {
    const wc = details.webContents
    if (!wc || details.resourceType !== 'mainFrame') return
    const upgrade = pending.get(wc)
    if (!upgrade || upgrade.id !== details.id) return
    pending.delete(wc)
    const error = details.error.replace(/^net::/, '')
    // Offer HTTP only for failed transport upgrades. Never offer to bypass an invalid
    // certificate, a policy decision, an aborted request or an unrelated redirect.
    if (upgrade.redirected ? details.url !== upgrade.http || error !== 'ERR_BLOCKED_BY_CLIENT' : details.url !== upgrade.https || !UNAVAILABLE.has(error)) return
    const url = new URL(upgrade.http)
    if (url.username || url.password) return
    warnings.set(wc, {
      url: details.url,
      error,
      proceed: () => {
        approved.set(wc, upgrade)
        wc.loadURL(upgrade.http).catch(() => undefined).finally(() => {
          if (approved.get(wc) === upgrade) approved.delete(wc)
        })
      }
    })
  }, ['http://*/*', 'https://*/*'], ['mainFrame'])
}
