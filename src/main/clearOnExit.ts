import { webContents, type Session } from 'electron'
import { cookieDomain, registrableDomain } from '@shared/domains'
import { deleteSite } from './browserSettings'
import { profileIdForSession } from './profiles'
import { finishStorageChecks, forgetLocalStorage, storageOrigins } from './siteData'
import { clearWebNotifications } from './webNotifications'

// Cookie exclusions cover a whole site. Other storage exclusions would match only
// exact origins and could erase kept subdomains, extension data or OpenArc pages.
async function knownOrigins(ses: Session, keep: Set<string>): Promise<Set<string>> {
  await finishStorageChecks(ses)
  const candidates = storageOrigins(ses, true)
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed() || wc.session !== ses || wc.isCrashed()) continue
    for (const frame of wc.mainFrame.framesInSubtree) if (!frame.detached) candidates.add(frame.origin)
  }
  const origins = new Set<string>()
  for (const origin of candidates) {
    const url = URL.parse(origin)
    if (!url || url.origin !== origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) continue
    if (!keep.has(registrableDomain(url))) origins.add(origin)
  }
  return origins
}

export async function clearOnExit(ses: Session, mode: 'allow' | 'clear', domains: readonly string[]): Promise<void> {
  if ((mode !== 'allow' && mode !== 'clear') || !Array.isArray(domains)) throw Error('Invalid site data preferences')
  const sites = new Set(domains)
  for (const domain of sites) {
    if (typeof domain !== 'string' || cookieDomain(domain) !== domain) throw Error('Invalid site data exception')
  }
  if ((mode === 'allow' && !sites.size) || !ses.isPersistent() || !profileIdForSession(ses)) return

  // A failure clearing one site must not skip the rest or trigger a wider retry.
  let failed = false
  const remove = async (action: () => Promise<void>): Promise<void> => {
    try { await action() } catch { failed = true }
  }
  if (mode === 'allow') {
    for (const domain of sites) await remove(() => deleteSite(ses, domain, false))
  } else {
    const excludeOrigins = [...sites].map(domain => `https://${domain}`)
    await remove(() => ses.clearData({ dataTypes: ['cookies'], excludeOrigins }))
    const origins = await knownOrigins(ses, sites).catch(() => {
      failed = true
      return new Set<string>()
    })
    const list = [...origins]
    if (list.length) {
      await remove(async () => {
        await ses.clearData({
          dataTypes: ['localStorage', 'indexedDB', 'fileSystems', 'serviceWorkers', 'backgroundFetch'],
          origins: list,
          originMatchingMode: 'origin-in-all-contexts'
        })
        forgetLocalStorage(ses, origin => origins.has(origin))
        await clearWebNotifications(ses, origin => origins.has(origin))
      })
      // Electron includes Cache Storage and HTTP cache in 'cache'. A first-party key misses embedded caches.
      await remove(() => ses.clearData({ dataTypes: ['cache'], origins: list, originMatchingMode: 'origin-in-all-contexts' }))
    }
  }
  await ses.cookies.flushStore()
  if (failed) throw Error('Could not clear all selected site data')
}
