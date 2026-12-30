import { activeDownload, DownloadProgress, RetryDownload, downloadRow, formatBytes } from '../components/DownloadProgress'
import { mediaKind, MediaTile } from '../components/DownloadMedia'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Archive, Download, FileText, FolderOpen, Image, LayoutGrid, Pause, Play, RotateCcw, Search, Trash2, X } from 'lucide-react'
import type { Download as DownloadT } from '@shared/types'
import { hostOf } from '@shared/urls'
import { resolveTheme } from '@shared/theme'
import { Favicon } from '../components/Favicon'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'
import { ARCHIVE_FILTERS, ARCHIVE_TIMES, archiveRows, type ArchiveFilter } from '../lib/archive'
import { groupByDay } from './PagesApp'
import { spaceLabel } from '@shared/spaceIcons'
import { SpaceIcon } from '../components/SpaceIcon'

const SECTIONS = [
  { id: 'downloads', label: 'Downloads', icon: Download },
  { id: 'media', label: 'Media', icon: Image },
  { id: 'archive', label: 'Archived Tabs', icon: Archive },
  { id: 'spaces', label: 'Spaces', icon: LayoutGrid }
] as const

type Section = (typeof SECTIONS)[number]['id']

function sectionFor(path: string): Section {
  const value = path.replace(/^\/+|\/+$/g, '')
  return SECTIONS.find(s => s.id === value)?.id ?? 'downloads'
}

const DownloadRow = memo(function DownloadRow({ d }: { d: DownloadT }): React.JSX.Element {
  const active = activeDownload(d)
  return (
    <div {...downloadRow(d)} className="group flex h-14 items-center gap-3 px-3 hover:bg-[var(--oa-hover)] focus-visible:bg-[var(--oa-hover)] max-[520px]:gap-1.5" style={{ borderBottom: '1px solid var(--oa-divider)' }}>
      <FileText size={20} className="shrink-0 oa-dim" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium">{d.filename}</div>
        {active ? (
          <DownloadProgress d={d} />
        ) : (
          <div className="truncate text-[11.5px] oa-faint">
            {d.state === 'completed' ? formatBytes(d.totalBytes || d.receivedBytes) : d.state} · {hostOf(d.url)}
          </div>
        )}
      </div>
      <RetryDownload d={d} />
      {d.state === 'progressing' && (
        <button className="flex h-7 w-7 items-center justify-center rounded-[7px] hover:bg-[var(--oa-pill)]" title="Pause" onClick={() => invoke('download.pause', { id: d.id })}>
          <Pause size={13} />
        </button>
      )}
      {(d.state === 'paused' || !!d.canResume && d.state === 'interrupted') && (
        <button className="flex h-7 w-7 items-center justify-center rounded-[7px] hover:bg-[var(--oa-pill)]" title="Resume" onClick={() => invoke('download.resume', { id: d.id })}>
          <Play size={13} />
        </button>
      )}
      {active && (
        <button className="flex h-7 w-7 items-center justify-center rounded-[7px] hover:bg-[var(--oa-pill)]" title="Cancel download" onClick={() => invoke('download.cancel', { id: d.id })}>
          <X size={13} />
        </button>
      )}
      {d.state === 'completed' && (
        <button className="opacity-0 flex h-7 items-center gap-1.5 rounded-[7px] px-2 text-[12px] hover:bg-[var(--oa-pill)] group-hover:opacity-100 group-focus-within:opacity-100" title="Show in Finder" onClick={() => invoke('download.reveal', { id: d.id })}>
          <FolderOpen size={13} /> <span className="max-[580px]:hidden">Show in Finder</span>
        </button>
      )}
    </div>
  )
})

