import { watchSidebarSwipe } from './sidebarSwipe'
import { activeDownload, DownloadProgress, RetryDownload, downloadRow } from '../components/DownloadProgress'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  Archive,
  ArrowLeft,
  CircleArrowDown,
  Disc,
  File,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  Images,
  Layers,
  Pause,
  Play,
  RotateCcw,
  Search,
  SearchX,
  SlidersHorizontal,
  X,
  type LucideIcon
} from 'lucide-react'
import type { ArchiveEntry, Download, LibrarySection } from '@shared/types'
import { useStore, useWin } from '../lib/store'
import { ARCHIVE_FILTERS, archiveRows, type ArchiveFilter } from '../lib/archive'
import { invoke } from '../lib/api'
import { DownloadThumbnail, mediaKind, MediaTile } from '../components/DownloadMedia'
import { Favicon } from '../components/Favicon'
import { LIBRARY_RAIL, LibrarySpaces, SPACES_BOTTOM, SPACES_TOP } from './LibrarySpaces'

type DownloadFilter = 'all' | 'images' | 'videos' | 'documents'
type FileCategory = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'disk' | 'other'

interface FileKind {
  label: string
  icon: LucideIcon
  cat: FileCategory
}

interface DayGroup<T> {
  label: string
  items: T[]
}

const NAV: { id: LibrarySection; label: string; icon: LucideIcon }[] = [
  { id: 'media', label: 'Media', icon: Images },
  { id: 'downloads', label: 'Downloads', icon: CircleArrowDown },
  { id: 'spaces', label: 'Spaces', icon: Layers },
  { id: 'archive', label: 'Archived Tabs', icon: Archive }
]

const PLACEHOLDER: Record<LibrarySection, string> = {
  media: 'Search Media…',
  downloads: 'Search Downloads…',
  spaces: 'Search Spaces…',
  archive: 'Search Archive…'
}

const DOWNLOAD_FILTERS: { id: DownloadFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'images', label: 'Images' },
  { id: 'videos', label: 'Videos' },
  { id: 'documents', label: 'Documents' }
]

const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aiff'])
const ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'])
const DISK_EXT = new Set(['dmg', 'iso', 'img', 'pkg'])
const DOC_EXT = new Set(['doc', 'docx', 'txt', 'md', 'rtf', 'pages', 'odt', 'csv', 'xls', 'xlsx', 'numbers', 'ppt', 'pptx', 'key', 'json', 'epub'])

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DAY = 86_400_000

function kindOf(d: Pick<Download, 'filename' | 'mimeType'>): FileKind {
  const dot = d.filename.lastIndexOf('.')
  const ext = dot > 0 ? d.filename.slice(dot + 1).toLowerCase() : ''
  const mime = (d.mimeType || '').toLowerCase()
  if (DISK_EXT.has(ext) || mime.includes('diskimage')) return { label: 'Disk Image', icon: Disc, cat: 'disk' }
  const media = mediaKind(d)
  if (media === 'image') return { label: 'Image', icon: FileImage, cat: 'image' }
  if (media === 'video') return { label: 'Movie', icon: FileVideo, cat: 'video' }
  if (mime.startsWith('audio/') || AUDIO_EXT.has(ext)) return { label: 'Audio', icon: FileAudio, cat: 'audio' }
  if (ARCHIVE_EXT.has(ext) || /zip|compressed|x-tar|gzip/.test(mime)) return { label: 'Archive', icon: FileArchive, cat: 'archive' }
  if (ext === 'pdf' || mime === 'application/pdf') return { label: 'PDF Document', icon: FileText, cat: 'document' }
  if (DOC_EXT.has(ext) || mime.startsWith('text/') || /document|msword|spreadsheet|presentation/.test(mime)) return { label: 'Document', icon: FileText, cat: 'document' }
  return { label: 'Download', icon: File, cat: 'other' }
}

function hostOf(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol === 'blob:') return hostOf(u.pathname)
    return u.hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

function displayUrl(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return url
    const path = u.pathname === '/' ? '' : u.pathname
    return `${u.hostname.replace(/^www\./, '')}${path}${u.search}`
  } catch {
    return url
  }
}

