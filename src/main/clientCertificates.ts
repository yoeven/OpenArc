import { app, type BaseWindow, type Certificate, type WebContents } from 'electron'
import { nativeWindowId, nativeWindows } from './nativeWindows'
import { store } from './store'
import { isolatedTestVault } from './vaultIsolation'

type Page = {
  owner: () => BaseWindow | undefined
  pending?: string
  cancel?: () => void
}

const pages = new WeakMap<WebContents, Page>()

/** Electron supplies only host:port, even while a redirect is still provisional. */
export function trackClientCertificates(wc: WebContents, owner: Page['owner']): void {
  if (isolatedTestVault) return
  const page: Page = { owner }
  pages.set(wc, page)
  const navigate = (event: { isMainFrame: boolean; isSameDocument: boolean; url: string }): void => {
    if (!event.isMainFrame || event.isSameDocument) return
    page.cancel?.()
    page.pending = event.url
  }
  const reset = (): void => {
    page.cancel?.()
    page.pending = undefined
  }
  wc.on('did-start-navigation', navigate)
  wc.on('did-redirect-navigation', navigate)
  wc.on('did-navigate', reset)
  wc.on('did-stop-loading', () => {
    if (page.pending !== undefined) reset()
  })
}

function label(cert: Certificate): string {
  const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 100)
  const expiry = new Date(cert.validExpiry * 1000)
  const until = Number.isFinite(expiry.valueOf()) ? ' · Expires ' + expiry.toLocaleDateString() : ''
  return (clean(cert.subjectName) || 'Unnamed certificate') + ' · ' + clean(cert.issuerName) + ' · ' + clean(cert.serialNumber).slice(-12) + until
}

/** Keep certificate objects in main. Without preventDefault Electron chooses the first identity. */
export function setupClientCertificates(): void {
  app.on('select-client-certificate', (event, wc, host, certificates, reply) => {
    if (event.defaultPrevented) return
    event.preventDefault()
    if (isolatedTestVault || !wc || wc.isDestroyed() || !certificates.length) return reply()
    const page = pages.get(wc)
    if (!page || page.cancel) return reply()
    const win = page.owner()
    if (!win) return reply()
    const eligible = (): boolean => {
      if (wc.isDestroyed() || win.isDestroyed() || !win.isVisible() || win.isMinimized() || page.owner() !== win) return false
      const url = URL.parse(page.pending ?? wc.getURL())
      return url?.protocol === 'https:' && url.hostname + ':' + (url.port || '443') === host
    }
    if (!eligible()) return reply()
    const native = nativeWindows()
    if (!native?.showClientCertificate) return reply()
    const id = nativeWindowId(win)
    if (!id) return reply()
    const finish = (index: string | null): void => {
      if (page.cancel !== cancel) return
      page.cancel = undefined
      unsubscribe()
      win.off('close', cancel)
      win.off('minimize', cancel)
      wc.off('destroyed', cancel)
      wc.off('render-process-gone', cancel)
      const cert = index !== null && /^(0|[1-9]\d*)$/.test(index) && certificates[Number(index)]
      if (cert && eligible()) reply(cert)
      else reply()
    }
    const cancel = (): void => {
      if (page.cancel !== cancel) return
      native.cancelPrompt?.(id)
      finish(null)
    }
    page.cancel = cancel
    const unsubscribe = store.onChange(() => {
      if (!eligible()) cancel()
    })
    win.once('close', cancel)
    win.once('minimize', cancel)
    wc.once('destroyed', cancel)
    wc.once('render-process-gone', cancel)
    if (!native.showClientCertificate(id, host, certificates.map(label), finish)) finish(null)
  })
}