export function LibraryPage({ section }: { section: string }): React.JSX.Element {
  const incognito = useStore((s) => Object.values(s.app?.windows ?? {}).some((w) => w.kind === 'incognito'))
  const [selected, setCurrent] = useState(() => sectionFor(section))
  const current = incognito && (selected === 'archive' || selected === 'spaces') ? 'downloads' : selected
  const [queries, setQueries] = useState<Partial<Record<Section, string>>>({})
  const query = queries[current] ?? ''
  const searchLabel = 'Search ' + SECTIONS.find(s => s.id === current)?.label
  const root = useRef<HTMLDivElement>(null)
  const positions = useRef<Partial<Record<Section, number>>>({})
  useLayoutEffect(() => {
    const restore = (): void => setCurrent(sectionFor(location.pathname))
    const previous = history.scrollRestoration
    history.scrollRestoration = 'manual'
    window.addEventListener('popstate', restore)
    return () => {
      history.scrollRestoration = previous
      window.removeEventListener('popstate', restore)
    }
  }, [])
  useLayoutEffect(() => {
    const scroller = root.current?.parentElement
    if (!scroller) return
    scroller.scrollTop = positions.current[current] ?? 0
    const remember = (): void => { positions.current[current] = scroller.scrollTop }
    scroller.addEventListener('scroll', remember)
    return () => scroller.removeEventListener('scroll', remember)
  }, [current])
  const setQuery = (value: string): void => {
    if (value === query) return
    root.current?.parentElement?.scrollTo(0, 0)
    positions.current[current] = 0
    setQueries(prev => ({ ...prev, [current]: value }))
  }
  const files = useStore(s => current === 'downloads' || current === 'media' ? s.app?.downloads : undefined)
  const allSpaces = useStore(s => current === 'spaces' || current === 'archive' ? s.app?.spaces : undefined)
  const profiles = useStore(s => current === 'spaces' ? s.app?.profiles : undefined)
  const tabs = useStore(s => current === 'spaces' ? s.app?.tabs : undefined)
  const archived = useStore(s => current === 'archive' ? s.app?.archive : undefined)
  const [profileId, setProfileId] = useState<string | null>()
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>('all')
  useEffect(() => {
    if (current === 'archive' && profileId === undefined) invoke('browser.info').then(info => setProfileId(info.profileId))
  }, [current, profileId])
  const archiveAfter = useStore(s => current === 'archive' && profileId ? s.app?.profiles.find(p => p.id === profileId)?.archiveAfter ?? s.app?.settings.archiveAfter : undefined)
  const archiveDelay = archiveAfter && archiveAfter !== 'never' && ARCHIVE_TIMES.find(([value]) => value === archiveAfter)?.[1]
  const systemDark = useStore(s => s.systemDark)
  const q = query.trim().toLowerCase()

  const downloads = useMemo(() => (files ?? []).filter(d => !q || d.filename.toLowerCase().includes(q) || d.url.toLowerCase().includes(q)), [files, q])
  const media = useMemo(() => current === 'media' ? downloads.filter(d => d.state === 'completed' && mediaKind(d)) : [], [current, downloads])
  const spaces = useMemo(() => (allSpaces ?? []).filter(sp => !q || sp.name.toLowerCase().includes(q)), [allSpaces, q])
  const archive = useMemo(() => archiveRows(archived, profileId, archiveFilter, q), [archived, profileId, archiveFilter, q])

  const counts = useMemo(() => {
    const map = new Map<string, { pinned: number; today: number }>()
    if (!tabs) return map
    for (const t of Object.values(tabs)) {
      if (!t.spaceId || t.windowScope !== null || (t.location !== 'pinned' && t.location !== 'today')) continue
      const count = map.get(t.spaceId) ?? { pinned: 0, today: 0 }
      count[t.location]++
      map.set(t.spaceId, count)
    }
    return map
  }, [tabs])

  return (
    <div ref={root} className="flex min-h-full">
      <aside className="sticky top-0 flex h-screen w-[min(200px,40vw)] shrink-0 flex-col gap-0.5 p-3 max-[520px]:p-2" style={{ borderRight: '1px solid var(--oa-divider)' }}>
        <div className="mb-3 flex h-8 items-center gap-2 rounded-[8px] px-2.5" style={{ background: 'var(--oa-pill)' }}>
          <Search size={13} className="oa-faint" />
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) setQuery('')
            }}
            placeholder={searchLabel}
            aria-label={searchLabel}
            className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
          />
        </div>
        {SECTIONS.filter((s) => !incognito || s.id === 'downloads' || s.id === 'media').map((s) => (
          <button
            key={s.id}
            aria-current={current === s.id ? 'page' : undefined}
            className="flex h-9 items-center gap-2.5 rounded-[8px] px-2.5 text-[13px]"
            style={{ background: current === s.id ? 'var(--oa-active)' : undefined, fontWeight: current === s.id ? 600 : 400 }}
            onClick={() => {
              if (s.id === current) return
              history.pushState(null, '', `/${s.id}`)
              setCurrent(s.id)
            }}
          >
            <s.icon size={15} className="oa-dim" /> {s.label}
          </button>
        ))}
      </aside>
      <main className="min-w-0 flex-1 px-8 py-7 max-[520px]:px-3">
        {current === 'downloads' && (
          <>
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <h1 className="flex-1 text-[22px] font-bold tracking-tight">Downloads</h1>
              <button className="rounded-[8px] px-3 py-1.5 text-[12.5px]" style={{ background: 'var(--oa-pill)' }} onClick={() => invoke('download.clear')}>
                Clear List
              </button>
            </div>
            <div className="overflow-hidden rounded-[12px]" style={{ background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-divider)' }}>
              {downloads.length === 0 && <div className="py-16 text-center text-[13px] oa-faint">{q ? 'No matching downloads' : 'No downloads'}</div>}
              {downloads.map((d) => (
                <DownloadRow key={d.id} d={d} />
              ))}
            </div>
          </>
        )}
        {current === 'media' && (
          <>
            <h1 className="mb-4 text-[22px] font-bold tracking-tight">Media</h1>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(160px,100%),1fr))] gap-3">
              {media.map((d) => (
                <MediaTile key={d.id} d={d} video={mediaKind(d) === 'video'} showName />
              ))}
            </div>
            {media.length === 0 && <div className="py-16 text-center text-[13px] oa-faint">{q ? 'No matching media' : 'Images and videos you download show up here'}</div>}
          </>
        )}
        {current === 'archive' && (
          <>
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <h1 className="flex-1 text-[22px] font-bold tracking-tight">Archived Tabs</h1>
              <button
                className="flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[12.5px]"
                style={{ background: 'var(--oa-pill)' }}
                onClick={() => confirm('Delete all archived tabs and sidebar recovery points in this profile?') && invoke('archive.delete', { all: true })}
              >
                <Trash2 size={13} /> Clear Archive
              </button>
            </div>
            <p className="mb-5 text-[12.5px] oa-dim">Tabs you close{archiveDelay ? ` and Today tabs that go unused for ${archiveDelay}` : ''} are kept here for 90 days.</p>
            <div className="mb-4 flex flex-wrap gap-[6px]" role="group" aria-label="Filter archived tabs">
              {ARCHIVE_FILTERS.map(({ id, label }) => (
                <button key={id} onClick={() => setArchiveFilter(id)} aria-pressed={archiveFilter === id} className="h-[26px] rounded-full px-[10px] text-[12px] font-medium"
                  style={{ background: archiveFilter === id ? 'var(--oa-active)' : 'var(--oa-pill)', color: archiveFilter === id ? 'var(--oa-text)' : 'var(--oa-text-dim)' }}>
                  {label}
                </button>
              ))}
            </div>
            {profileId && !archive.length && <div className="py-16 text-center text-[13px] oa-faint">{q || archiveFilter !== 'all' ? 'No matching archived tabs' : 'Nothing archived yet'}</div>}
            {groupByDay(archive, (a) => a.archivedAt).map(([day, list]) => (
              <section key={day} className="mb-6">
                <h2 className="mb-2 px-1 text-[12px] font-semibold uppercase tracking-wide oa-faint">{day}</h2>
                <div className="overflow-hidden rounded-[12px]" style={{ background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-divider)' }}>
                  {list.map((a) => {
                    const space = allSpaces?.find((s) => s.id === a.spaceId)
                    return (
                      <div key={a.id} className="group flex h-11 items-center gap-3 px-3 hover:bg-[var(--oa-hover)] max-[520px]:gap-1.5" style={{ borderBottom: '1px solid var(--oa-divider)' }}>
                        <Favicon src={a.favicon} url={a.url} size={16} />
                        <span className="min-w-0 flex-1 truncate text-[13px]">{a.title || a.url}</span>
                        {space && <span className="max-w-[25%] shrink-0 truncate text-[11.5px] oa-faint max-[680px]:hidden">{spaceLabel(space)}</span>}
                        <span className="w-16 shrink-0 text-right text-[11.5px] oa-faint max-[680px]:hidden">{a.reason === 'auto' ? 'Auto' : ''}</span>
                        <button className="opacity-0 flex h-7 items-center gap-1 rounded-[7px] px-2 text-[12px] hover:bg-[var(--oa-pill)] group-hover:opacity-100 group-focus-within:opacity-100" title="Restore" onClick={() => invoke('archive.restore', { id: a.id })}>
                          <RotateCcw size={12} /> <span className="max-[580px]:hidden">Restore</span>
                        </button>
                        <button className="opacity-0 flex h-7 w-7 items-center justify-center rounded-[7px] hover:bg-[var(--oa-pill)] group-hover:opacity-100 group-focus-within:opacity-100" title="Delete" onClick={() => invoke('archive.delete', { id: a.id })}>
                          <X size={13} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </section>
            ))}
          </>
        )}
        {current === 'spaces' && profiles && (
          <>
            <h1 className="mb-4 text-[22px] font-bold tracking-tight">Spaces</h1>
            {spaces.length === 0 && <div className="py-16 text-center text-[13px] oa-faint">No matching spaces</div>}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(220px,100%),1fr))] gap-3">
              {spaces.map((sp) => {
                const count = counts.get(sp.id)
                const profile = profiles.find((p) => p.id === sp.profileId)
                const theme = resolveTheme(sp.theme, systemDark)
                return (
                  <button key={sp.id} className="overflow-hidden rounded-[14px] text-left" style={{ border: '1px solid var(--oa-divider)' }} onClick={() => invoke('space.activate', { spaceId: sp.id })}>
                    <div className="flex h-20 items-end p-3" style={{ background: theme.background, color: theme.text }}>
                      <span className="flex text-[20px]">
                        <SpaceIcon icon={sp.icon} size={20} />
                      </span>
                    </div>
                    <div className="p-3" style={{ background: 'var(--oa-overlay-bg)' }}>
                      <div className="truncate text-[13.5px] font-semibold">{sp.name}</div>
                      <div className="truncate text-[11.5px] oa-faint">
                        {count?.pinned ?? 0} pinned · {count?.today ?? 0} today · {profile?.name}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          </>
        )}
      </main>
    </div>
  )
}