function dayLabel(ts: number, todayStart: number, year: number): string {
  const date = new Date(ts)
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.max(0, Math.round((todayStart - start) / DAY))
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return `${days} days ago`
  if (days < 14) return '1 week ago'
  if (days < 30) return `${Math.floor(days / 7)} weeks ago`
  const month = MONTHS[date.getMonth()]
  return date.getFullYear() === year ? month : `${month} ${date.getFullYear()}`
}

function groupByDay<T>(items: T[], time: (item: T) => number): DayGroup<T>[] {
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const groups: DayGroup<T>[] = []
  for (const item of items) {
    const label = dayLabel(time(item), todayStart, now.getFullYear())
    const last = groups[groups.length - 1]
    if (last && last.label === label) last.items.push(item)
    else groups.push({ label, items: [item] })
  }
  return groups
}

export function LibraryPanel({ section, onSection, onClose }: { section: LibrarySection; onSection: (s: LibrarySection) => void; onClose: () => void }): React.JSX.Element {
  const [queries, setQueries] = useState<Record<LibrarySection, string>>({ media: '', downloads: '', spaces: '', archive: '' })
  const [filterOpen, setFilterOpen] = useState(false)
  const [downloadFilter, setDownloadFilter] = useState<DownloadFilter>('all')
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>('all')

  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The Spaces grid owns its horizontal scrolling.
    if (!panel.current || section === 'spaces') return
    return watchSidebarSwipe(panel.current, () => {}, () => {}, direction => {
      if (direction === 1) onClose()
    })
  }, [section, onClose])

  const query = queries[section]
  const needle = query.trim().toLowerCase()
  const setQuery = (value: string): void => setQueries((prev) => ({ ...prev, [section]: value }))
  const filters: { id: string; label: string }[] | null = section === 'downloads' ? DOWNLOAD_FILTERS : section === 'archive' ? ARCHIVE_FILTERS : null
  const filterValue: string = section === 'downloads' ? downloadFilter : archiveFilter
  const setFilter = (value: string): void => {
    if (section === 'downloads') setDownloadFilter(value as DownloadFilter)
    else setArchiveFilter(value as ArchiveFilter)
  }

  return (
    <div ref={panel} className="flex h-full w-full">
      <div className="flex h-full shrink-0 flex-col items-center" style={{ width: LIBRARY_RAIL }}>
        <div className="drag h-[46px] w-full shrink-0" />
        <nav className="flex min-h-0 flex-1 flex-col items-center justify-center gap-[6px]">
          {NAV.map((item) => (
            <RailButton key={item.id} icon={item.icon} label={item.label} active={section === item.id} onClick={() => onSection(item.id)} />
          ))}
        </nav>
        <div className="flex h-[52px] w-full shrink-0 items-center pl-[10px]">
          <button className="oa-icon-btn no-drag" onClick={onClose} title="Back" aria-label="Close Library">
            <ArrowLeft size={16} strokeWidth={1.9} />
          </button>
        </div>
      </div>

      {section === 'spaces' ? (
        <div className="relative h-full min-w-0 flex-1">
          <div className="drag absolute inset-x-0 top-0" style={{ height: SPACES_TOP }} />
          <div className="absolute inset-x-0" style={{ top: SPACES_TOP, bottom: SPACES_BOTTOM }}>
            <LibrarySpaces onClose={onClose} />
          </div>
        </div>
      ) : (
      <div className="flex h-full min-w-0 flex-1 flex-col pr-[10px]">
        <div className="drag flex h-[46px] shrink-0 items-center gap-2">
          <label className="no-drag flex h-9 min-w-0 flex-1 cursor-text items-center gap-2 rounded-[10px] px-3" style={{ background: 'var(--oa-pill)' }}>
            <Search size={15} strokeWidth={1.9} className="shrink-0" style={{ color: 'var(--oa-text-dim)' }} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                if (query || e.nativeEvent.isComposing) {
                  e.stopPropagation()
                  if (e.nativeEvent.isComposing) return
                  e.preventDefault()
                  setQuery('')
                } else e.currentTarget.blur()
              }}
              placeholder={PLACEHOLDER[section]}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--oa-text-dim)]"
              style={{ color: 'var(--oa-text)' }}
            />
            {query && (
              <button className="no-drag -mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full hover:bg-[var(--oa-hover)]" onMouseDown={e => e.preventDefault()} onClick={() => setQuery('')} aria-label="Clear search" style={{ color: 'var(--oa-text-dim)' }}>
                <X size={12} strokeWidth={2.2} />
              </button>
            )}
          </label>
          {filters && (
            <button
              onClick={() => setFilterOpen((v) => !v)}
              className="no-drag relative flex h-9 shrink-0 items-center gap-[6px] rounded-[10px] px-3 text-[12.5px] font-medium transition-colors duration-100"
              style={{ background: filterOpen ? 'var(--oa-active)' : 'var(--oa-pill)', color: filterOpen || filterValue !== 'all' ? 'var(--oa-text)' : 'var(--oa-text-dim)' }}
              aria-expanded={filterOpen}
            >
              <SlidersHorizontal size={14} strokeWidth={1.9} />
              Filter
              {filterValue !== 'all' && <span className="absolute right-[6px] top-[6px] h-[6px] w-[6px] rounded-full" style={{ background: 'light-dark(var(--oa-accent), color-mix(in srgb, var(--oa-accent) 45%, white))' }} />}
            </button>
          )}
        </div>

        <AnimatePresence initial={false}>
          {filters && filterOpen && (
            <motion.div
              key={section}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.12 }}
              className="flex shrink-0 flex-wrap gap-[6px] pb-[2px] pt-[4px]"
            >
              {filters.map((f) => {
                const selected = filterValue === f.id
                return (
                  <button
                    key={f.id}
                    aria-pressed={selected}
                    onClick={() => setFilter(f.id)}
                    className="h-[26px] rounded-full px-[10px] text-[12px] font-medium transition-colors duration-100"
                    style={{ background: selected ? 'var(--oa-active)' : 'var(--oa-pill)', color: selected ? 'var(--oa-text)' : 'var(--oa-text-dim)' }}
                  >
                    {f.label}
                  </button>
                )
              })}
            </motion.div>
          )}
        </AnimatePresence>

        <div className="relative min-h-0 flex-1">
          <AnimatePresence initial={false}>
            <motion.div
              key={section}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14, ease: 'easeOut' }}
              className="oa-scroll absolute inset-0 pb-3"
            >
              {section === 'media' ? (
                <MediaView needle={needle} />
              ) : section === 'downloads' ? (
                <DownloadsView needle={needle} filter={downloadFilter} />
              ) : (
                <ArchiveView needle={needle} filter={archiveFilter} />
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
      )}
    </div>
  )
}

