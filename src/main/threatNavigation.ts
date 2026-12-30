import type { Session, WebContents } from 'electron'
import { googleThreat } from './threatProtection'
import { requestHub } from './requestHub'
import { listedDomain, loadThreatList } from './threatList'

interface Warning {
  google: boolean
  url: string
  proceed?: () => void
}
const blocked = new WeakMap<WebContents, Warning>()

// Chromium omits fragments on the network, but may retain them in the error document.
function address(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}

export function takeThreatWarning(wc: WebContents, url: string): Warning | undefined {
  const warning = blocked.get(wc)
  blocked.delete(wc)
  return warning?.url === address(url) ? warning : undefined
}

export function installThreatWarnings(ses: Session): void {
  const latest = new WeakMap<WebContents, number>()
  const allowed = new WeakMap<WebContents, Warning>()
  void loadThreatList()
  requestHub(ses).set('beforeRequest', 'threats', details => {
    const wc = details.webContents
    if (!wc || details.resourceType !== 'mainFrame') return
    latest.set(wc, details.id)
    blocked.delete(wc)
    const permit = allowed.get(wc)
    allowed.delete(wc)
    const url = address(details.url)
    if (details.method === 'GET' && permit?.url === url) return
    const block = (google: boolean): { cancel: true } => {
      if (wc.isDestroyed() || latest.get(wc) !== details.id) return { cancel: true }
      const target = new URL(url)
      const warning: Warning = { url, google }
      if (details.method === 'GET' && !target.username && !target.password) {
        warning.proceed = () => {
          if (wc.isDestroyed() || address(wc.getURL()) !== url) return
          allowed.set(wc, warning)
          wc.loadURL(wc.getURL()).catch(() => undefined).finally(() => {
            if (allowed.get(wc) === warning) allowed.delete(wc)
          })
        }
      }
      blocked.set(wc, warning)
      return { cancel: true }
    }
    const check = () => {
      if (listedDomain(url)) return block(false)
      return googleThreat(ses, url)?.then(unsafe => unsafe ? block(true) : undefined)
    }
    const pending = loadThreatList()
    return pending ? pending.then(check) : check()
  }, ['http://*/*', 'https://*/*'], ['mainFrame'])
}
