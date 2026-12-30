import { app } from 'electron'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { HistoryEntry } from '@shared/types'

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import type { HistoryReply, HistoryRequest } from './historySearch'

const histories = new Map<string, ReturnType<typeof createHistory>>()
type HistoryRefresh = (profileId: string, change?: { urls?: string[]; since?: number; until?: number } | { visited: string }) => void
let refreshSearch: HistoryRefresh | undefined

export function onHistoryInvalidated(refresh: HistoryRefresh): void {
  refreshSearch = refresh
}

app.on('will-quit', event => {
  if (event?.defaultPrevented) return
  for (const history of histories.values()) history.close()
})

export function profileHistory(id: string) {
  let history = histories.get(id)
  if (!history) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid profile')
    // Keep the original database in place for Default, including its WAL and visit IDs.
    const dir = id === 'default' ? app.getPath('userData') : join(app.getPath('userData'), 'Profiles', id)
    history = createHistory(dir, id)
    histories.set(id, history)
  }
  return history
}

export function dropProfileHistory(id: string): void {
  if (id === 'default') return
  // The profile directory is removed separately. Never open a missing or linked database on delete.
  histories.get(id)?.close(true)
  histories.delete(id)
}

function escapeLike(text: string): string {
  return text.replace(/[!%_]/g, '!$&')
}

function historyFilter(text: string): { sql: string; q: string } {
  const q = `%${escapeLike(text)}%`
  // SQLite limits LIKE patterns to 50,000 bytes after escaping.
  if (Buffer.byteLength(q) > 50_000 || text.includes('\0')) return { sql: 'instr(lower(url), lower(?)) OR instr(lower(title), lower(?))', q: text }
  return { sql: "url LIKE ? ESCAPE '!' OR title LIKE ? ESCAPE '!'", q }
}

// Few enough rows to delete between two frames of typing or scrolling.
const RANGE_STEP = 200

function rollback(d: DatabaseSync): void {
  // A full disk makes SQLite roll back by itself.
  if (d.isTransaction) d.exec('ROLLBACK')
}

