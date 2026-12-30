import { webContents, type Session, type WebContents, type WebFrameMain } from 'electron'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registrableDomain } from '@shared/domains'
import { forgetSiteAppearance, pendingAppearanceOrigins } from './siteAppearance'

// QuotaManager omits localStorage. Keep only nonempty origins alongside their
// Chromium store, without page paths, timestamps, keys or values.
interface LocalIndex {
  origins: Set<string>
  privateQuota?: Set<string>
  unconfirmedPrivate?: Set<string>
  probes: Map<string, symbol>
  file?: string
  timer?: NodeJS.Timeout
  clearedAt?: number
}
const localIndexes = new WeakMap<Session, LocalIndex>()
const pending = new Set<LocalIndex>()
const clearedPage = new WeakMap<WebContents, number>()
const frameReads = new WeakMap<WebFrameMain, Promise<boolean>>()
let nextFrameRead = 0

function webOrigin(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//.test(value) && URL.parse(value)?.origin === value
}

function localIndex(ses: Session): LocalIndex {
  const current = localIndexes.get(ses)
  if (current) return current
  const root = ses.isPersistent() && ses.storagePath
  const file = root ? join(root, 'Local Storage', 'openarc-origins.json') : undefined
  const origins = new Set<string>()
  if (file && existsSync(file + '.tmp')) {
    try { rmSync(file + '.tmp', { force: true }) } catch {}
  }
  if (file && existsSync(file)) {
    try {
      const entries = JSON.parse(readFileSync(file, 'utf8'))
      if (Array.isArray(entries)) for (const value of entries) if (webOrigin(value)) origins.add(value)
    } catch {
      // Metadata can be reconstructed when the sites are next used.
    }
  }
  const index: LocalIndex = { origins, file, privateQuota: ses.isPersistent() ? undefined : new Set(), probes: new Map() }
  localIndexes.set(ses, index)
  return index
}

function saveLocalIndex(index: LocalIndex): void {
  clearTimeout(index.timer)
  pending.delete(index)
  const { file, origins } = index
  if (!file) return
  try {
    rmSync(file + '.tmp', { force: true })
    if (!origins.size) return rmSync(file, { force: true })
    writeFileSync(file + '.tmp', JSON.stringify([...origins].sort()), { mode: 0o600, flag: 'wx' })
    renameSync(file + '.tmp', file)
  } catch {
    // A stale index must not keep cleared origins visible after a restart.
    for (const path of [file, file + '.tmp']) {
      try { rmSync(path, { force: true }) } catch {}
    }
    console.warn('Could not update the local storage site list')
  }
}

export function flushLocalIndexes(): void {
  for (const index of pending) saveLocalIndex(index)
}

export function noteLocalStorage(wc: WebContents, origin: string, stored: boolean, sampledAt: number): boolean {
  if (!webOrigin(origin) || wc.isDestroyed() || typeof stored !== 'boolean') return false
  const index = localIndex(wc.session)
  // A hidden tab can reply after a settings or extension deletion has completed.
  if (!Number.isFinite(sampledAt) || sampledAt <= Math.max(index.clearedAt ?? 0, clearedPage.get(wc) ?? 0)) return false
  if (index.origins.has(origin) === stored) return true
  if (stored) index.origins.add(origin)
  else index.origins.delete(origin)
  if (index.file && !pending.has(index)) {
    pending.add(index)
    index.timer = setTimeout(() => saveLocalIndex(index), 250)
    index.timer.unref()
  }
  return true
}

export function forgetLocalStorage(ses: Session, matches?: (origin: string) => boolean): void {
  forgetSiteAppearance(ses, matches)
  const index = localIndex(ses)
  if (matches) {
    const now = Date.now()
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && wc.session === ses && !wc.isCrashed() && webOrigin(wc.mainFrame.origin) && matches(wc.mainFrame.origin)) clearedPage.set(wc, now)
    }
    for (const collection of [index.origins, index.privateQuota, index.unconfirmedPrivate, index.probes]) {
      if (collection) for (const origin of collection.keys()) if (matches(origin)) collection.delete(origin)
    }
  } else {
    index.clearedAt = Date.now()
    index.origins.clear()
    index.privateQuota?.clear()
    index.unconfirmedPrivate?.clear()
    index.probes.clear()
  }
  saveLocalIndex(index)
}

