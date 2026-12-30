import type { SearchEngineId, SearchResult } from './types'
import { addressSearchText, compactUrl, hostPortOf, isLikelyUrl, needsAddressDecoding, normalizeInput, searchUrl } from './urls'

export function matchPage(text: string): (title: string, url: string) => boolean {
  const q = text.trim().toLowerCase()
  const term = (q.replace(/^https?:\/\//, '') || q).normalize()
  const unicode = /[^\x00-\x7f]/.test(term)
  const words = term.includes(' ')
  const escaped = needsAddressDecoding(term)
  return (title, url) => {
    if (unicode) {
      if (title.normalize().toLowerCase().includes(term) || url.normalize().toLowerCase().includes(term)) return true
    } else {
      if (title.toLowerCase().includes(term) || url.toLowerCase().includes(term)) return true
      if (!escaped || (!url.includes('%') && !(words && url.includes('+')))) return false
    }
    return addressSearchText(url).normalize().toLowerCase().includes(term)
  }
}

/** An exact localhost port must survive both the tab limit and the final mixed result limit. */
export function bestHostMatch<T extends { url?: string }>(pages: T[], bare: string, aliasPrefix?: (url: string, bare: string) => boolean): T | undefined {
  if (!bare || /\s/.test(bare)) return
  const local = /^localhost(?::\d+)?$/.test(bare)
  const keepWWW = bare.startsWith('www.')
  let prefix: T | undefined
  for (const page of pages) {
    if (!page.url) continue
    // Skip URL parsing for title-only hits on canonical lowercase web addresses.
    if (!aliasPrefix && !page.url.includes(bare) && /^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:[/?#]|$)/.test(page.url)) continue
    const host = hostPortOf(page.url, keepWWW).toLowerCase()
    if (!host.startsWith(bare) && !aliasPrefix?.(page.url, bare)) continue
    if (!local || host === bare) return page
    prefix ??= page
  }
  return prefix
}

/** Build the same direct address and search rows before and after the history lookup. */
export function searchResults(text: string, pages: SearchResult[], engine: SearchEngineId, limit: number, aliasPrefix?: (url: string, bare: string) => boolean): SearchResult[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const bare = trimmed.toLowerCase().replace(/^https?:\/\//, '')
  const prefix = bestHostMatch(pages, bare.normalize(), aliasPrefix)
  const results: SearchResult[] = []
  if (isLikelyUrl(trimmed)) {
    const url = normalizeInput(trimmed, engine)
    const host = hostPortOf(url)
    const favicon = pages.find((p) => p.url && p.favicon && hostPortOf(p.url) === host)?.favicon
    results.push({ kind: 'url', id: 'url-' + url, title: compactUrl(url), url, favicon })
  } else if (prefix) results.push(prefix)
  results.push({ kind: 'search', id: 'search-' + trimmed, title: trimmed, url: searchUrl(trimmed, engine) })
  if (prefix && results[0] !== prefix) results.push(prefix)
  for (const page of pages) if (page !== prefix) results.push(page)
  return results.slice(0, limit)
}