function RailButton({ icon: Icon, label, active, onClick }: { icon: LucideIcon; label: string; active: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`no-drag flex h-[60px] w-[86px] flex-col items-center justify-center gap-[5px] rounded-[12px] px-1 transition-colors duration-100 ${active ? 'bg-[var(--oa-active)]' : 'hover:bg-[var(--oa-hover)]'}`}
      style={{ color: active ? 'var(--oa-text)' : 'var(--oa-text-dim)' }}
    >
      <Icon size={20} strokeWidth={1.7} style={active ? { color: 'light-dark(var(--oa-accent), color-mix(in srgb, var(--oa-accent) 45%, white))' } : undefined} />
      <span className="whitespace-nowrap text-[10.5px] font-medium leading-none tracking-[-0.01em]">{label}</span>
    </button>
  )
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button
      className="oa-icon-btn no-drag"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {children}
    </button>
  )
}

function EmptyState({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }): React.JSX.Element {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-[6px] px-8 pb-[46px] text-center">
      <Icon size={40} strokeWidth={1.4} className="mb-1" style={{ color: 'var(--oa-text-faint)' }} />
      <div className="text-[13px] font-bold" style={{ color: 'var(--oa-text)' }}>
        {title}
      </div>
      <div className="max-w-[240px] text-[12px] leading-[16px]" style={{ color: 'var(--oa-text-dim)' }}>
        {text}
      </div>
    </div>
  )
}