/** A different port or subdomain has its own Web Storage. Stop at any cross-site
 * ancestor, even if a frame below it would otherwise appear to be first-party. */
function storageFrames(wc: WebContents): WebFrameMain[] {
  const main = wc.mainFrame
  if (main.detached || !webOrigin(main.origin) || !main.frames.length) return []
  const site = registrableDomain(main.origin)
  const scheme = new URL(main.origin).protocol
  const seen = new Set([main.origin])
  const queue = [main]
  const frames: WebFrameMain[] = []
  // Bound both traversal and IPC on pages with large frame trees.
  let remaining = 128
  for (const parent of queue) {
    for (const child of parent.frames) {
      if (!remaining-- || frames.length >= 16) return frames
      if (child.isDestroyed() || child.detached) continue
      const origin = child.origin
      if (!webOrigin(origin) || !origin.startsWith(scheme) || registrableDomain(origin) !== site) continue
      queue.push(child)
      if (seen.has(origin)) continue
      seen.add(origin)
      frames.push(child)
    }
  }
  return frames
}

function notePrivateQuota(index: LocalIndex, origin: string, quota: boolean | undefined, stored?: boolean | null): void {
  if (!index.privateQuota || typeof quota !== 'boolean') return
  if (quota) index.privateQuota.add(origin)
  else index.privateQuota.delete(origin)
  if (typeof stored === 'boolean') index.unconfirmedPrivate?.delete(origin)
}

function readStorageFrame(wc: WebContents, frame: WebFrameMain): Promise<boolean> {
  const pending = frameReads.get(frame)
  if (pending) return pending
  const origin = frame.origin
  const index = localIndex(wc.session)
  const token = Symbol()
  if (!index.probes.has(origin)) index.probes.set(origin, token)
  const sampledAt = Date.now()
  const id = ++nextFrameRead
  const ipc = frame.ipc
  const read = new Promise<boolean>(resolve => {
    const done = (transient = false): void => {
      clearTimeout(timer)
      ipc.off('openarc-frame-storage', receive)
      if (index.probes.get(origin) === token) index.probes.delete(origin)
      resolve(transient)
    }
    const receive = (event: Electron.IpcMainEvent, request: number, stored: boolean | null, transient: boolean, quota?: boolean): void => {
      if (id !== request || event.sender !== wc || event.senderFrame !== frame) return
      if (wc.isDestroyed() || wc.isCrashed() || frame.isDestroyed() || frame.detached || frame.top !== wc.mainFrame || frame.origin !== origin) return done()
      if (sampledAt <= Math.max(index.clearedAt ?? 0, clearedPage.get(wc) ?? 0)) return done()
      if (index.probes.get(origin) === token) {
        if (typeof stored === 'boolean') noteLocalStorage(wc, origin, stored, sampledAt)
        notePrivateQuota(index, origin, quota, stored)
      }
      done(transient === true)
    }
    const timer = setTimeout(done, 100)
    ipc.on('openarc-frame-storage', receive)
    try { frame.send('openarc-check-frame-storage', id, origin, !!index.privateQuota) } catch { done() }
  }).finally(() => frameReads.delete(frame))
  frameReads.set(frame, read)
  return read
}

export async function inspectFrameStorage(wc: WebContents, frames = storageFrames(wc)): Promise<boolean> {
  if (!frames.length) return false
  const transient = await Promise.all(frames.map(frame => readStorageFrame(wc, frame)))
  return transient.some(Boolean)
}

/** Chromium's quota metadata identifies closed storage origins even after clearing history.
 * Electron has no enumeration API. Never open a disk database for an in-memory session. */
