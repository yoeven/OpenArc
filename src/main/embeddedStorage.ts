import type { Session, WebContents, WebFrameMain } from 'electron'
import { registrableDomain } from '@shared/domains'

const recent = new WeakMap<Session, Map<string, number>>()
const activation = new WeakMap<WebFrameMain, { origin: string; top: WebFrameMain; at: number }>()
const grantOwners = new WeakSet<WebFrameMain>()
const documents = new WeakMap<WebFrameMain, { origin: string; parent: string; top: WebFrameMain }>()
const INTERACTION_TTL = 30 * 24 * 60 * 60 * 1000
const ACTIVATION_TTL = 5000

function site(origin: string): string | undefined {
  const url = URL.parse(origin)
  if (!url || !/^https?:$/.test(url.protocol)) return
  return url.protocol + '//' + registrableDomain(url)
}

// Store sites only for this session. A top-level visit by itself isn't a user interaction.
export function recordStorageInteraction(wc: WebContents, frame: WebFrameMain): void {
  if (wc.isDestroyed() || wc.isCrashed() || frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame) return
  if (frame !== wc.mainFrame) {
    activation.set(frame, { origin: frame.origin, top: wc.mainFrame, at: performance.now() })
    return
  }
  const key = site(frame.origin)
  if (!key) return
  const sites = recent.get(wc.session) ?? new Map<string, number>()
  sites.delete(key)
  sites.set(key, Date.now())
  if (sites.size > 2048) sites.delete(sites.keys().next().value!)
  recent.set(wc.session, sites)
}

export function forgetStorageInteraction(ses: Session, domain?: string): void {
  if (!domain) return void recent.delete(ses)
  const sites = recent.get(ses)
  sites?.delete('https://' + domain)
  sites?.delete('http://' + domain)
}

export function canAskForStorage(wc: WebContents, frame: WebFrameMain): boolean {
  if (wc.isDestroyed() || wc.isCrashed() || frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame) return false
  const click = activation.get(frame)
  activation.delete(frame)
  if (!click || click.origin !== frame.origin || click.top !== wc.mainFrame || performance.now() - click.at >= ACTIVATION_TTL) return false
  const key = site(frame.origin)
  const at = key && recent.get(wc.session)?.get(key)
  return !!at && Date.now() >= at && Date.now() - at < INTERACTION_TTL
}

export function allowDocumentStorage(frame: WebFrameMain, origin: string, parent: string): void {
  const top = frame.top
  if (!top || top.origin !== parent || frame.origin !== origin) return
  grantOwners.add(top)
  documents.set(frame, { origin, parent, top })
}

// Resetting a saved choice must also retire access in the old document, even if the pair is allowed again later.
export function revokeDocumentStorage(wc: WebContents, allowed: (origin: string, parent: string) => boolean): void {
  if (wc.isDestroyed() || wc.isCrashed() || !grantOwners.has(wc.mainFrame)) return
  for (const frame of wc.mainFrame.framesInSubtree) {
    const grant = documents.get(frame)
    if (grant && !allowed(grant.origin, grant.parent)) documents.delete(frame)
  }
}

export function forgetDocumentStorage(frame: WebFrameMain): void {
  activation.delete(frame)
  documents.delete(frame)
}

/** Only the approved document's own requests can use its exception. */
export function hasDocumentStorage(frame: WebFrameMain, url: string, parent: string): boolean {
  const grant = documents.get(frame)
  return !!grant && !frame.isDestroyed() && !frame.detached && grant.top === frame.top && grant.parent === parent &&
    grant.origin === frame.origin && URL.parse(url)?.origin === grant.origin
}
