import { useEffect, useRef, useState } from 'react'
import { Search, Trash2, X } from 'lucide-react'
import type { HistoryEntry } from '@shared/types'
import { hostOf } from '@shared/urls'
import { Favicon } from '../components/Favicon'
import { invoke } from '../lib/api'
import { PageHeader, groupByDay } from './PagesApp'

export function HistoryPage(): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [resultQuery, setResultQuery] = useState<string>()
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const [failed, setFailed] = useState(false)
  const searching = query !== resultQuery

  const generation = useRef(0)
  const [hasMore, setHasMore] = useState(false)
  const load = async (q: string, last?: HistoryEntry): Promise<void> => {
    const current = ++generation.current
    setLoadingMore(true)
    setFailed(false)
    try {
      const rows = await invoke('history.list', { query: q || undefined, limit: 201, before: last?.visitedAt, beforeId: last?.id })
      if (current !== generation.current) return
      setResultQuery(q)
      setHasMore(rows.length > 200)
      setEntries((old) => [...(last ? old : []), ...rows.slice(0, 200)])
    } catch {
      if (current !== generation.current) return
      setFailed(true)
      setResultQuery(q)
      if (!last) setEntries([])
    } finally {
      if (current === generation.current) setLoadingMore(false)
    }
  }

  useEffect(() => {
    setHasMore(false)
    const t = setTimeout(() => void load(query), query ? 120 : 0)
    return () => {
      ++generation.current
      clearTimeout(t)
    }
  }, [query])

  const more = (): void => {
    if (!searching && !loadingMore && hasMore && entries.length) void load(query, entries.at(-1))
  }
  const root = useRef<HTMLDivElement>(null)
  const search = (value: string): void => {
    if (value === query) return
    root.current?.parentElement?.scrollTo(0, 0)
    setQuery(value)
  }
  useEffect(() => {
    const el = root.current?.parentElement
    if (!el) return
    const scroll = (): void => {
      if (!failed && el.scrollTop + el.clientHeight > el.scrollHeight - 400) more()
    }
    el.addEventListener('scroll', scroll)
    return () => el.removeEventListener('scroll', scroll)
  })

  return (
    <div
      className="min-h-full pb-16"
      ref={root}
    >
      <PageHeader title="History">
        <div className="flex h-9 w-[320px] max-w-full items-center gap-2 rounded-[10px] px-3 max-[640px]:order-last max-[640px]:w-full" style={{ background: 'var(--oa-pill)' }}>
          <Search size={14} className="oa-faint" />
          <input
            autoFocus
            value={query}
            onChange={e => search(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) search('')
            }}
            placeholder="Search history"
            aria-label="Search history"
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
          />
        </div>
        <button
          className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] px-3 text-[12.5px] font-medium"
          style={{ background: 'var(--oa-pill)' }}
          onClick={async () => {
            if (!confirm('Clear all browsing history?')) return
            await invoke('history.delete', { all: true })
            ++generation.current
            setFailed(false)
            setResultQuery(query)
            setHasMore(false)
            setLoadingMore(false)
            setEntries([])
          }}
        >
          <Trash2 size={13} /> Clear History
        </button>
      </PageHeader>
      <div className="mx-auto max-w-[860px] px-8 max-[520px]:px-3" aria-busy={searching || loadingMore} inert={searching}>
        {!searching && !failed && entries.length === 0 && <div className="py-20 text-center text-[13px] oa-faint">{query ? 'No matching history' : 'Your browsing history will show up here'}</div>}
        {groupByDay(entries, (e) => e.visitedAt).map(([day, list]) => (
          <section key={day} className="mb-6">
            <h2 className="mb-2 px-2 text-[12px] font-semibold uppercase tracking-wide oa-faint">{day}</h2>
            <div className="overflow-hidden rounded-[12px]" style={{ background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-divider)' }}>
              {list.map((e) => (
                <div key={e.id} className="group flex h-11 items-center gap-3 px-3 hover:bg-[var(--oa-hover)]" style={{ borderBottom: '1px solid var(--oa-divider)' }}>
                  <span className="w-16 shrink-0 whitespace-nowrap text-[11.5px] tabular-nums oa-faint">{new Date(e.visitedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>
                  <Favicon src={e.favicon} url={e.url} size={16} />
                  <a href={e.url} title={e.title || e.url} className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--oa-text)' }}>
                    {e.title || e.url}
                  </a>
                  <span className="max-w-[min(220px,30%)] shrink-0 truncate text-[12px] oa-faint max-[400px]:hidden">{hostOf(e.url)}</span>
                  <button
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] opacity-0 hover:bg-[var(--oa-pill)] group-hover:opacity-100 group-focus-within:opacity-100"
                    aria-label="Remove from history"
                    title="Remove from history"
                    onClick={async () => {
                      await invoke('history.delete', { id: e.id })
                      setEntries((list) => list.filter((x) => x.id !== e.id))
                    }}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        ))}
        {(hasMore || failed) && (
          <button className="mx-auto block rounded-[10px] px-4 py-2 text-[12.5px]" style={{ background: 'var(--oa-pill)' }} disabled={loadingMore} onClick={failed && !hasMore ? () => void load(query) : more}>
            {loadingMore ? 'Loading…' : failed ? 'Retry loading history' : 'Load more'}
          </button>
        )}
      </div>
    </div>
  )
}