export function storageOrigins(ses: Session, forDeletion = false): Set<string> {
  const index = localIndex(ses)
  const origins = new Set(index.origins)
  if (index.privateQuota) for (const origin of index.privateQuota) origins.add(origin)
  // A reopened site can clear its own data. Use the current document's live probe instead.
  if (origins.size) {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed() || wc.session !== ses || wc.isCrashed() || wc.isLoadingMainFrame()) continue
      origins.delete(wc.mainFrame.origin)
      for (const frame of storageFrames(wc)) origins.delete(frame.origin)
    }
  }
  for (const origin of pendingAppearanceOrigins(ses)) origins.add(origin)
  if (forDeletion && index.unconfirmedPrivate) for (const origin of index.unconfirmedPrivate) origins.add(origin)
  const include = (candidate: string): void => {
    const url = URL.parse(candidate)
    if (url && (url.protocol === 'https:' || url.protocol === 'http:')) origins.add(url.origin)
  }
  for (const worker of Object.values(ses.serviceWorkers.getAllRunning())) include(worker.scope)
  const root = ses.isPersistent() && ses.storagePath
  if (!root) return origins
  const path = join(root, 'WebStorage', 'QuotaManager')
  if (!existsSync(path)) return origins
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      for (const row of db.prepare("SELECT DISTINCT storage_key FROM buckets WHERE storage_key LIKE 'http%'").iterate()) {
        if (typeof row.storage_key === 'string') include(row.storage_key)
      }
    } finally {
      db.close()
    }
  } catch {
    // The database may be locked, migrating or missing on another Chromium release.
  }
  return origins
}

interface StorageSample {
  origin: string
  active: boolean
  stored?: boolean
  quota?: boolean
  transient?: boolean
}

/** Sample storage alongside the existing activation check so closing a tab needs only one renderer round trip.
 * In-memory sessions have no QuotaManager file. Keep their quota origins only until session teardown. */
export async function inspectStorage(wc: WebContents, purpose: 'closing' | 'listing' = 'closing', frames?: WebFrameMain[]): Promise<{ active: boolean; transient?: boolean } | undefined> {
  if (wc.isDestroyed() || wc.isCrashed()) return
  const frame = wc.mainFrame
  if (frame.isDestroyed() || frame.detached) return
  const origin = frame.origin
  const index = localIndex(wc.session)
  // Keep the exact port for deletion if a closing private renderer cannot answer.
  // Register before waiting so a concurrent clear cannot be undone by a late timeout.
  if (purpose === 'closing' && index.privateQuota && webOrigin(origin)) {
    index.unconfirmedPrivate ??= new Set()
    index.unconfirmedPrivate.add(origin)
    frames ??= storageFrames(wc)
    for (const child of frames) index.unconfirmedPrivate.add(child.origin)
  }
  if (wc.isLoadingMainFrame()) return
  const token = Symbol()
  const sampledAt = Date.now()
  // Electron 44 can retain a destroyed page while awaiting executeJavaScriptInIsolatedWorld.
  const id = ++nextFrameRead
  const ipc = wc.ipc
  let reply: (sample?: StorageSample) => void
  const probe = new Promise<StorageSample | undefined>(resolve => { reply = resolve })
  let canceled = false
  const cancel = (): void => {
    canceled = true
    reply()
  }
  const navigating = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
    if (details.isMainFrame && !details.isSameDocument) cancel()
  }
  const receive = (event: Electron.IpcMainEvent, request: number, sample: StorageSample): void => {
    if (!canceled && id === request && event.sender === wc && event.senderFrame === frame) reply(sample)
  }
  const timer = setTimeout(cancel, 500)
  ipc.on('openarc-storage', receive)
  wc.on('did-start-navigation', navigating)
  wc.once('render-process-gone', cancel)
  wc.once('destroyed', cancel)
  index.probes.set(origin, token)
  try {
    frame.send('openarc-check-storage', id, origin, !!index.privateQuota, purpose === 'listing')
    const [result, childTransient] = await Promise.all([probe, inspectFrameStorage(wc, frames)])
    if (!result || canceled || wc.isDestroyed() || wc.isCrashed() || wc.isLoadingMainFrame() || wc.mainFrame !== frame || frame.isDestroyed() || frame.detached || frame.origin !== origin || result.origin !== origin) return
    if (typeof result.active !== 'boolean') return
    const active = result.active
    if (!webOrigin(origin) || sampledAt <= Math.max(index.clearedAt ?? 0, clearedPage.get(wc) ?? 0)) return { active }
    // A later sample or deletion supersedes a delayed reply. sessionStorage belongs to the tab alone.
    if (index.probes.get(origin) === token) {
      if (typeof result.stored === 'boolean') noteLocalStorage(wc, origin, result.stored, sampledAt)
      notePrivateQuota(index, origin, result.quota, result.stored)
    }
    return { active, transient: result.transient === true || childTransient }
  } catch {
    return
  } finally {
    if (index.probes.get(origin) === token) index.probes.delete(origin)
    clearTimeout(timer)
    ipc.off('openarc-storage', receive)
    wc.off('did-start-navigation', navigating)
    wc.off('render-process-gone', cancel)
    wc.off('destroyed', cancel)
  }
}