function NoResults(): React.JSX.Element {
  return <EmptyState icon={SearchX} title="No Results" text="Nothing here matches your search or filter." />
}

function Groups<T>({ groups, children }: { groups: DayGroup<T>[]; children: (item: T) => React.ReactNode }): React.JSX.Element {
  return (
    <>
      {groups.map((g) => (
        <section key={g.label}>
          <h3 className="pb-1 pl-1 pt-3 text-[11.5px] font-semibold" style={{ color: 'var(--oa-text-faint)' }}>
            {g.label}
          </h3>
          {g.items.map(children)}
        </section>
      ))}
    </>
  )
}

function MediaView({ needle }: { needle: string }): React.JSX.Element {
  const downloads = useStore((s) => s.app?.downloads)
  const items = useMemo(() => {
    const out: { d: Download; video: boolean }[] = []
    for (const d of downloads ?? []) {
      if (d.state !== 'completed') continue
      const cat = kindOf(d).cat
      if (cat !== 'image' && cat !== 'video') continue
      if (needle && !d.filename.toLowerCase().includes(needle) && !d.url.toLowerCase().includes(needle)) continue
      out.push({ d, video: cat === 'video' })
    }
    return out.sort((a, b) => b.d.startedAt - a.d.startedAt)
  }, [downloads, needle])

  if (!items.length) return needle ? <NoResults /> : <EmptyState icon={Images} title="No Media Yet" text="Images and videos you download will show up here." />
  return (
    <div className="grid grid-cols-2 gap-[10px] pt-[6px]">
      {items.map(({ d, video }) => (
        <MediaTile key={d.id} d={d} video={video} />
      ))}
    </div>
  )
}

function DownloadsView({ needle, filter }: { needle: string; filter: DownloadFilter }): React.JSX.Element {
  const downloads = useStore((s) => s.app?.downloads)
  const groups = useMemo(() => {
    const list = (downloads ?? []).filter((d) => {
      if (filter !== 'all') {
        const cat = kindOf(d).cat
        if (filter === 'images' && cat !== 'image') return false
        if (filter === 'videos' && cat !== 'video') return false
        if (filter === 'documents' && cat !== 'document') return false
      }
      return !needle || d.filename.toLowerCase().includes(needle) || d.url.toLowerCase().includes(needle)
    })
    list.sort((a, b) => b.startedAt - a.startedAt)
    return groupByDay(list, (d) => d.startedAt)
  }, [downloads, needle, filter])

  if (!groups.length) return needle || filter !== 'all' ? <NoResults /> : <EmptyState icon={CircleArrowDown} title="No Downloads Yet" text="Files you download will show up here." />
  return <Groups groups={groups}>{(d) => <DownloadRow key={d.id} d={d} />}</Groups>
}

