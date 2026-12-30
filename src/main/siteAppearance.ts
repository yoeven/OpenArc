import type { Session, WebFrameMain, WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PendingAppearance as Pending, SiteAppearance as Appearance } from '@shared/siteAppearance'
import allowlist from '../../resources/site-preferences/appearance.json'

const rules = new Map(allowlist.flatMap(group => {
  const rule = new RegExp('^(?:' + group.values + ')$', 'i')
  return group.keys.map(key => [key, rule] as const)
}))
const maxSites = 128
export const maxAppearanceBytes = 16 * 1024
const stores = ['preferences', 'sessionPreferences', 'idbKeyval', 'localForage'] as const
const fields = new Set(['format', 'version', 'origin', ...stores, 'themeCookie'])

type Queue = { path: string; entries: Map<string, Pending> }
const queues = new WeakMap<Session, Queue>()

function durable(row: Appearance) {
  return !!(Object.keys(row.preferences).length || row.idbKeyval || row.localForage || row.themeCookie)
}

export function parseAppearance(value: unknown): Appearance {
  const invalid = () => new Error('Invalid site settings')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const row = value as Record<string, unknown>
  if (row.format !== 'openarc-site-appearance' || (row.version !== 1 && row.version !== 2)) throw invalid()
  if (Object.keys(row).some(key => !fields.has(key)) || (row.version === 1 && Object.keys(row).length !== 4)) throw invalid()
  const { origin, themeCookie } = row
  if (typeof origin !== 'string' || origin.length > 300 || !origin.startsWith('https://') || URL.parse(origin)?.origin !== origin) throw invalid()
  const result: Appearance = { origin, preferences: {} }
  for (const store of stores) {
    if (store !== 'preferences' && !Object.hasOwn(row, store)) continue
    const settings = row[store]
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw invalid()
    const filtered: Record<string, string> = {}
    for (const [key, raw] of Object.entries(settings)) {
      if (typeof raw !== 'string' || raw.length > 32) throw invalid()
      const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw
      if (!rules.get(key)?.test(unquoted)) throw invalid()
      filtered[key] = raw
    }
    if (Object.keys(filtered).length) result[store] = filtered
  }
  if (Object.hasOwn(row, 'themeCookie')) {
    if (new URL(origin).port || (themeCookie !== 'light' && themeCookie !== 'dark' && themeCookie !== 'system')) throw invalid()
    result.themeCookie = themeCookie
  }
  if (!durable(result) && !result.sessionPreferences) throw invalid()
  return result
}

// Separate from restorable tabs, syncable settings and the origin index. No file I/O in tab-init.
export function initSiteAppearance(ses: Session): void {
  if (!ses.isPersistent() || !ses.storagePath || queues.has(ses)) return
  const path = join(ses.storagePath, 'openarc-site-appearance.json')
  const entries = new Map<string, Pending>()
  queues.set(ses, { path, entries })
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSites * maxAppearanceBytes) return
      const rows = JSON.parse(readFileSync(fd, 'utf8'))
      if (!Array.isArray(rows) || rows.length > maxSites) return
      for (const row of rows) {
        const appearance = parseAppearance(row)
        delete appearance.sessionPreferences
        if (durable(appearance)) entries.set(appearance.origin, { ...appearance, id: randomUUID() })
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    entries.clear()
  }
}

export function releaseSiteAppearance(ses: Session): void {
  queues.delete(ses)
}

function save(path: string, entries: Map<string, Pending>): void {
  const data = [...entries.values()].filter(durable).map(({ id, sessionPreferences, ...row }) => ({
    format: 'openarc-site-appearance', version: row.idbKeyval || row.localForage || row.themeCookie ? 2 : 1, ...row
  }))
  if (!data.length) return rmSync(path, { force: true })
  const file = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(file, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(file, path)
  } finally {
    rmSync(file, { force: true })
  }
}

export function queueSiteAppearance(ses: Session, selected: Appearance[], counts?: { tabOnly: number }): number {
  const queue = queues.get(ses)
  if (!queue || !ses.isPersistent()) throw Error('Select a regular profile')
  const entries = new Map(queue.entries)
  let added = 0
  let tabOnly = 0
  for (const row of selected) {
    const previous = entries.get(row.origin)
    const merged: Appearance = previous ? { ...previous } : { origin: row.origin, preferences: {} }
    const before = added
    for (const store of stores) {
      if (!row[store]) continue
      const values = { ...row[store], ...previous?.[store] }
      const change = Object.keys(values).length - Object.keys(previous?.[store] ?? {}).length
      if (!change) continue
      merged[store] = values
      added += change
      if (store === 'sessionPreferences') tabOnly += change
    }
    if (row.themeCookie && !previous?.themeCookie) {
      merged.themeCookie = row.themeCookie
      added++
    }
    if (added !== before) entries.set(row.origin, { ...merged, id: randomUUID() })
  }
  if (entries.size > maxSites) throw Error('Too many sites')
  if (added) {
    if (added !== tabOnly) save(queue.path, entries)
    queue.entries = entries
  }
  if (counts) counts.tabOnly = tabOnly
  return added
}

export function pendingAppearanceOrigins(ses: Session) {
  return queues.get(ses)?.entries.keys() ?? []
}

export function forgetSiteAppearance(ses: Session, matches?: (origin: string) => boolean): void {
  const queue = queues.get(ses)
  if (!queue) return
  const before = queue.entries.size
  for (const origin of queue.entries.keys()) if (!matches || matches(origin)) queue.entries.delete(origin)
  if (before !== queue.entries.size || !matches) persistRemoval(queue)
}

function persistRemoval(queue: Queue) {
  try {
    save(queue.path, queue.entries)
  } catch {
    // A settings file must never reapply deleted data on restart.
    try { rmSync(queue.path, { force: true }) } catch {}
  }
}

function lookup(wc: WebContents, frame: WebFrameMain | null) {
  const entries = queues.get(wc.session)?.entries
  if (!entries?.size || !frame || frame !== wc.mainFrame || frame.detached || !frame.url.startsWith('https://')) return
  const row = entries.get(frame.origin)
  if (row && URL.parse(frame.url)?.origin === row.origin) return row
}

export function pendingAppearance(wc: WebContents, frame: WebFrameMain | null) {
  const pending = lookup(wc, frame)
  if (!pending) return
  if (pending.sessionPreferences) {
    // Reserve temporary preferences before a second tab can request its initial state.
    const { sessionPreferences, ...remaining } = pending
    queues.get(wc.session)!.entries.set(pending.origin, remaining)
  } else if (!durable(pending)) return
  return pending
}

export function appearanceCurrent(wc: WebContents, frame: WebFrameMain | null, id: string) {
  return lookup(wc, frame)?.id === id
}

export function finishAppearance(wc: WebContents, frame: WebFrameMain | null, id: string, applied?: unknown[]): string | undefined {
  const pending = lookup(wc, frame)
  if (!pending || pending.id !== id) return
  const queue = queues.get(wc.session)!
  if (applied) {
    const remaining = { ...pending }
    if (applied.includes('preferences')) remaining.preferences = {}
    for (const key of ['idbKeyval', 'localForage', 'themeCookie'] as const) {
      if (applied.includes(key)) delete remaining[key]
    }
    if (durable(remaining) || remaining.sessionPreferences) queue.entries.set(pending.origin, remaining)
    else queue.entries.delete(pending.origin)
  } else {
    queue.entries.delete(pending.origin)
  }
  if (durable(pending)) persistRemoval(queue)
  return pending.origin
}
