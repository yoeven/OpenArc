import { app, webContents, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldToBrowser } from 'node:timers/promises'
import { getDomain } from 'tldts'
import type { ThreatListStatus } from '@shared/types'

const source = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.mini-onlydomains.txt'
const limit = 8 * 1024 * 1024
const domain = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/
const file = (): string => join(app.getPath('userData'), 'ThreatDomains.txt')
interface Snapshot { domains: Set<string>; published: number }
let current: Snapshot | undefined
let loading: Promise<void> | undefined
let initialized = false
let unreadable = false
let editing: ThreatListStatus['pending']

function setEditing(action?: ThreatListStatus['pending']): void {
  editing = action
  notifyThreatList()
}

export function notifyThreatList(): void {
  for (const page of webContents.getAllWebContents()) {
    if (page.isDestroyed() || !/^openarc:\/\/browser-settings(?:[/?#]|$)/.test(page.getURL())) continue
    try {
      page.send('threatListChanged')
    } catch {
      // A closing settings tab must not interrupt a shared update.
    }
  }
}

async function parseList(text: string): Promise<Snapshot> {
  const header = text.slice(0, 2048)
  const count = Number(/^# Number of entries: (\d+)\r?$/m.exec(header)?.[1])
  const stamp = /^# Last modified: (\d\d? [A-Z][a-z]{2} \d{4} \d\d:\d\d UTC)\r?$/m.exec(header)?.[1]
  const published = Date.parse(stamp ?? '')
  if (!header.startsWith("# Title: HaGeZi's Threat Intelligence Feeds - mini version") || !Number.isFinite(published) ||
      published > Date.now() + 86400000 || !Number.isInteger(count) || count < 1000 || count > 300000) throw Error('Unexpected list header')

  const domains = new Set<string>()
  let lastYield = performance.now()
  for (const match of text.matchAll(/[^\n]+/g)) {
    const line = match[0].trim()
    if (!line || line.startsWith('#')) continue
    if (!domain.test(line) || domains.size >= count) throw Error('Unexpected domain')
    domains.add(line)
    if (domains.size % 1024 === 0 && performance.now() - lastYield > 4) {
      await yieldToBrowser()
      lastYield = performance.now()
    }
  }
  if (domains.size !== count) throw Error('Incomplete domain list')
  return { domains, published }
}

async function restore(): Promise<void> {
  const handle = await open(file(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('Invalid file')
    current = await parseList(await handle.readFile('utf8'))
  } finally {
    await handle.close()
  }
}

// The first navigation waits only for the local cache. An explicit refresh keeps using the previous snapshot.
export function loadThreatList(): Promise<void> | undefined {
  if (!initialized) {
    initialized = true
    loading = restore().catch(error => {
      unreadable = error.code !== 'ENOENT'
    }).finally(() => { loading = undefined })
  }
  return loading
}

async function refresh(ses: Session): Promise<void> {
  const response = await ses.fetch(source, {
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(25000)
  })
  const stream = response.body?.getReader()
  // Electron's Session.fetch constructs a Response with an empty url, even for a successful direct HTTPS fetch.
  if (response.status !== 200 || response.redirected || (response.url && response.url !== source) || !stream || Number(response.headers.get('content-length')) > limit) {
    await stream?.cancel()
    throw Error('Unexpected response')
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const { done, value } = await stream.read()
    if (done) break
    bytes += value.length
    if (bytes > limit) {
      await stream.cancel()
      throw Error('List too large')
    }
    chunks.push(value)
  }
  const data = Buffer.concat(chunks, bytes)
  const next = await parseList(data.toString('utf8'))
  if (next.published < Math.max(current?.published ?? 0, Date.now() - 7 * 86400000)) throw Error('Stale list')
  const path = file()
  const temp = path + '.' + randomUUID()
  const handle = await open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
    current = next
  } finally {
    await rm(temp, { force: true }).catch(() => undefined)
  }
}

export async function manageThreatList(ses: Session, action: 'status' | 'refresh' | 'remove', network: Session = ses): Promise<ThreatListStatus> {
  await loadThreatList()
  const status = (): ThreatListStatus => ({ domains: current?.domains.size ?? 0, published: current?.published ?? 0, unreadable })
  if (action === 'status') return editing ? { ...status(), pending: editing } : status()
  if (!ses.isPersistent() || editing || (action !== 'refresh' && action !== 'remove')) throw Error('Domain list unavailable')
  try {
    setEditing(action)
    if (action === 'refresh') await refresh(network)
    else {
      await rm(file(), { force: true })
      current = undefined
    }
    unreadable = false
    return status()
  } finally {
    setEditing()
  }
}

export function listedDomain(url: string): boolean {
  if (!current) return false
  const target = URL.parse(url)
  if (!target || (target.protocol !== 'https:' && target.protocol !== 'http:')) return false
  const host = target.hostname.replace(/\.$/, '')
  for (let suffix = host; suffix.includes('.'); suffix = suffix.slice(suffix.indexOf('.') + 1)) {
    // Never apply a public suffix entry to all of its independent sites.
    if (current.domains.has(suffix) && getDomain(suffix, { allowPrivateDomains: true, extractHostname: false })) return true
  }
  return false
}