const DownloadRow = memo(function DownloadRow({ d }: { d: Download }): React.JSX.Element {
  const kind = kindOf(d)
  const active = activeDownload(d)
  const paused = (d.state === 'paused' || !!d.canResume && d.state === 'interrupted')
  const failed = d.state === 'cancelled' || d.state === 'interrupted'
  const host = hostOf(d.url)
  const subtitle = d.state === 'cancelled' ? 'Cancelled' : d.state === 'interrupted' ? 'Failed' : host ? `${kind.label} from ${host}` : kind.label

  return (
    <div
      {...downloadRow(d)}
      className="group flex h-[44px] cursor-default items-center gap-[10px] rounded-[8px] px-2 hover:bg-[var(--oa-hover)] focus-visible:bg-[var(--oa-hover)]"
    >
      <DownloadIcon d={d} kind={kind} />
      <div className="min-w-0 flex-1" style={failed ? { opacity: 0.55 } : undefined}>
        <div className="truncate text-[13px] leading-[17px]" style={{ color: 'var(--oa-text)' }}>
          {d.filename}
        </div>
        {active ? (
          <DownloadProgress d={d} />
        ) : (
          <div className="truncate text-[11.5px] leading-[15px]" style={{ color: 'var(--oa-text-dim)' }}>
            {subtitle}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-[2px] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
        <RetryDownload d={d} />
        {active ? (
          <>
            {paused ? (
              <IconButton label="Resume" onClick={() => invoke('download.resume', { id: d.id })}>
                <Play size={13} strokeWidth={2} />
              </IconButton>
            ) : (
              <IconButton label="Pause" onClick={() => invoke('download.pause', { id: d.id })}>
                <Pause size={13} strokeWidth={2} />
              </IconButton>
            )}
            <IconButton label="Cancel" onClick={() => invoke('download.cancel', { id: d.id })}>
              <X size={14} strokeWidth={2} />
            </IconButton>
          </>
        ) : d.state === 'completed' ? (
          <IconButton label="Show in Finder" onClick={() => invoke('download.reveal', { id: d.id })}>
            <FolderOpen size={14} strokeWidth={1.9} />
          </IconButton>
        ) : null}
      </div>
    </div>
  )
})

function DownloadIcon({ d, kind }: { d: Download; kind: FileKind }): React.JSX.Element {
  if (kind.cat === 'image' && d.state === 'completed') return <DownloadThumbnail d={d} small />
  const Icon = kind.icon
  return (
    <span className="flex w-[22px] shrink-0 justify-center">
      <Icon size={20} strokeWidth={1.5} style={{ color: 'var(--oa-text-dim)' }} />
    </span>
  )
}

/** An archive can hold 2,000 tabs. Rows past the first pages mount as the list nears them. */
const ARCHIVE_PAGE = 200

function ArchiveView({ needle, filter }: { needle: string; filter: ArchiveFilter }): React.JSX.Element {
  const archive = useStore((s) => s.app?.archive)
  const profileId = useWin(w => w.profileId)
  const view = filter + needle
  const [page, setPage] = useState({ view, limit: ARCHIVE_PAGE })
  const limit = page.view === view ? page.limit : ARCHIVE_PAGE
  const rows = useMemo(() => archiveRows(archive, profileId, filter, needle).sort((a, b) => b.archivedAt - a.archivedAt), [archive, profileId, needle, filter])
  const groups = useMemo(() => groupByDay(rows.slice(0, limit), (e) => e.archivedAt), [rows, limit])

  if (!groups.length) return needle || filter !== 'all' ? <NoResults /> : <EmptyState icon={Archive} title="Nothing Archived Yet" text="Tabs you close or that get auto-archived will show up here." />
  return (
    <>
      <Groups groups={groups}>{(e) => <ArchiveRow key={e.id} entry={e} />}</Groups>
      {rows.length > limit && <NextPage key={view + limit} onNear={() => setPage({ view, limit: limit + ARCHIVE_PAGE })} />}
    </>
  )
}

function NextPage({ onNear }: { onNear: () => void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current!
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && onNear(), { root: el.closest('.oa-scroll'), rootMargin: '1200px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return <div ref={ref} className="h-px" />
}

const ArchiveRow = memo(function ArchiveRow({ entry }: { entry: ArchiveEntry }): React.JSX.Element {
  const restore = (): void => {
    invoke('archive.restore', { id: entry.id })
  }
  return (
    <div className="group flex h-[44px] cursor-default items-center gap-[10px] rounded-[8px] px-2 hover:bg-[var(--oa-hover)] focus-within:bg-[var(--oa-hover)]">
      <button title={entry.url} onClick={restore} className="flex h-full min-w-0 flex-1 items-center gap-[10px] text-left">
        <span className="flex w-[22px] shrink-0 justify-center">
          <Favicon src={entry.favicon} url={entry.url} size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] leading-[17px]" style={{ color: 'var(--oa-text)' }}>
            {entry.title || hostOf(entry.url) || entry.url}
          </span>
          <span className="block truncate text-[11.5px] leading-[15px]" style={{ color: 'var(--oa-text-dim)' }}>
            {displayUrl(entry.url)}
          </span>
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-[2px] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
        <IconButton label="Restore" onClick={restore}>
          <RotateCcw size={14} strokeWidth={1.9} />
        </IconButton>
        <IconButton label="Delete" onClick={() => invoke('archive.delete', { id: entry.id })}>
          <X size={14} strokeWidth={2} />
        </IconButton>
      </div>
    </div>
  )
})