function createHistory(dir: string, profileId: string) {
  const file = join(dir, 'history.sqlite')
  let db: DatabaseSync | null = null
  let retired = false
  let replaced = false
  let stmts: {
    saveSummary: StatementSync
    upsertHistory: StatementSync
    insertVisit: StatementSync
    updateMetadata: StatementSync
    getByUrl: StatementSync
  } | null = null

  function open(): DatabaseSync {
    if (retired) throw new Error('Profile was deleted')
    if (db) {
      // Reads, visits and deletion must see the latest metadata in event order.
      flushMetadata()
      return db
    }
    mkdirSync(dir, { recursive: true })
    const next = new DatabaseSync(file)
    try {
      stmts = prepare(next)
    } catch (error) {
      next.close()
      throw error
    }
    return (db = next)
  }

  function prepare(db: DatabaseSync): NonNullable<typeof stmts> {
    db.exec(`
      PRAGMA secure_delete = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL DEFAULT '',
        favicon TEXT,
        visited_at INTEGER NOT NULL,
        visit_count INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS history_visited ON history(visited_at DESC);
      CREATE TABLE IF NOT EXISTS history_baseline (
        history_id INTEGER PRIMARY KEY REFERENCES history(id) ON DELETE CASCADE,
        visited_at INTEGER NOT NULL,
        visit_count INTEGER NOT NULL,
        title TEXT NOT NULL,
        favicon TEXT
      );
      CREATE INDEX IF NOT EXISTS history_baseline_visited ON history_baseline(visited_at);
      CREATE TABLE IF NOT EXISTS visits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        visited_at INTEGER NOT NULL,
        transition TEXT NOT NULL DEFAULT 'link'
      );
      CREATE INDEX IF NOT EXISTS visits_url ON visits(url);
      CREATE INDEX IF NOT EXISTS visits_at ON visits(visited_at);
    `)
    // Chrome keeps single visits for 90 days.
    db.prepare('DELETE FROM visits WHERE visited_at < ?').run(Date.now() - 90 * 24 * 3600 * 1000)
    return {
      // Imported and legacy entries can have a last visit with no visits row. Retain one
      // summary before replacing it, excluding local visits already counted separately.
      saveSummary: db.prepare(`
        INSERT OR REPLACE INTO history_baseline (history_id, visited_at, visit_count, title, favicon)
        SELECT id, visited_at, MAX(1, visit_count - (SELECT count(*) FROM visits WHERE url = h.url)), title, favicon
        FROM history h WHERE url = ?
          AND h.visited_at IS NOT (SELECT v.visited_at FROM visits v WHERE v.url = h.url ORDER BY id DESC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.url = h.url AND v.visited_at = h.visited_at)
      `),
      upsertHistory: db.prepare(
        `INSERT INTO history (url, title, favicon, visited_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET visit_count = visit_count + 1, visited_at = excluded.visited_at,
         title = CASE WHEN excluded.title != '' THEN excluded.title ELSE history.title END,
         favicon = COALESCE(excluded.favicon, history.favicon)`
      ),
      insertVisit: db.prepare('INSERT INTO visits (url, visited_at, transition) VALUES (?, ?, ?)'),
      updateMetadata: db.prepare(`
        UPDATE history SET title = COALESCE($title, title), favicon = COALESCE($favicon, favicon)
        WHERE url = $url AND (title IS NOT COALESCE($title, title) OR favicon IS NOT COALESCE($favicon, favicon))
      `),
      getByUrl: db.prepare('SELECT * FROM history WHERE url = ?')
    }
  }

  function close(retire = false): void {
    if (retire) retired = true
    try {
      // Quitting must not leave part of a cleared range behind.
      if (!retired) range?.finish()
    } catch (error) {
      console.warn('Could not finish clearing history', error)
    }
    release()
  }

  function release(): void {
    flushMetadata()
    clearTimeout(idle)
    clearTimeout(logTimer)
    logTimer = undefined
    cancelSearches()
    void worker?.terminate()
    worker = undefined
    try {
      // The search thread can outlive this connection, which would leave the log on disk.
      db?.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // A damaged file or a full disk.
    }
    db?.close()
    db = null
    stmts = null
  }

  /** Damage never heals, and can surface in any statement long after the file opened. Keep the file aside once and start a new one. */
  function setAside(error: unknown): boolean {
    const code = Number((error as { errcode?: number } | null)?.errcode) & 255
    // SQLITE_CORRUPT and SQLITE_NOTADB.
    if (replaced || retired || (code !== 11 && code !== 26)) return false
    replaced = true
    console.warn('History is damaged. Starting a new file.', error)
    release()
    const kept = file + '.invalid-' + Date.now()
    for (const suffix of ['', '-wal']) if (existsSync(file + suffix)) renameSync(file + suffix, kept + suffix)
    rmSync(file + '-shm', { force: true })
    return true
  }

  function recovering<Args extends unknown[], T>(run: (...args: Args) => T): (...args: Args) => T {
    return (...args) => {
      try {
        return run(...args)
      } catch (error) {
        if (!setAside(error)) throw error
        return run(...args)
      }
    }
  }

  let logTimer: NodeJS.Timeout | undefined
  /** Deleted addresses stay in the write-ahead log until it is emptied. A search in progress can hold it, so try again. */
  function emptyLog(): void {
    clearTimeout(logTimer)
    logTimer = undefined
    try {
      if (db?.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) logTimer = setTimeout(emptyLog, 1000).unref()
    } catch (error) {
      console.warn('Could not empty the history log', error)
    }
  }

  /** Told of every visit recorded and of everything removed (chrome.history's events). */
  const historyWatchers = {
    visited: new Set<(entry: HistoryEntry) => void>(),
    removed: new Set<(removed: { allHistory: boolean; urls: string[] }) => void>()
  }

  const rowToEntry = (r: Record<string, unknown>): HistoryEntry => ({
    id: Number(r.id),
    url: String(r.url),
    title: String(r.title ?? ''),
    favicon: (r.favicon as string | null) ?? null,
    visitedAt: Number(r.visited_at),
    visitCount: Number(r.visit_count)
  })

  function recordable(url: string): boolean {
    return /^https?:/i.test(url) || url.startsWith('file:')
  }

  const addVisit = recovering((url: string, title: string, favicon: string | null, transition: string): void => {
    const d = open()
    const now = Date.now()
    d.exec('BEGIN')
    try {
      stmts!.saveSummary.run(url)
      stmts!.upsertHistory.run(url, title, favicon, now)
      stmts!.insertVisit.run(url, now, transition)
      d.exec('COMMIT')
    } catch (err) {
      rollback(d)
      throw err
    }
  })

  function recordVisit(url: string, title: string, favicon: string | null, transition = 'link'): void {
    if (retired || !recordable(url)) return
    let entry: HistoryEntry | null | undefined
    try {
      addVisit(url, title, favicon, transition)
      if (historyWatchers.visited.size) entry = historyFor(url)
    } catch (error) {
      // Navigation handlers call this. A full disk must not stop the page or raise Electron's error alert.
      console.warn('Could not save a visit', error)
      return
    }
    siteCache = undefined
    refreshSearch?.(profileId, { visited: url })
    if (entry) for (const tell of historyWatchers.visited) tell(entry)
  }

  const metadata = new Map<string, { title?: string; favicon?: string }>()
  let metadataTimer: NodeJS.Timeout | undefined

  function flushMetadata(): void {
    if (!metadata.size) return
    clearTimeout(metadataTimer)
    metadataTimer = undefined
    try {
      if (!retired) {
        for (const [url, entry] of metadata) {
          stmts!.updateMetadata.run({ $url: url, $title: entry.title ?? null, $favicon: entry.favicon ?? null })
        }
      }
    } catch (error) {
      console.warn('Failed to update history metadata', error)
    } finally {
      metadata.clear()
    }
  }

  function updateVisit(url: string, fields: { title?: string; favicon?: string | null }): void {
    if (retired || !recordable(url) || (!fields.title && !fields.favicon)) return
    try {
      if (!db) recovering(open)()
    } catch (error) {
      console.warn('Could not open history', error)
      return
    }
    const entry = metadata.get(url) ?? {}
    if (fields.title) entry.title = fields.title
    if (fields.favicon) entry.favicon = fields.favicon
    metadata.set(url, entry)
    // A continuously updating page must neither starve writes nor retain an unbounded queue.
    if (metadata.size >= 32) flushMetadata()
    else if (!metadataTimer) metadataTimer = setTimeout(flushMetadata, 100).unref()
  }

  function importVisits(rows: { url: string; title: string; visitedAt: number; visitCount: number }[]): number {
    if (retired) return 0
    const d = open()
    const stmt = d.prepare(
      `INSERT INTO history (url, title, visited_at, visit_count) VALUES (?, ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET visit_count = MAX(history.visit_count, excluded.visit_count),
       visited_at = MAX(history.visited_at, excluded.visited_at)`
    )
    let n = 0
    d.exec('BEGIN')
    try {
      for (const r of rows) {
        if (!recordable(r.url)) continue
        stmt.run(r.url, r.title ?? '', r.visitedAt, r.visitCount || 1)
        n++
      }
      d.exec('COMMIT')
    } catch (e) {
      rollback(d)
      throw e
    }
    if (n) {
      cancelSearches()
      refreshSearch?.(profileId)
    }
    return n
  }

  let worker: Worker | undefined
  let idle: NodeJS.Timeout | undefined
  let sequence = 0
  let generation = 0
  let siteCache: { template: string; read: Promise<HistoryReply> } | undefined
  const waiting = new Map<number, (reply: HistoryReply) => void>()
  function cancelSearches(): void {
    generation++
    siteCache = undefined
    for (const resolve of waiting.values()) resolve({})
    waiting.clear()
  }

  function readHistory(request: HistoryRequest): Promise<HistoryReply> {
    if (retired) return Promise.resolve({})
    recovering(open)()
    if (!worker) {
      const reader = new Worker(join(__dirname, 'historySearch.js'), { workerData: file, execArgv: [] })
      reader.unref()
      worker = reader
      reader.on('message', (reply: HistoryReply & { id: number }) => {
        waiting.get(reply.id)?.(reply)
        waiting.delete(reply.id)
      })
      reader.on('error', (error) => {
        console.warn('History search failed', error)
        if (worker === reader) setAside(error)
      })
      reader.on('exit', () => {
        if (worker !== reader) return
        worker = undefined
        cancelSearches()
      })
    }
    clearTimeout(idle)
    idle = setTimeout(() => {
      const reader = worker
      worker = undefined
      siteCache = undefined
      void reader?.terminate()
    }, 60_000)
    idle.unref()
    const id = ++sequence
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        waiting.delete(id)
        resolve({})
      }, 3000)
      waiting.set(id, (reply) => {
        clearTimeout(timeout)
        resolve(reply)
      })
      worker!.postMessage({ id, ...request })
    })
  }

  async function searchHistory(text: string, limit = 8): Promise<HistoryEntry[]> {
    const { rows } = await readHistory({ text, limit })
    return rows?.map(rowToEntry) ?? []
  }

  /** The last site's candidates are independent of the typed text. Share the in-flight read too. */
  async function siteSearchTerms(template: string, text: string, limit = 15): Promise<string[]> {
    if (retired || typeof template !== 'string' || typeof text !== 'string') return []
    if (!siteCache || siteCache.template !== template) siteCache = { template, read: readHistory({ template }) }
    const current = siteCache
    const started = generation
    const { terms } = await current.read
    if (!terms || started !== generation) {
      if (siteCache === current) siteCache = undefined
      return []
    }
    const q = text.trim().normalize().toLowerCase()
    const out: string[] = []
    for (const { term, key } of terms) {
      if (q && (!key.includes(q) || key === q)) continue
      out.push(term)
      if (out.length >= limit) break
    }
    return out
  }

  function listHistory(opts: { query?: string; limit?: number; before?: number; beforeId?: number }): HistoryEntry[] {
    const limit = opts.limit ?? 200
    const before = opts.before ?? Number.MAX_SAFE_INTEGER
    const d = open()
    if (opts.query) {
      const { sql, q } = historyFilter(opts.query)
      return d
        .prepare(`SELECT * FROM history WHERE (${sql}) AND (visited_at, id) < (?, ?) ORDER BY visited_at DESC, id DESC LIMIT ?`)
        .all(q, q, before, opts.beforeId ?? 0, limit)
        .map((r) => rowToEntry(r as Record<string, unknown>))
    }
    return d
      .prepare('SELECT * FROM history WHERE (visited_at, id) < (?, ?) ORDER BY visited_at DESC, id DESC LIMIT ?')
      .all(before, opts.beforeId ?? 0, limit)
      .map((r) => rowToEntry(r as Record<string, unknown>))
  }

  /** A long time range is cleared in steps and finished when the promise resolves. Everything else is done on return. */
  function deleteHistory(opts: { id?: number; all?: boolean; since?: number; until?: number; url?: string }): void | Promise<void> {
    if (opts.all) clearAll()
    else if (opts.id !== undefined || opts.url !== undefined) recovering(deletePage)(opts)
    else if (opts.since !== undefined) return deleteRange(opts.since, opts.until)
  }

  function deleted(urls: string[], change: { urls?: string[]; since?: number; until?: number }, allHistory = false): void {
    // The reader can still deliver a snapshot taken before the deletion.
    cancelSearches()
    emptyLog()
    refreshSearch?.(profileId, change)
    if (allHistory || urls.length) for (const tell of historyWatchers.removed) tell({ allHistory, urls })
  }

  /** Damaged files set aside since then can still hold visits from the cleared time. */
  function removeKept(since = 0): void {
    for (const name of readdirSync(dir)) {
      const at = /^history\.sqlite\.invalid-(\d+)(?:-wal)?$/.exec(name)?.[1]
      if (at && Number(at) >= since) rmSync(join(dir, name))
    }
  }

  /** New files leave nothing behind in free pages or the log, and need neither a healthy database nor free disk space. */
  function clearAll(): void {
    if (retired) return
    let ids: Record<string, unknown>[] = []
    try {
      ids = open().prepare('SELECT name, seq FROM sqlite_sequence').all()
    } catch (error) {
      console.warn('Could not read history before clearing it', error)
    }
    release()
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true })
    removeKept()
    try {
      // A list drawn before the clear must not delete a newer entry that reused its ID.
      const next = open().prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)')
      for (const { name, seq } of ids) next.run(String(name), Number(seq))
    } catch (error) {
      console.warn('Could not start a new history file', error)
    }
    deleted([], {}, true)
  }

  function deletePage(opts: { id?: number; url?: string }): void {
    const d = open()
    let urls: string[] = []
    d.exec('BEGIN')
    try {
      const rows = opts.id !== undefined
        ? d.prepare('DELETE FROM history WHERE id = ? AND (? IS NULL OR url = ?) RETURNING url').all(opts.id, opts.url ?? null, opts.url ?? null)
        : d.prepare('DELETE FROM history WHERE url = ? RETURNING url').all(opts.url!)
      urls = rows.map((r) => String(r.url))
      const url = opts.id !== undefined ? urls[0] : opts.url
      if (url !== undefined) d.prepare('DELETE FROM visits WHERE url = ?').run(url)
      d.exec('COMMIT')
    } catch (err) {
      rollback(d)
      throw err
    }
    deleted(urls, { urls: opts.url && opts.id === undefined ? [opts.url] : urls })
  }

  let range: { done: Promise<void>; finish: () => void } | undefined
  function deleteRange(since: number, until?: number): void | Promise<void> {
    if (range) return range.done.catch(() => undefined).then(() => deleteRange(since, until))
    const newest = recovering(open)().prepare('SELECT MAX(visited_at) AS at FROM history').get()
    // Pages visited while a long range is being cleared stay.
    const end = until ?? Math.max(Date.now(), Number(newest?.at ?? 0))
    const urls: string[] = []
    let from: number | undefined = since
    const step = (): void => {
      from = recovering(deleteStep)(from!, end, urls)
      // A time-range clear can also replace a result with an earlier version of the same URL.
      if (from === undefined) deleted(urls, { since, until })
    }
    removeKept(since)
    step()
    if (from === undefined) return
    const run = async (): Promise<void> => {
      try {
        while (from !== undefined && !retired) {
          await new Promise((resolve) => setTimeout(resolve, 0))
          if (from !== undefined && !retired) step()
        }
      } finally {
        range = undefined
      }
    }
    range = { done: run(), finish: () => { while (from !== undefined) step() } }
    return range.done
  }

  /** Clears the oldest visits of a range. Returns where the next step starts. */
  function deleteStep(since: number, until: number, urls: string[]): number | undefined {
    const d = open()
    const last = ['visits', 'history', 'history_baseline'].flatMap((table) =>
      d.prepare(`SELECT visited_at AS at FROM ${table} WHERE visited_at BETWEEN ? AND ? ORDER BY visited_at LIMIT 1 OFFSET ?`).all(since, until, RANGE_STEP).map((row) => Number(row.at)))
    const end = Math.min(until, ...last)
    d.exec('BEGIN')
    try {
      // Imported history can have a last visit with no corresponding row in visits.
      const affected = d.prepare(`
        SELECT url, SUM(n) AS n FROM (
          SELECT url, 1 AS n FROM visits WHERE visited_at BETWEEN ? AND ?
          UNION ALL
          SELECT url, 1 FROM history h WHERE visited_at BETWEEN ? AND ?
            AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.url = h.url AND v.visited_at = h.visited_at)
          UNION ALL
          SELECT h.url, b.visit_count FROM history_baseline b JOIN history h ON h.id = b.history_id
            WHERE b.visited_at BETWEEN ? AND ? AND b.visited_at != h.visited_at
        ) GROUP BY url
      `).all(since, end, since, end, since, end)
      d.prepare('DELETE FROM visits WHERE visited_at BETWEEN ? AND ?').run(since, end)
      d.prepare('DELETE FROM history_baseline WHERE visited_at BETWEEN ? AND ?').run(since, end)
      // Prefer the summary only when it is newer than every surviving recorded visit, and not itself due in a later step.
      const restored = d.prepare(`
        UPDATE history SET visited_at = b.visited_at, title = b.title, favicon = b.favicon
        FROM history_baseline b WHERE history.id = b.history_id AND history.visited_at BETWEEN ? AND ? AND b.visited_at NOT BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.url = history.url AND v.visited_at >= b.visited_at)
        RETURNING id
      `).all(since, end, since, until)
      const consume = d.prepare('DELETE FROM history_baseline WHERE history_id = ?')
      for (const row of restored) consume.run(row.id)
      // Entries with no visit left are deleted below. Rewriting them first would only cost time.
      const update = d.prepare(`
        UPDATE history SET visit_count = MAX(1, visit_count - ?),
          visited_at = CASE WHEN visited_at BETWEEN ? AND ?
            THEN COALESCE((SELECT MAX(visited_at) FROM visits WHERE url = history.url), visited_at)
            ELSE visited_at END
        WHERE url = ? AND (visited_at NOT BETWEEN ? AND ? OR EXISTS (SELECT 1 FROM visits WHERE url = history.url))
      `)
      for (const row of affected) update.run(row.n, since, end, row.url, since, end)
      for (const row of d.prepare('DELETE FROM history WHERE visited_at BETWEEN ? AND ? RETURNING url').all(since, end)) urls.push(String(row.url))
      d.exec('COMMIT')
    } catch (err) {
      rollback(d)
      throw err
    }
    return end < until ? end + 1 : undefined
  }

  /** For `chrome.history`: entries last visited in a time range, newest first, matching `text` in the URL or title. */
  function historyBetween(opts: { text?: string; since: number; until: number; limit: number }): HistoryEntry[] {
    const { sql, q } = historyFilter(opts.text ?? '')
    return open()
      .prepare(`SELECT * FROM history WHERE (${sql}) AND visited_at >= ? AND visited_at <= ? ORDER BY visited_at DESC LIMIT ?`)
      .all(q, q, opts.since, opts.until, opts.limit)
      .map((r) => rowToEntry(r as Record<string, unknown>))
  }

  function historyFor(url: string): HistoryEntry | null {
    open()
    const row = stmts!.getByUrl.get(url)
    return row ? rowToEntry(row as Record<string, unknown>) : null
  }

  /** Every visit kept for a URL, oldest first; a page from before visits were kept has the one its entry remembers. */
  function visitsFor(url: string): { id: number; visitedAt: number; transition: string }[] {
    const rows = open().prepare('SELECT id, visited_at, transition FROM visits WHERE url = ? ORDER BY visited_at').all(url) as { id: number; visited_at: number; transition: string }[]
    if (rows.length) return rows.map((r) => ({ id: Number(r.id), visitedAt: Number(r.visited_at), transition: String(r.transition) }))
    const entry = historyFor(url)
    return entry ? [{ id: entry.id, visitedAt: entry.visitedAt, transition: 'link' }] : []
  }

  /** Origins with a visit in a time range. */
  function originsVisited(since: number, until = Number.MAX_SAFE_INTEGER): string[] {
    const d = open()
    const rows = [
      ...(d.prepare('SELECT DISTINCT url FROM visits WHERE visited_at >= ? AND visited_at <= ?').all(since, until) as { url: string }[]),
      ...(d.prepare('SELECT h.url FROM history_baseline b JOIN history h ON h.id = b.history_id WHERE b.visited_at BETWEEN ? AND ?').all(since, until) as { url: string }[]),
      ...(d.prepare('SELECT url FROM history WHERE visited_at >= ? AND visited_at <= ?').all(since, until) as { url: string }[])
    ]
    const origins = new Set<string>()
    for (const { url } of rows) {
      try {
        const { origin } = new URL(url)
        if (origin !== 'null') origins.add(origin)
      } catch {
        // Not a URL with an origin.
      }
    }
    return [...origins]
  }

  /** Recover custom ports and subdomains for a site without materializing every visit. */
  function siteOrigins(domain: string): Set<string> {
    const origins = new Set<string>()
    const rows = open().prepare("SELECT url FROM history WHERE url LIKE ? ESCAPE '!'").iterate(`%${escapeLike(domain)}%`)
    for (const row of rows) {
      const url = URL.parse(String(row.url))
      if (url && (url.hostname === domain || url.hostname.endsWith('.' + domain))) origins.add(url.origin)
    }
    return origins
  }

  function mostVisited(limit: number): HistoryEntry[] {
    return open()
      .prepare('SELECT * FROM history ORDER BY visit_count DESC, visited_at DESC LIMIT ?')
      .all(limit)
      .map((r) => rowToEntry(r as Record<string, unknown>))
  }

  return {
    close, recordVisit, updateVisit, importVisits: recovering(importVisits), historyWatchers, searchHistory, siteSearchTerms, listHistory: recovering(listHistory), deleteHistory,
    historyBetween: recovering(historyBetween), historyFor: recovering(historyFor), visitsFor: recovering(visitsFor), originsVisited: recovering(originsVisited),
    siteOrigins: recovering(siteOrigins), mostVisited: recovering(mostVisited)
  }
}