// Closing a native window bypasses the normal per-tab storage probe. Another
// private window can still clear this session, including origins with no cookies.
const closingPages = new WeakMap<Session, Map<WebContents, Promise<void>>>()

export function checkingStorage(wc: WebContents): boolean {
  return !wc.isDestroyed() && !!closingPages.get(wc.session)?.has(wc)
}

export function closeAfterStorageCheck(wc: WebContents, children: WebContents[], close: () => void): void {
  const ses = wc.session
  const pages = closingPages.get(ses) ?? new Map<WebContents, Promise<void>>()
  const targets = [wc, ...children].filter(w => !w.isDestroyed() && w.session === ses)
  closingPages.set(ses, pages)
  const checks = targets.map(w => {
    if (pages.has(w)) return pages.get(w)
    if (w.isCrashed() || !webOrigin(w.mainFrame.origin)) return
    return inspectStorage(w)
  })
  const done = Promise.allSettled(checks).then(() => {
    if (closingPages.get(ses) !== pages) return
    for (const w of targets) if (pages.get(w) === done) pages.delete(w)
    if (!wc.isDestroyed()) close()
  })
  for (const w of targets) pages.set(w, done)
}

export async function finishStorageChecks(ses: Session): Promise<void> {
  const pages = closingPages.get(ses)
  while (pages?.size) await Promise.all(pages.values())
}

export function discardPrivateStorage(ses: Session): void {
  if (ses.isPersistent()) return
  // Electron retains the Session itself even when no more windows can use its index.
  const index = localIndexes.get(ses)
  if (index) {
    index.probes.clear()
    localIndexes.delete(ses)
  }
  const pages = closingPages.get(ses)
  if (!pages) return
  closingPages.delete(ses)
  for (const wc of pages.keys()) if (!wc.isDestroyed()) wc.close()
  pages.clear()
}

/** Web Storage is outside the quota database. Check every tab, as sessionStorage is tab-specific. */
export async function liveStorageSites(ses: Session, known: ReadonlyMap<string, number>): Promise<Set<string>> {
  const sites = new Set<string>()
  const origins = new Set<string>()
  const index = localIndex(ses)
  const probes = []
  const closing = closingPages.get(ses)
  for (const wc of webContents.getAllWebContents()) {
    if (closing?.has(wc)) continue
    if (wc.isDestroyed() || wc.session !== ses || wc.isCrashed() || wc.isLoadingMainFrame()) continue
    const url = URL.parse(wc.getURL())
    if (!url || !/^https?:$/.test(url.protocol)) continue
    const domain = registrableDomain(url)
    if (known.has(domain)) continue
    origins.add(url.origin)
    const frames = storageFrames(wc)
    for (const frame of frames) origins.add(frame.origin)
    probes.push(inspectStorage(wc, 'listing', frames).then(result => {
      if (result?.transient) sites.add(domain)
    }))
  }
  await Promise.all(probes)
  for (const origin of origins) {
    if (index.origins.has(origin) || index.privateQuota?.has(origin)) sites.add(registrableDomain(origin))
  }
  return sites
}
