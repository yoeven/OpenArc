import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decryptChromiumValue } from './chromiumCrypto'

export interface OpenTab {
  url: string
  title: string
  pinned: boolean
}

interface SessionFile {
  path: string
  time: number
  encrypted: boolean
}

interface SessionTab {
  id: number
  window: number
  index: number
  current: number
  pinned: boolean
  pages: Map<number, { url: string; title: string }>
}

// Chromium's components/sessions/core: command_storage_backend.cc and session_service_commands.cc.
const SIGNATURE = 0x53534e53
const VERSION = { clear: 3, encrypted: 5 }
const COMMAND = { tabWindow: 0, tabIndex: 2, prunedBack: 5, navigation: 6, selectedPage: 7, windowType: 9, prunedFront: 11, pinned: 12, tabClosed: 16, windowClosed: 17, pruned: 24, complete: 255 }
const NORMAL_WINDOW = 0
const MAX_BYTES = 128 * 1024 * 1024
// While Chromium writes both copies, their names differ only by the time it takes to start each one.
const SAME_SESSION_MS = 60_000

function sessionFiles(profileDir: string): SessionFile[] {
  const files: SessionFile[] = []
  for (const [name, encrypted] of [['Sessions', false], ['Sessions_Encrypted', true]] as const) {
    const dir = join(profileDir, name)
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const time = entry.isFile() && /^Session_(\d+)$/.exec(entry.name)?.[1]
      if (time) files.push({ path: join(dir, entry.name), time: Number(time) / 1000, encrypted })
    }
  }
  return files.sort((a, b) => b.time - a.time)
}

function* commands(data: Buffer, key: Buffer | null): Generator<{ id: number; body: Buffer }> {
  const width = key ? 4 : 2
  let at = 8
  // A running browser can be halfway through its last record.
  while (at + width <= data.length) {
    const size = key ? data.readUInt32LE(at) : data.readUInt16LE(at)
    at += width
    if (!size || at + size > data.length) return
    const record = key ? decryptChromiumValue(data.subarray(at, at + size), key) : data.subarray(at, at + size)
    at += size
    if (!record?.length) throw new Error('Unreadable session record')
    yield { id: record[0], body: record.subarray(1) }
  }
}

/** Tab ID, page index, URL and title lead the record. The rest is page state that OpenArc leaves behind. */
function navigation(body: Buffer): { tab: number; index: number; url: string; title: string } | null {
  if (body.length < 16) return null
  const urlLength = body.readInt32LE(12)
  const titleAt = 16 + Math.ceil(urlLength / 4) * 4
  if (urlLength < 0 || titleAt + 4 > body.length) return null
  const titleLength = body.readInt32LE(titleAt) * 2
  if (titleLength < 0 || titleAt + 4 + titleLength > body.length) return null
  return {
    tab: body.readInt32LE(4),
    index: body.readInt32LE(8),
    url: body.toString('utf8', 16, 16 + urlLength),
    title: body.toString('utf16le', titleAt + 4, titleAt + 4 + titleLength)
  }
}

function replay(data: Buffer, key: Buffer | null): OpenTab[] | null {
  const tabs = new Map<number, SessionTab>()
  const windows = new Map<number, number>()
  let complete = false
  const tabFor = (id: number): SessionTab => {
    let tab = tabs.get(id)
    if (!tab) tabs.set(id, tab = { id, window: 0, index: 0, current: -1, pinned: false, pages: new Map() })
    return tab
  }
  const prune = (tab: SessionTab, from: number, count: number): void => {
    if (from < 0 || count <= 0) return
    if (tab.current >= from + count) tab.current -= count
    else if (tab.current >= from) tab.current = from - 1
    tab.pages = new Map([...tab.pages].filter(([i]) => i < from || i >= from + count).map(([i, page]) => [i < from ? i : i - count, page]))
  }
  for (const { id, body } of commands(data, key)) {
    if (id === COMMAND.complete) complete = true
    if (id === COMMAND.navigation) {
      const page = navigation(body)
      if (page) tabFor(page.tab).pages.set(page.index, { url: page.url, title: page.title })
      continue
    }
    if (body.length < 8) continue
    const target = body.readInt32LE(0)
    const value = body.readInt32LE(4)
    if (id === COMMAND.tabWindow) tabFor(value).window = target
    else if (id === COMMAND.tabIndex) tabFor(target).index = value
    else if (id === COMMAND.selectedPage) tabFor(target).current = value
    else if (id === COMMAND.pinned) tabFor(target).pinned = body[4] !== 0
    else if (id === COMMAND.prunedBack) prune(tabFor(target), value, Infinity)
    else if (id === COMMAND.prunedFront) prune(tabFor(target), 0, value)
    else if (id === COMMAND.pruned && body.length >= 12) prune(tabFor(target), value, body.readInt32LE(8))
    else if (id === COMMAND.windowType) windows.set(target, value)
    else if (id === COMMAND.tabClosed) tabs.delete(target)
    else if (id === COMMAND.windowClosed) windows.delete(target)
  }
  // Without this marker the browser stopped before it had written the whole session, and uses the file before it.
  if (!complete) return null
  return [...tabs.values()]
    .filter(tab => windows.get(tab.window) === NORMAL_WINDOW)
    .sort((a, b) => a.window - b.window || a.index - b.index || a.id - b.id)
    .flatMap(tab => {
      const pages = [...tab.pages].sort(([a], [b]) => a - b)
      const page = (pages.find(([i]) => i >= tab.current) ?? pages.at(-1))?.[1]
      return page && /^https?:\/\//i.test(page.url) && URL.canParse(page.url) ? [{ ...page, pinned: tab.pinned }] : []
    })
}

/**
 * Tabs in the browser's regular windows, or the ones it had when it last quit. Private windows are never written to these files.
 * `locked` means they are only available with the browser's Keychain key.
 */
export function readOpenTabs(profileDir: string, key: Buffer | null = null): { tabs: OpenTab[]; locked: boolean; failed: boolean } {
  const result = { tabs: [] as OpenTab[], locked: false, failed: false }
  const files = sessionFiles(profileDir)
  const clear = files.find(file => !file.encrypted)
  const newest = files.find(file => file.encrypted)
  const needsKey = !!newest && (!clear || newest.time - clear.time > SAME_SESSION_MS)
  if (needsKey && !key) return { ...result, locked: true }
  for (const file of files.filter(file => file.encrypted === needsKey)) {
    try {
      const { size } = lstatSync(file.path)
      if (size > MAX_BYTES) throw new Error('Session file is too large')
      const data = readFileSync(file.path)
      if (data.length < 8 || data.readInt32LE(0) !== SIGNATURE || data.readInt32LE(4) !== (needsKey ? VERSION.encrypted : VERSION.clear)) throw new Error('Unknown session format')
      const tabs = replay(data, needsKey ? key : null)
      if (tabs) return { ...result, tabs }
    } catch {
      result.failed = true
    }
  }
  return result
}
