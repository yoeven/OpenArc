import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { unicodeHostAddress, unicodeHostPrefix } from './searchAddress'
import { addressSearchText, needsAddressDecoding } from '../shared/urls'

type SiteTerm = { term: string; key: string }
export type HistoryRequest = { text: string; limit: number } | { template: string }
export type HistoryReply = { rows?: Record<string, unknown>[]; terms?: SiteTerm[] }

const db = new DatabaseSync(workerData, { readOnly: true })
// Rank a host prefix before applying the row limit. Frequent title hits and
// URLs with a matching link embedded in their query must not crowd it out.
const relevance = 'MIN(visit_count, 20) DESC, visited_at DESC, id DESC LIMIT ?'
const hostOrder = `
  (url LIKE ? ESCAPE '!' OR url LIKE ? ESCAPE '!' OR url LIKE ? ESCAPE '!' OR url LIKE ? ESCAPE '!') DESC,
  ${relevance}`
const order = `ORDER BY ${hostOrder}`
const literal = `SELECT * FROM history WHERE url LIKE ? ESCAPE '!' OR title LIKE ? ESCAPE '!'`
const search = db.prepare(`${literal} ${order}`)
// A fuller port can have many more visits than the typed one. Imported roots can lack a slash.
const localSearch = db.prepare(`${literal} ORDER BY (url || '/' LIKE ? OR url || '/' LIKE ?) DESC, ${hostOrder}`)

// SQLite LIKE folds ASCII only. Keep that fast path and decode Chromium's escaped
// paths only on the worker, without changing the URL used for navigation.
const fold = (value: string): string => value.normalize().toLowerCase()
db.function('fold_text', { deterministic: true }, (value) => fold(String(value)))
const foldUrl = (url: string): string => fold(addressSearchText(url))
db.function('fold_url', { deterministic: true }, value => foldUrl(String(value)))
db.function('fold_idn', { deterministic: true }, value => foldUrl(unicodeHostAddress(String(value)) ?? ''))
db.function('idn_prefix', { deterministic: true }, (url, term) => Number(unicodeHostPrefix(String(url), String(term))))
const encodedSearch = db.prepare(`${literal} OR ((instr(url, '%') OR instr(url, '+')) AND instr(fold_url(url), ?)) ${order}`)
const longSearch = db.prepare(`SELECT * FROM history WHERE instr(fold_text(url), ?) OR instr(fold_text(title), ?) ORDER BY ${relevance}`)
const unicodeSearch = db.prepare(
  `SELECT * FROM history WHERE
     (length(title) <> octet_length(title) AND instr(fold_text(title), ?)) OR
     ((instr(url, '%') OR length(url) <> octet_length(url)) AND instr(fold_url(url), ?)) OR
     (instr(url, 'xn--') AND instr(fold_idn(url), ?))
   ORDER BY CASE WHEN instr(url, 'xn--') THEN idn_prefix(url, ?) ELSE 0 END DESC, ${hostOrder}`
)
const siteVisits = db.prepare(`SELECT url FROM history WHERE url LIKE ? ESCAPE '!' OR url LIKE ? ESCAPE '!' ORDER BY visited_at DESC, id DESC LIMIT 400`)
const escapeLike = (text: string): string => text.replace(/[!%_]/g, '!$&')

function siteTerms(template: string): SiteTerm[] {
  const [head] = template.split('%s')
  const base = URL.parse(head)
  const endpoint = URL.parse(template)
  if (!base || !endpoint) return []
  // URLSearchParams decodes keys such as filter%5Bterm%5D. Select the slot
  // by position so a fixed value containing a literal "%s" stays a filter.
  const params = [...endpoint.searchParams]
  const param = base.search && head.endsWith('=') ? params.splice(base.searchParams.size - 1, 1)[0]?.[0] : undefined
  const filters = new Map<string, string[]>()
  for (const [key, value] of params) {
    const values = filters.get(key)
    if (values) values.push(value)
    else filters.set(key, [value])
  }
  // Maps appends the viewport after the search term.
  const maps = template === 'https://www.google.com/maps/search/%s'
  // Match the search endpoint, not other pages that start with its path and also use "q".
  const prefix = param ? `${base.origin}${base.pathname}?` : head
  const pattern = escapeLike(prefix) + '%'
  if (Buffer.byteLength(pattern) > 50_000 || pattern.includes('\0')) return []
  const rows = siteVisits.iterate(pattern, pattern.replace('://www.', '://'))
  const seen = new Set<string>()
  const out: SiteTerm[] = []
  visits: for (const row of rows) {
    const visit = URL.parse(String(row.url))
    if (!visit || (endpoint.hash && visit.hash !== endpoint.hash)) continue
    // Extra unrelated keys are common. For each key in the template,
    // consume its fixed values exactly once and leave a single search term.
    const terms = param ? visit.searchParams.getAll(param) : []
    for (const [key, fixed] of filters) {
      const values = key === param ? terms : visit.searchParams.getAll(key)
      if (values.length !== fixed.length + (key === param ? 1 : 0)) continue visits
      for (const value of fixed) {
        const index = values.indexOf(value)
        if (index < 0) continue visits
        values.splice(index, 1)
      }
    }
    let term: string
    if (param) {
      if (visit.pathname !== base.pathname || terms.length !== 1) continue
      term = terms[0]
    } else {
      if (!visit.pathname.startsWith(base.pathname)) continue
      const path = visit.pathname.slice(base.pathname.length)
      if (!maps && path.includes('/')) continue
      try {
        term = decodeURIComponent(path.split('/')[0].replace(/\+/g, ' '))
      } catch {
        continue
      }
    }
    term = term.trim()
    const key = fold(term)
    if (!term || seen.has(key)) continue
    seen.add(key)
    out.push({ term, key })
  }
  return out
}

parentPort!.on('message', (request: HistoryRequest & { id: number }) => {
  const { id } = request
  if ('template' in request) {
    parentPort!.postMessage({ id, terms: siteTerms(request.template) })
    return
  }
  const { text, limit } = request
  const term = text.replace(/^https?:\/\//i, '') || text
  const clean = escapeLike(term)
  const longest = `https://www.${clean}%`
  // A pasted address over SQLite's LIKE limit would kill the worker and lose queued requests.
  if (Buffer.byteLength(longest) > 50_000 || term.includes('\0')) {
    const q = fold(term)
    parentPort!.postMessage({ id, rows: longSearch.all(q, q, limit) })
    return
  }
  const unicode = /[^\x00-\x7f]/.test(term)
  const encoded = !unicode && needsAddressDecoding(term)
  const local = /^localhost(?::\d+)?$/i.test(term)
  const query = local ? localSearch : unicode ? unicodeSearch : encoded ? encodedSearch : search
  const q = unicode ? fold(term) : `%${clean}%`
  const extra = local ? [`http://${term}/%`, `https://${term}/%`] : unicode ? [q, q] : encoded ? [fold(term)] : []
  const rows = query.all(q, q, ...extra, `https://${clean}%`, `http://${clean}%`, longest, `http://www.${clean}%`, limit)
  parentPort!.postMessage({ id, rows })
})
