import { calculate } from '@shared/calculator'
import { folderPathQuery } from '@shared/barActions'
import { selectionSpaceId, sidebarHidden } from '@shared/sidebar'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsPresent } from 'motion/react'
import { ArrowRight, Calculator, X, Download, Globe, Info, Search, ShieldCheck, SlidersHorizontal, Cookie } from 'lucide-react'
import type { CommandBarOpenMode, SearchProvider } from '@shared/actions'
import type { OverlayState, Rect, SearchEngineId, SearchResult } from '@shared/types'
import { SEARCH_ENGINES, SITE_SEARCHES, siteSearchDomain, addressText, compactUrl, encodeInput, hostOf, hostPortOf, isLikelyUrl, localSearchShortcut, normalizeInput, pageLink, searchUrl } from '@shared/urls'
import { matchPage, searchResults } from '@shared/searchResults'
import { recentResults, searchableTab } from '@shared/recentTabs'
import { hasSpaceIcon } from '@shared/spaceIcons'
import { Favicon } from '../components/Favicon'
import { SpaceIcon } from '../components/SpaceIcon'
import { invoke, on } from '../lib/api'
import { usePageRadius } from '../lib/layout'
import { focusedTabOf, useStore } from '../lib/store'
import { DevToolbar } from '../shell/DevToolbar'
import { actionText, barActions, matchAction, type BarAction } from './barActions'

interface Mods {
  meta: boolean
  shift: boolean
  alt?: boolean
}

interface Row {
  id: string
  kind: 'tab' | 'page' | 'url' | 'search' | 'action'
  title: string
  subtitle?: string
  spaceName?: string
  destination?: string | null
  url?: string
  favicon?: string | null
  action?: BarAction
  remove?: () => void
  /** What the field shows once the row is reached with the arrow keys. */
  text: string
  run: (mods: Mods) => void
}

const rowTarget = (row: Row): string | undefined => row.kind === 'tab'
  ? JSON.stringify([row.url, row.destination])
  : row.action?.target?.() ?? row.url

interface SiteSearch {
  id: string
  name: string
  url: string
  domain: string
  /** Shortest text that offers the search. */
  min: number
  keyword: string
  /** Arc's brand colour for the capsule and the selected row; the rest use the theme's. */
  color?: string
}

/** Arc's own names where they differ from the engine's. */
const ENGINE_NAMES: Partial<Record<SearchEngineId, string>> = { bing: 'Microsoft Bing', brave: 'Brave' }
/** Read off Arc on a Display P3 screen as (129, 98, 60). */
const BRAND_COLORS: Partial<Record<SearchEngineId, string>> = { google: 'rgb(135, 96, 53)' }

/** Tab searches a search engine from its first letter (as in Arc), and OpenArc's site list from two. */
const ENGINES: SiteSearch[] = (Object.keys(SEARCH_ENGINES) as SearchEngineId[]).map(id => {
  const domain = hostOf(SEARCH_ENGINES[id].url)
  return { id: domain, name: ENGINE_NAMES[id] ?? SEARCH_ENGINES[id].name, keyword: id, url: SEARCH_ENGINES[id].url, domain, min: 1, color: BRAND_COLORS[id] }
})

function matchSite(text: string, sources: SiteSearch[]): SiteSearch | null {
  const t = text.trim().normalize().toLowerCase()
  if (!t || /\s/.test(t)) return null
  return sources.find(s => s.keyword === t) ?? sources.find(s => s.domain === t) ?? sources.find((s) => t.length >= s.min && (s.domain.startsWith(t) || !!s.keyword?.startsWith(t))) ?? null
}

const ink = (alpha: number): string => `light-dark(rgba(0, 0, 0, ${alpha}), rgba(255, 255, 255, ${alpha}))`
const SELECT = 'var(--oa-select)'
/** Glyphs on the white tiles and keycaps of a selected row: the selection colour at 70%. */
const ON_WHITE = `color-mix(in srgb, ${SELECT} 70%, #fff)`

/** Dimmed through `opacity` on the whole glyph: overlapping strokes, or a stroke over its fill, add up in a translucent colour. */
function ActionGlyph({ action, size, strokeWidth = 2, opacity }: { action: BarAction; size: number; strokeWidth?: number; opacity?: number }): React.JSX.Element {
  const Icon = action.icon
  return <Icon size={size} strokeWidth={strokeWidth} fill={action.filled ? 'currentColor' : 'none'} style={{ opacity }} />
}

/** Actions always sit on a tile. Favicons get a white tile only when selected, smaller in the compact editor. */
function RowIcon({ row, selected, compact = false }: { row: Row; selected: boolean; compact?: boolean }): React.JSX.Element {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  if (row.action) {
    return (
      <span className="flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[4px]" style={{ background: selected ? '#fff' : ink(0.05), color: selected ? ON_WHITE : ink(1) }}>
        <ActionGlyph action={row.action} size={16} strokeWidth={1.8} opacity={selected ? 1 : 0.68} />
      </span>
    )
  }
  if (row.url?.startsWith('openarc://')) {
    return (
      <span className="flex h-[24px] w-[24px] shrink-0 items-center justify-center" style={{ color: selected ? '#fff' : undefined }}>
        <Favicon url={row.url} size={16} className={selected ? '!text-white' : ''} />
      </span>
    )
  }
  if ((row.kind === 'tab' || row.kind === 'page' || row.kind === 'url') && row.favicon && failedSrc !== row.favicon) {
    return (
      <span className={`flex ${compact ? 'size-[22px]' : 'size-[24px]'} shrink-0 items-center justify-center rounded-[4px]`} style={{ background: selected ? '#fff' : undefined }}>
        <img src={row.favicon} alt="" width={16} height={16} draggable={false} className="rounded-[3px] object-contain" onError={() => setFailedSrc(row.favicon ?? null)} />
      </span>
    )
  }
  const Glyph = row.kind === 'search' ? Search : Globe
  const tile = selected && row.kind !== 'search'
  return (
    <span className={`flex ${compact ? 'size-[22px]' : 'size-[24px]'} shrink-0 items-center justify-center rounded-[4px]`} style={{ color: tile ? ON_WHITE : selected ? '#fff' : ink(1), background: tile ? '#fff' : undefined }}>
      <Glyph size={14.5} strokeWidth={2.3} style={{ opacity: selected ? 1 : 0.8 }} />
    </span>
  )
}

/** The icon beside the field follows the selected row; with nothing typed it stays the search glyph. */
function FieldIcon({ row, size = 18 }: { row?: Row; size?: number }): React.JSX.Element {
  if (row?.action) return <ActionGlyph action={row.action} size={16} strokeWidth={1.8} />
  if (row && row.kind !== 'search' && (row.favicon || row.url?.startsWith('openarc://'))) return <Favicon src={row.favicon} url={row.url} size={size} className="text-inherit!" />
  if (row && row.kind !== 'search') return <Globe size={14.5} strokeWidth={2.3} />
  return <Search size={14.5} strokeWidth={2.3} />
}

function ArgumentPill({ action, selected }: { action: BarAction; selected: boolean }): React.JSX.Element | null {
  const arg = action.argument
  if (!arg) return null
  return (
    <span
      className="ml-[8px] flex h-[24px] min-w-0 shrink items-center rounded-[5px] text-[13px] font-medium"
      style={{ background: ink(selected ? 0.125 : 0.05), color: selected ? '#fff' : ink(0.66), padding: arg.space ? '0 8.5px 0 2.5px' : '0 8.5px' }}
    >
      {arg.space && (
        <span className="mr-[6px] flex h-[18px] w-[18px] shrink-0 items-center justify-center">
          {hasSpaceIcon(arg.space.icon) ? <SpaceIcon icon={arg.space.icon} size={14} /> : <span className="block h-[7px] w-[7px] rounded-full" style={{ background: 'currentColor', opacity: 0.75 }} />}
        </span>
      )}
      {!!arg.path?.length && <span className="mr-[6px] min-w-0 shrink-[10] truncate">{arg.path.join(' / ')} /</span>}
      <span className="truncate">{arg.name}</span>
    </span>
  )
}

/** Renders the blurred page snapshot aligned behind the Command Bar card, matching Arc's dark frosted glass. */
function CommandBarGlass({ backdrop, cardLeft, cardTop }: { backdrop?: { rect: Rect; dataUrl: string }[]; cardLeft: number; cardTop: number }): React.JSX.Element {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {backdrop?.map((slot, i) => (
        <img
          key={i}
          src={slot.dataUrl}
          alt=""
          className="absolute max-w-none select-none"
          style={{
            left: slot.rect.x - cardLeft,
            top: slot.rect.y - cardTop,
            width: slot.rect.width,
            height: slot.rect.height,
            filter: 'blur(32px) saturate(1.4)'
          }}
        />
      ))}
      <div
        className="absolute inset-0"
        style={{
          background: backdrop?.length
            ? 'light-dark(rgba(246, 246, 248, 0.9), rgba(24, 24, 24, 0.873))'
            : 'light-dark(rgba(246, 246, 248, 0.96), rgba(24, 24, 24, 0.96))'
        }}
      />
    </div>
  )
}

const COMPACT_CARD_STYLE: React.CSSProperties = {
  background: 'transparent',
  boxShadow: '0 0 0 1px light-dark(rgba(0,0,0,0.12), rgba(0,0,0,0.65)), inset 0 0 0 1px light-dark(rgba(255,255,255,0.65), rgba(255,255,255,0.11)), 0 24px 64px rgba(0,0,0,0.52), 0 6px 20px rgba(0,0,0,0.28)',
  color: 'var(--oa-text)'
}

const CARD_STYLE: React.CSSProperties = {
  background: 'transparent',
  boxShadow: '0 0 0 0.5px light-dark(rgba(0,0,0,0.14), transparent), 0 30px 48px -16px rgba(0,0,0,0.34), 0 2px 10px rgba(0,0,0,0.1)',
  color: 'var(--oa-text)'
}

const privateShortcuts = [
  { title: 'Privacy and security', path: 'browser-settings/privacy', icon: ShieldCheck },
  { title: 'Downloads', path: 'library/downloads', icon: Download },
  { title: 'Site settings', path: 'browser-settings/privacy/content', icon: SlidersHorizontal },
  { title: 'Third-party cookies', path: 'browser-settings/privacy/cookies', icon: Cookie }
]

// Supported actions observed in ArcMod's blank Incognito window, in display order.
const privateActions = ['New Google Doc', 'Open Task Manager', 'Restore Data', 'New Notion Page', 'Open Profile Preferences']

// The overlay renderer belongs to one window. Dismissing the tip never writes a preference to disk.
let dismissedPrivateTip = false

function PrivateSearchInfo({ open, dismiss }: { open: (path: string) => void; dismiss: () => void }): React.JSX.Element {
  const button = 'h-[38px] shrink-0 rounded-[6px] bg-[#30305e] px-3 font-medium text-white hover:bg-[#41417a] focus-visible:outline focus-visible:outline-2'
  return (
    <div role="group" aria-label="Incognito search" className="relative z-[1] flex min-h-[56px] shrink-0 items-center gap-2 bg-black px-[10px] py-2 text-[13px] text-white" onMouseDown={e => e.preventDefault()}>
      <Info size={14} className="mx-1.5 shrink-0 opacity-60" />
      <div className="mr-auto min-w-0 leading-[16px]">
        <div className="font-semibold">Search suggestions stay on this device in Incognito.</div>
        <button className="text-white/70 underline hover:text-white" onClick={() => open('privacy')}>Privacy and security</button>
      </div>
      <button className={button} onClick={() => open('search')}>Search Settings…</button>
      <button className={button} onClick={dismiss}>Dismiss</button>
    </div>
  )
}

const NO_TERMS: string[] = []

export function CommandBar({ state, onClose }: { state: OverlayState; onClose: () => void }): React.JSX.Element {
  const present = useIsPresent()
  const app = useStore((s) => s.app)
  const win = useStore((s) => s.app?.windows[s.windowId])
  const searchEngine = app?.settings.searchEngine ?? 'google'
  const fullscreen = useStore(s => s.fullscreen)
  const focused = state.peekBehind ? app?.tabs[state.peekBehind] : app && win ? focusedTabOf(app, win) ?? undefined : undefined
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [typed, setTyped] = useState(state.query ?? '')
  const edited = useRef(false)
  const [tip, setTip] = useState<'icon' | 'open' | 'hidden'>(() => dismissedPrivateTip ? 'hidden' : 'icon')
  const [composing, setComposing] = useState(false)
  const [suppress, setSuppress] = useState(!!state.query)
  const [revision, setRevision] = useState(0)
  const context = useMemo(() => win && state.overlayId !== undefined
    ? { overlayId: state.overlayId, profileId: win.profileId, spaceId: win.activeSpaceId, spaceRevision: win.spaceRevision ?? 0, peekId: state.peekBehind }
    : null, [state.overlayId, win?.profileId, win?.activeSpaceId, win?.spaceRevision, state.peekBehind])
  const scope = useMemo(() => ({ profileId: context?.profileId, searchEngine, suggestions: app?.settings.searchSuggestions, revision }), [context, searchEngine, app?.settings.searchSuggestions, revision])
  const remoteEdit = useRef<{ scope: typeof scope; text: string } | null>(null)
  const localRead = useRef<{ profileId?: string; next?: () => void } | null>(null)
  const [matches, setMatches] = useState<{ results: SearchResult[]; resultsFor: string; scope: typeof scope; tabsOnly?: boolean } | null>(null)
  const [pick, setPick] = useState<{ id: string; target?: string } | 'retired' | null>(null)
  const pressed = useRef<{ context: typeof context; id: string; target?: string } | null>(null)
  const pickRow = (row: Row): void => setPick({ id: row.id, target: rowTarget(row) })
  const shortcuts = app?.settings.siteSearches ?? SITE_SEARCHES
  const sources = useMemo<SiteSearch[]>(() => [...ENGINES, ...shortcuts.map(s => {
    const domain = siteSearchDomain(s)
    const id = SITE_SEARCHES.some(original => original.keyword === s.keyword && original.url === s.url) ? domain : 'custom-' + s.keyword
    return { ...s, domain, id, min: 2 }
  })], [shortcuts])
  const localShortcut = useMemo(() => localSearchShortcut(typed, shortcuts), [typed, shortcuts])
  const [site, setSite] = useState<SiteSearch | null>(null)
  const [siteRevision, setSiteRevision] = useState(0)
  const [siteMatches, setSiteMatches] = useState<{ terms: string[]; scope: typeof scope } | null>(null)
  const terms = siteMatches?.scope === scope ? siteMatches.terms : NO_TERMS
  const [hovered, setHovered] = useState(-1)
  const mode = state.mode ?? 'new'
  const [actionScope, setActionScope] = useState(false)
  // Tab consumes a site keyword and arrow selection mirrors a row without changing typed.
  const pending = composing || !!site || actionScope || (pick !== null && pick !== 'retired') || (!!typed && (mode === 'new' || typed !== state.query))
  const reportedDraft = useRef(false)
  useLayoutEffect(() => {
    if (!present || state.overlayId === undefined || reportedDraft.current === pending) return
    reportedDraft.current = pending
    void invoke('overlay.commandDraft', { overlayId: state.overlayId, pending })
  }, [pending, present, state.overlayId])
  const targetTabId = state.tabId ?? state.peekBehind ?? focused?.id
  const target = targetTabId ? app?.tabs[targetTabId] : undefined
  const radius = usePageRadius()
  const devBar = state.developerAddress ? state.anchor : undefined
  const privateTip = win?.kind === 'incognito' && mode === 'new' && !state.anchor ? tip : 'hidden'
  const [devInitial, setDevInitial] = useState(!!devBar && state.developerAddress === 'shortcut')
  const slashActions = !site && !devInitial && typed.startsWith('/ ')
  const actionsOnly = actionScope || slashActions
  const [expanded, setExpanded] = useState(!devBar || devInitial)
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  useLayoutEffect(() => {
    const resize = (): void => setViewport({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const toolbarInsets = useRef(devBar ? window.innerWidth - devBar.width : 0).current
  const anchor = devBar ? undefined : state.anchor
  const limit = state.anchor ? 5 : 15

  useEffect(() => {
    inputRef.current?.focus()
    if (state.query) inputRef.current?.select()
  }, [])

  useLayoutEffect(() => {
    // A draft follows Space changes. An explicit choice must never turn
    // into permission to run the first result in the new Space.
    setPick(previous => previous === null ? null : 'retired')
    setHovered(-1)
    listRef.current?.scrollTo(0, 0)
  }, [context])

  // Site search also keeps its text on Escape. Wait for a fresh edit before sending it to the default engine.
  useLayoutEffect(() => {
    remoteEdit.current = null
  }, [scope, site])

  // A previous search can commit after the next picker has read the site's terms.
  // Refresh in place without clearing a deliberate row selection or the input.
  useLayoutEffect(() => {
    if (!site) return
    const host = hostPortOf(site.url)
    return on('siteHistoryChanged', changed => {
      if (changed === host) setSiteRevision(n => n + 1)
    })
  }, [site])

  useLayoutEffect(() => on('historyInvalidated', () => {
    remoteEdit.current = null
    setRevision(n => n + 1)
    setMatches(null)
    setSiteMatches(null)
    setHovered(-1)
  }), [])

  useEffect(() => {
    if (!context || !present || composing || !expanded || devInitial || actionsOnly || (!site && !typed.trim())) return
    let current = true
    let remote: ReturnType<typeof setTimeout> | undefined
    // A previous edit can still own the history worker. Only repeat the in-memory
    // lookup if this edit has had to wait, including time spent in the queue.
    let settled = false
    const request = { text: typed, limit, context, searchEngine }
    const preview = site || win?.kind === 'incognito' ? undefined : setTimeout(async () => {
      const results = await invoke('search.query', { ...request, tabsOnly: true }).catch(() => [])
      if (current && !settled && results.length) setMatches({ results, resultsFor: typed, scope, tabsOnly: true })
    }, 100)
    const query = async (): Promise<void> => {
      if (!current) return
      if (site) {
        const matches = await invoke('search.site', { site, text: typed, context })
        if (current) setSiteMatches({ terms: matches, scope })
        return
      }
      // Each profile has one history worker. Don't fill its queue with superseded edits.
      if (localRead.current && localRead.current.profileId === scope.profileId) {
        localRead.current.next = query
        return
      }
      const read: NonNullable<typeof localRead.current> = { profileId: scope.profileId }
      localRead.current = read
      let local: SearchResult[]
      try {
        local = await invoke('search.query', request)
      } catch {
        return
      } finally {
        settled = true
        clearTimeout(preview)
        if (localRead.current === read) {
          localRead.current = null
          read.next?.()
        }
      }
      if (!current) return
      setMatches({ results: local, resultsFor: typed, scope })
      if (localShortcut || win?.kind === 'incognito' || !SEARCH_ENGINES[searchEngine]?.suggest || isLikelyUrl(typed) || calculate(typed) !== undefined || local.length >= limit) return
      remote = setTimeout(async () => {
        if (remoteEdit.current?.scope !== scope || remoteEdit.current.text !== typed) return
        remoteEdit.current = null
        const terms = await invoke('search.suggest', { text: typed, context, searchEngine, searchSuggestions: scope.suggestions })
        if (!current || !terms.length) return
        const suggestions = terms.filter((s) => s.toLowerCase() !== typed.trim().toLowerCase()).map((s): SearchResult => ({
          kind: 'suggestion', id: `suggest-${s}`, title: s, url: searchUrl(s, searchEngine)
        }))
        setMatches({ results: [...local, ...suggestions].slice(0, limit), resultsFor: typed, scope })
      }, 90)
    }
    const timer = setTimeout(query, typed && !site ? 30 : 0)
    return () => {
      current = false
      if (localRead.current?.next === query) localRead.current.next = undefined
      clearTimeout(timer)
      clearTimeout(preview)
      clearTimeout(remote)
    }
  }, [typed, site, siteRevision, limit, scope, win?.kind, context, expanded, devInitial, actionsOnly, localShortcut, composing, present, state.overlayId])

  const close = (): void => onClose()
  const dismiss = (e: React.MouseEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget) return
    if (e.button !== 0 || e.metaKey || e.shiftKey || e.ctrlKey || e.altKey || state.peekBehind || sidebarHidden(win) || state.overlayId === undefined) return close()
    invoke('overlay.pickSidebar', { overlayId: state.overlayId, x: e.clientX, y: e.clientY })
  }
  const openMode = (mods: Mods): CommandBarOpenMode =>
    mods.alt ? mods.meta && win?.kind !== 'incognito' ? 'little' : 'peek'
      : mods.shift && win?.kind !== 'little' ? 'split' : mods.meta ? 'new' : 'open'
  const open = (url: string, mods: Mods, route = false, provider?: SearchProvider): void => {
    if (context) void invoke('overlay.choose', { ...context, kind: openMode(mods), url, route, provider })
  }
  const openResult = (result: SearchResult, mods: Mods): void => {
    if (!context || !result.url) return
    if (result.kind !== 'tab') return open(result.url, mods, result.kind === 'url')
    const tab = result.tabId && app?.tabs[result.tabId]
    if (!app || !tab) return
    const kind = !devBar && !mods.meta && !mods.shift && !mods.alt ? 'select' : openMode(mods)
    void invoke('overlay.choose', { ...context, kind, tabId: tab.id, url: result.url, destination: selectionSpaceId(app, tab) })
  }

  const openTyped = (mods: Mods): void => {
    const address = isLikelyUrl(typed)
    open(normalizeInput(typed, searchEngine), mods, address, address ? undefined : searchEngine)
  }

  const q = typed.trim().normalize().toLowerCase()
  const actionQuery = slashActions ? q.slice(1).trim() : q
  // The overlay already has the window's recent tabs, including on the first frame after launch.
  const recent = useMemo(() => ((!q || devInitial) && !site && !actionsOnly && app && win ? recentResults(app, win) : null), [!!q, devInitial, site, actionsOnly, app, win])
  const currentMatches = !actionsOnly && matches?.scope === scope ? matches : null
  const results = useMemo(() => {
    if (recent) return recent
    if (site || actionsOnly || !q) return []
    const matchesPage = matchPage(typed)
    const matchesAddress = (title: string, url: string, alias?: string): boolean =>
      matchesPage(title, url) || (!!alias && matchesPage('', alias))
    // A tab may close, move between profiles or navigate while this picker is open.
    const live = currentMatches?.results.flatMap((r) => {
      if (r.kind === 'archive' && !app?.archive.some(a => a.profileId === win?.profileId && 'archive-' + a.id === r.id)) return []
      if (r.kind !== 'tab') return [r]
      const tab = r.tabId && app?.tabs[r.tabId]
      if (!tab || !win || !searchableTab(tab, win)) return []
      const title = tab.customTitle || tab.title || hostOf(tab.url) || 'New Tab'
      if (tab.url === r.url && title === r.title && tab.favicon === r.favicon) return [r]
      const searchAlias = tab.url === r.url ? r.searchAlias : undefined
      return matchesAddress(title, tab.url, searchAlias) ? [{ ...r, title, url: tab.url, searchAlias, subtitle: compactUrl(tab.url), favicon: tab.favicon }] : []
    }) ?? []
    if (currentMatches?.resultsFor === typed) return live
    // Keep compatible rows while waiting. Never show an old query as a clickable address or search.
    const pages = live.filter((r) =>
      (r.kind === 'tab' || r.kind === 'history' || r.kind === 'archive') && r.url && matchesAddress(r.title, r.url, r.searchAlias)
    )
    return searchResults(typed, pages, searchEngine, limit)
  }, [recent, site, actionsOnly, q, typed, currentMatches, searchEngine, limit, app?.tabs, app?.archive, win?.kind, win?.id, win?.profileId, win?.peekTabId])

  // Inline autocomplete from the best tab/history host:port match (e.g. "localh" → "localhost:3000").
  const completionTarget = useMemo(() => {
    // Keep the matching host selected through the debounce and IPC round trip.
    // Other edits must wait for their own results, especially after replacing a selection.
    if (composing || !currentMatches || !typed.startsWith(currentMatches.resultsFor) || !q || suppress || /\s/.test(typed) || site) return null
    const localPort = /^(?:localhost$|[\w-]*[a-z][\w-]*:\d*$)/.test(q)
    // History may have the exact port even if a longer one is already open.
    if (localPort && currentMatches.tabsOnly && /:\d+$/.test(q)) return null
    if (!localPort && isLikelyUrl(q)) return null
    if (localPort && results.some((r) => (r.kind === 'tab' || r.kind === 'history') && r.url && hostPortOf(r.url) === q)) return null
    // The shorter query's capped rows may omit an open exact port until the new lookup arrives.
    if (localPort && currentMatches.resultsFor !== typed && app && win && Object.values(app.tabs).some(t => searchableTab(t, win) && hostPortOf(t.url) === q)) return null
    const scheme = typed.match(/^https?:\/\//i)?.[0] ?? ''
    const bare = q.slice(scheme.length)
    if (!bare) return null
    for (const r of results) {
      if (!r.url || (r.kind !== 'tab' && r.kind !== 'history')) continue
      const host = hostPortOf(pageLink(r.url), bare.startsWith('www.'))
      if (localPort && !host.toLowerCase().startsWith(bare.split(':')[0] + ':')) continue
      if (host.toLowerCase().startsWith(bare) && host.length > bare.length) return { result: r, text: `${scheme}${host}` }
    }
    return null
  }, [results, q, typed, suppress, site, currentMatches, composing, app?.tabs, win])

  const answer = site || actionsOnly || devInitial || isLikelyUrl(typed) ? undefined : calculate(typed)
  const actions = useMemo(() => {
    if (!app || !win || (!q && !actionsOnly) || site || devInitial) return []
    const entries = barActions({ app, win, tab: focused, fullscreen }, (actionId, target) => {
      if (context) void invoke('overlay.choose', { ...context, kind: 'action', actionId, target })
    })
    if (!devBar && actionQuery.startsWith('search ')) {
      for (const source of sources) entries.push({
        id: 'scope-' + source.id,
        title: 'Search ' + source.name,
        icon: Search,
        target: () => JSON.stringify([source.name, source.url]),
        run: () => enterSite(source)
      })
    }
    return entries
  }, [app, win, focused, fullscreen, state.overlayId, state.peekBehind, !!q, actionsOnly, actionQuery.startsWith('search '), site, devInitial, devBar, sources])

  const rows: Row[] = useMemo(() => {
    if (site) {
      const text = typed.trim()
      const relevant = terms.filter((term) => {
        const key = term.normalize().toLowerCase()
        return key.includes(q) && key !== q
      })
      return (text ? [text, ...relevant] : relevant).slice(0, limit).map((term) => ({
        id: `site-${term}`,
        kind: 'search',
        url: site.url,
        title: term,
        text: term,
        run: (mods) => open(site.url.replace('%s', encodeInput(term)), mods, false, site)
      }))
    }
    const shortcuts = (): Row[] => privateShortcuts.map(({ title, path, icon }) => {
      const url = 'openarc://' + path
      const run = () => open(url, { meta: false, shift: false })
      return { id: path, kind: 'action', title, text: title, action: { id: path, title, icon, run }, run }
    })
    if (win?.kind === 'incognito' && !targetTabId && !q && !anchor && !actionsOnly) return shortcuts()
    const pages: Row[] = []
    // ⌘L opens on the current document. Keep the preselected address out of the search pipeline.
    if (devInitial && target) {
      const url = normalizeInput(typed, searchEngine)
      const current = typed === addressText(target.url)
      pages.push({
        id: 'current-' + target.id, kind: 'url', url, text: typed,
        title: current ? target.customTitle || target.title || typed : typed,
        favicon: current ? target.favicon : undefined,
        run: openTyped
      })
    }
    const suggestions: Row[] = []
    let search: Row | undefined
    for (const r of results) {
      if (devInitial && (r.tabId === targetTabId || r.url === target?.url)) continue
      // While completing a localhost port, the host and literal search are the two choices.
      // Dismissing the suffix or typing the exact port restores the direct address.
      if (r.kind === 'url' && completionTarget) continue
      if (r.kind === 'tab' || r.kind === 'history' || r.kind === 'archive' || r.kind === 'url') {
        const tab = r.tabId && app?.tabs[r.tabId]
        const spaceId = app && tab ? selectionSpaceId(app, tab) : undefined
        const title = r.kind === 'url' ? r.title : pageLink(r.title)
        const text = r.kind === 'url' ? typed : r.url ? addressText(r.url, 'suggestion') : title
        pages.push({
          id: r.id,
          kind: r.kind === 'tab' ? 'tab' : r.kind === 'url' ? 'url' : 'page',
          title,
          subtitle: devBar && r.url && r.kind === 'tab' ? text : r.kind === 'tab' || !q ? undefined : r.subtitle,
          destination: spaceId,
          spaceName: spaceId && spaceId !== win?.activeSpaceId ? app?.spaces.find((sp) => sp.id === spaceId)?.name : undefined,
          url: r.url,
          favicon: r.favicon,
          remove: r.kind === 'history' && context && r.url
            ? () => void invoke('search.removeHistory', { id: Number(r.id.slice('history-'.length)), url: r.url!, context })
            : undefined,
          text,
          run: (mods) => openResult(r, mods)
        })
      } else if (r.kind === 'search' || r.kind === 'suggestion') {
        const row: Row = { id: r.id, kind: 'search', title: r.title, text: r.title, url: r.url, run: (mods) => r.url && open(r.url, mods, false, searchEngine) }
        if (r.kind === 'search') search = row
        else suggestions.push(row)
      }
    }
    if (devInitial) return (win?.kind === 'incognito' ? [...pages, ...shortcuts()] : pages).slice(0, limit)
    // The main process already put its best page first (a host that starts with the query, or the URL typed).
    const pageFirst = results.length > 0 && results[0].kind !== 'search' && results[0].kind !== 'suggestion'
    if (completionTarget) {
      const i = pages.findIndex((r) => r.id === completionTarget.result.id)
      if (i > 0) pages.unshift(...pages.splice(i, 1))
    }

    const folder = folderPathQuery(actionQuery)
    const matched = actions
      .map((a, i) => ({ a, i, s: actionQuery ? matchAction(a, actionQuery, folder) : 1 }))
      .filter((x) => x.s > 0)
      // Among equal text matches Arc lists the shorter one first; keyword matches keep the catalogue's order.
      .sort((x, y) => y.s - x.s || (x.s >= 2 ? actionText(x.a).length - actionText(y.a).length : 0) || x.i - y.i)
      .map(({ a, s }) => ({
        s,
        row: {
          id: a.id,
          kind: 'action',
          title: a.title,
          action: a,
          text: actionText(a),
          run: a.run
        } satisfies Row
      }))
    if (actionsOnly) {
      if (!actionQuery && win?.kind === 'incognito' && !targetTabId) {
        const rank = (title: string) => privateActions.indexOf(title) + 1 || privateActions.length + 1
        matched.sort((a, b) => rank(a.row.title) - rank(b.row.title))
      }
      return matched.slice(0, limit).map(m => m.row)
    }
    const strong = matched.filter((m) => m.s >= 2).map((m) => m.row)
    const weak = matched.filter((m) => m.s < 2).map((m) => m.row)
    const lead = search ? [search] : []

    // As measured on Arc: an action that starts with the query leads unless the query completes to a site or reads as a URL.
    // A single letter is a page search there: actions only follow the pages.
    const letter = q.length < 2
    const actionFirst = !letter && matched.length > 0 && matched[0].s >= 3 && !completionTarget && !isLikelyUrl(typed)
    const top = pageFirst ? pages.slice(0, 1) : []
    const list = letter
      ? [...top, ...lead, ...pages.slice(top.length), ...matched.filter((m) => m.s >= 3).map((m) => m.row), ...suggestions]
      : actionFirst
      ? [strong[0], ...lead, ...strong.slice(1), ...pages, ...weak, ...suggestions]
      : pageFirst
        ? [pages[0], ...lead, ...pages.slice(1, 6), ...strong, ...weak, ...pages.slice(6), ...suggestions]
        : [...lead, ...pages.slice(0, 5), ...strong, ...weak, ...pages.slice(5), ...suggestions]
    if (answer !== undefined) {
      const run = (): void => {
        if (context) void invoke('overlay.choose', { ...context, kind: 'calculate', expression: typed })
      }
      // While the field completes to a site, Return opens that site, so it stays first.
      list.splice(completionTarget ? 1 : 0, 0, {
        id: 'answer-' + typed, kind: 'action', title: answer, text: answer, subtitle: 'Copy result',
        action: { id: 'calculator', title: answer, icon: Calculator, run }, run
      })
    }
    return list.slice(0, limit)
  }, [results, actions, terms, typed, site, actionsOnly, actionQuery, completionTarget, answer, limit, context, win?.kind, targetTabId, devBar, devInitial, devInitial && target, searchEngine, app?.tabs, app?.splits, app?.spaces])

  // A local command can include a Space, folder or custom search name. Even
  // if a history reply later reorders the list, keep this edit on the device.
  useLayoutEffect(() => {
    if (rows[0]?.action || (q.includes('/') && rows.some(row => row.action?.argument?.folderSpaceId))) remoteEdit.current = null
  }, [rows, q])

  // Keep a deliberate choice through reordering. If its target disappears,
  // Return must not run a replacement command or search for the draft.
  const selected = pick === null ? 0 : pick === 'retired' ? -1 : rows.findIndex(row => row.id === pick.id && rowTarget(row) === pick.target)
  // The next native edit starts from the mirrored value. Keep the scope on it.
  const mirror = pick !== null && selected >= 0 ? (slashActions ? '/ ' : '') + rows[selected].text : null
  const completion = completionTarget && selected >= 0 && mirror === null ? completionTarget.text.slice(typed.length) : ''
  const shown = mirror ?? typed + completion
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    if (mirror !== null) el.setSelectionRange(mirror.length, mirror.length)
    else if (completion) {
      // A keystroke replaces the selected suffix natively. React may skip writing
      // the unchanged completed value, so restore it before setting the new range.
      if (el.value !== shown) el.value = shown
      el.setSelectionRange(typed.length, shown.length)
    }
  }, [typed, completion, mirror, shown])

  useLayoutEffect(() => {
    listRef.current?.children[selected]?.scrollIntoView({ block: 'nearest' })
  }, [selected, viewport.height, privateTip === 'open' && viewport.width])

  const siteHint = !site && !actionsOnly && mirror === null ? matchSite(typed, sources) : null
  const resetSelection = (selection: 'retired' | null = null): void => {
    setPick(selection)
    setHovered(-1)
    // A wheel can hide the first result while its index stays selected through the next edit.
    listRef.current?.scrollTo(0, 0)
  }
  useLayoutEffect(() => {
    if (!site || sources.some(s => s.id === site.id && s.url === site.url && s.name === site.name)) return
    // Keep the draft, but require another edit or choice before sending it to a different provider.
    resetSelection('retired')
    setSite(null)
    setSiteMatches(null)
  }, [site, sources])
  const enterSite = (s: SiteSearch): void => {
    resetSelection()
    setActionScope(false)
    setSite(s)
    setSiteMatches(null)
    setTyped('')
    inputRef.current?.focus()
  }

  const changeActionScope = (enabled: boolean): void => {
    resetSelection()
    remoteEdit.current = null
    setTyped('')
    setActionScope(enabled)
    inputRef.current?.focus()
  }

  const step = (by: number): void => {
    if (!rows.length) return
    const index = selected < 0 ? (by > 0 ? 0 : rows.length - 1) : selected + by
    const next = (index + rows.length) % rows.length
    pickRow(rows[next])
  }

  // An IME can send its final key with isComposing already false.
  const imeKey = (e: React.KeyboardEvent): boolean => composing || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (imeKey(e)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      if (actionScope) return changeActionScope(false)
      if (site) {
        resetSelection()
        setSite(null)
      } else close()
    } else if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault()
      if (!expanded) setExpanded(true)
      else step(1)
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault()
      if (!expanded) setExpanded(true)
      step(-1)
    } else if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !devBar) {
      if (siteHint) {
        e.preventDefault()
        enterSite(siteHint)
      } else if (!anchor && mode === 'new' && !typed && !site && !actionScope && mirror === null) {
        e.preventDefault()
        changeActionScope(true)
      }
    } else if (e.key === 'Delete' && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && rows[selected]?.remove) {
      e.preventDefault()
      rows[selected].remove?.()
    } else if (e.key === 'Backspace' && (site || actionScope) && !typed && mirror === null) {
      e.preventDefault()
      if (actionScope) return changeActionScope(false)
      resetSelection()
      setSite(null)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (selected < 0) return
      if (devBar && !typed.trim() && !mirror) return close()
      const mods = { meta: e.metaKey, shift: e.shiftKey, alt: e.altKey }
      if (mode === 'current' && state.tabId && state.overlayId !== undefined && typed && typed === state.query && target &&
          typed === addressText(target.url, state.developerAddress === 'click' ? 'dev' : 'full') &&
          !edited.current && !site && pick === null && !mods.meta && !mods.shift && !mods.alt && !e.ctrlKey) {
        void invoke('overlay.reloadAddress', { overlayId: state.overlayId })
        return
      }
      if (completion && selected === 0 && completionTarget) {
        return openResult(completionTarget.result, mods)
      }
      const row = rows[selected]
      // A highlighted action is already current, even for a prefix. Waiting
      // for history here made a fast Return send the command as a web search.
      if (actionsOnly || row?.action) return row?.run(mods)
      if (!site && !recent && pick === null && currentMatches?.resultsFor !== typed) {
        if (typed.trim()) openTyped(mods)
        return
      }
      if (row) row.run(mods)
      else if (typed.trim() && !site) openTyped(mods)
    }
  }

  const cardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || imeKey(e)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      const controls = [...e.currentTarget.querySelectorAll<HTMLElement>('input:enabled, button:enabled, select:enabled')].filter((el) => el.tabIndex >= 0)
      const index = controls.indexOf(document.activeElement as HTMLElement)
      controls[(index + (e.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus()
    }
  }
  const hasRows = expanded && rows.length > 0
  const listId = `command-results-${state.overlayId}`
  const listProps = { ref: listRef, id: listId, role: 'listbox', 'aria-label': 'Suggestions', onMouseLeave: () => setHovered(-1) }
  const optionProps = (i: number) => ({
    id: `${listId}-${i}`,
    role: 'option',
    'aria-selected': i === selected,
    'data-cmd-index': i,
    onMouseMove: () => hovered !== i && setHovered(i),
    onMouseDown: (e: React.MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      pressed.current = { context, id: rows[i].id, target: rowTarget(rows[i]) }
    },
    onClickCapture: (e: React.MouseEvent) => {
      // The same DOM row can change targets while the button is down.
      // Keyboard and accessibility clicks have no preceding mouse press.
      const start = pressed.current
      pressed.current = null
      if (e.detail && start && (start.context !== context || start.id !== rows[i].id || start.target !== rowTarget(rows[i]))) e.stopPropagation()
    }
  })
  const removeSuggestion = (row: Row): React.JSX.Element | null => row.remove ? (
    <button
      type="button"
      tabIndex={-1}
      title="Remove from History (⇧⌦)"
      aria-label="Remove from History"
      className="ml-auto flex size-[22px] shrink-0 items-center justify-center rounded-full opacity-0 group-hover:opacity-80 hover:bg-black/15"
      onMouseDown={e => e.preventDefault()}
      onClick={e => {
        e.stopPropagation()
        row.remove?.()
      }}
    >
      <X size={13} />
    </button>
  ) : null
  const input = (className: string, placeholder: string): React.JSX.Element => (
    <input
      ref={inputRef}
      value={shown}
      spellCheck={false}
      role="combobox"
      aria-label={actionScope ? 'Search actions' : site ? `Search ${site.name}` : devBar ? 'Edit URL' : 'Search or Enter URL'}
      aria-autocomplete={site || actionsOnly ? 'list' : 'both'}
      aria-expanded={hasRows}
      aria-controls={hasRows ? listId : undefined}
      aria-activedescendant={hasRows && selected >= 0 ? `${listId}-${selected}` : undefined}
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      placeholder={placeholder}
      className={`min-w-0 flex-1 bg-transparent outline-none ${className}`}
      style={devBar ? { color: 'inherit', font: 'inherit' } : { color: anchor ? 'var(--oa-text)' : ink(0.9), caretColor: anchor ? undefined : 'AccentColor' }}
      onCompositionStart={(e) => {
        // Preserve the current DOM value and selection while the IME takes over an inline completion.
        setTyped(e.currentTarget.value)
        resetSelection()
        setComposing(true)
      }}
      onCompositionEnd={() => setComposing(false)}
      // Replacing the last selected character may leave the value identical.
      // Native input still fires when React would skip the change event.
      onInput={(e) => {
        edited.current = true
        if (!expanded) setExpanded(true)
        if (devInitial) setDevInitial(false)
        const v = e.currentTarget.value
        remoteEdit.current = actionScope || v.startsWith('/ ') ? null : { scope, text: v }
        const inputType = (e.nativeEvent as InputEvent).inputType
        const deleting = inputType?.startsWith('delete') ?? (v.length < shown.length && v.length <= typed.length)
        setSuppress(deleting || e.currentTarget.selectionStart !== v.length)
        resetSelection()
        setTyped(v)
      }}
      onSelect={(e) => {
        const el = e.currentTarget
        if (composing || mirror !== null) return
        if (!completion) {
          if (el.selectionStart !== el.value.length) setSuppress(true)
          return
        }
        // Collapsing the selected suffix with an arrow or click accepts the visible
        // address without firing input. The source tab may have a different path.
        if (el.selectionStart === el.selectionEnd && el.value === shown && isLikelyUrl(shown)) {
          remoteEdit.current = null
          setSuppress(true)
          setTyped(shown)
        }
      }}
      onKeyDown={onKeyDown}
    />
  )

  const selectColor = devBar ? 'var(--oa-dev-toolbar)' : actionScope && win?.kind === 'incognito' ? '#434ade' : site?.color ?? SELECT
  const capsuleStyle = { background: selectColor, fontWeight: 560, boxShadow: `0 1px 16px color-mix(in srgb, ${selectColor} 36%, transparent)` }
  const sitePicker = site && (
    <span
      className={`relative flex h-[24px] shrink-0 items-center rounded-full px-[10px] text-[13px] text-white focus-within:ring-2 ${anchor ? 'max-w-[45%]' : 'ml-[13px]'}`}
      style={capsuleStyle}
    >
      <span className="max-w-[min(32vw,200px)] truncate">{site.name}</span>
      <select
        aria-label="Change search site"
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        value={site.id}
        onChange={event => {
          const source = sources.find(s => s.id === event.target.value)
          if (!source) return
          if (mirror !== null) setTyped(mirror)
          resetSelection()
          setSite(source)
          setSiteMatches(null)
          inputRef.current?.focus()
        }}
      >
        {sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </span>
  )
  const searchHint = siteHint && (
    <button
      type="button"
      aria-keyshortcuts="Tab"
      className={`flex shrink-0 items-center font-medium ${anchor ? 'max-w-[40%] text-[12px]' : 'ml-3 text-[13px]'}`}
      style={{ color: anchor ? 'var(--oa-text-dim)' : ink(0.33) }}
      onMouseDown={e => e.preventDefault()}
      onClick={() => enterSite(siteHint)}
    >
      <span className="max-w-[min(35vw,230px)] truncate">Search {siteHint.name}</span>
      <span className="ml-2 flex h-[24px] w-[30.5px] shrink-0 items-center justify-center rounded-[4px]" style={{ background: ink(0.05), color: ink(0.66) }}>
        Tab
      </span>
    </button>
  )

  if (anchor) {
    const fieldHeight = 44
    const rowHeight = 40
    const overhang = 4
    const inset = 6
    const w = Math.min(viewport.width - 2 * overhang, Math.max(320, Math.min(480, Math.round(anchor.width * 1.55))))
    const left = Math.max(overhang, Math.min(anchor.x - overhang, viewport.width - w - overhang))
    // The bottom pane of a stacked split can leave less than one suggestion below its address.
    const top = Math.max(inset, Math.min(anchor.y - overhang, viewport.height - fieldHeight - rowHeight - 2 * inset))
    const editing = mode === 'current' && target
    return (
      <div inert={!present} className="absolute inset-0" onMouseDown={dismiss} data-scroll-behind={state.overlayId}>
        <div
          className="absolute z-[2] overflow-hidden"
          style={{ ...COMPACT_CARD_STYLE, left, top, width: w, borderRadius: 13 }}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={cardKeyDown}
        >
          <CommandBarGlass backdrop={state.backdrop} cardLeft={left} cardTop={top} />
          <div className="relative z-[1] flex items-center gap-2.5 pl-3 pr-2" style={{ height: fieldHeight }}>
            {sitePicker ?? (mirror !== null || completion ? (
              <span className="flex size-4 shrink-0 items-center justify-center"><FieldIcon row={rows[selected]} size={16} /></span>
            ) : editing ? (
              <Favicon src={target.favicon} url={target.url} size={16} />
            ) : (
              <Search size={15} className="shrink-0 oa-dim" />
            ))}
            {input('text-[14px] font-medium placeholder:text-[var(--oa-text-dim)]', site ? 'Search…' : 'Search or Enter URL...')}
            {searchHint}
            {editing && !site && (
              <button
                title="Site Controls"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--oa-hover)]"
                style={{ background: 'var(--oa-pill)' }}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect()
                  invoke('overlay.open', { kind: 'siteControls', tabId: target.id, anchor: { x: r.x, y: r.y, width: r.width, height: r.height } })
                }}
              >
                <Info size={14} />
              </button>
            )}
          </div>
          {hasRows && (
            <div {...listProps} className="oa-scroll relative z-[1] px-1.5 pb-1.5" style={{ maxHeight: viewport.height - inset - top - fieldHeight }}>
              {rows.map((row, i) => {
                const isSel = i === selected
                return (
                  <div
                    key={row.id}
                    {...optionProps(i)}
                    className="group flex items-center gap-2.5 rounded-[8px] px-2.5"
                    style={{ height: rowHeight, background: isSel ? site?.color ?? 'var(--oa-accent)' : hovered === i ? ink(0.05) : undefined, color: isSel ? '#ffffff' : 'var(--oa-text)' }}
                    onClick={(e) => row.run({ meta: e.metaKey, shift: e.shiftKey, alt: e.altKey })}
                  >
                    <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center">
                      <RowIcon row={row} selected={isSel} compact />
                    </span>
                    <span className={`min-w-0 shrink truncate text-[13.5px] ${isSel ? 'font-semibold' : 'font-medium'}`}>{row.title}</span>
                    {row.action && <ArgumentPill action={row.action} selected={isSel} />}
                    {removeSuggestion(row)}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    )
  }

  // Arc keeps the card on half points; snap to device pixels instead of whole ones.
  const snap = (v: number): number => Math.round(v * window.devicePixelRatio) / window.devicePixelRatio
  const width = Math.min(765, viewport.width - 24, Math.max(440, viewport.width - 161))
  const cardLeft = devBar?.x ?? snap((viewport.width - width) / 2)
  const cardTop = devBar?.y ?? Math.max(24, snap(viewport.height / 2 - 168.5))
  // Arc's highlight lets a little of the card through: 3%, or 7% in a site's brand colour.
  const rowColor = `color-mix(in srgb, ${selectColor} ${site?.color ? 93 : 97}%, transparent)`

  return (
    <div inert={!present} className="absolute inset-0" onMouseDown={dismiss} data-scroll-behind={state.overlayId}>
      <div
        className={`absolute z-[2] overflow-hidden ${privateTip === 'open' ? 'flex flex-col' : ''}`}
        style={{
          ...(expanded ? CARD_STYLE : {}),
          width: devBar ? `calc(100% - ${toolbarInsets}px)` : width, left: cardLeft, top: cardTop,
          maxHeight: privateTip === 'open' ? viewport.height - cardTop - 12 : undefined,
          borderRadius: devBar ? `${radius}px ${radius}px 0 0` : 12, WebkitFontSmoothing: 'auto'
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={cardKeyDown}
      >
        {expanded && <CommandBarGlass backdrop={state.backdrop} cardLeft={cardLeft} cardTop={cardTop} />}
        {expanded && <div className="pointer-events-none absolute inset-0 z-[2]" style={{ borderRadius: 'inherit', boxShadow: 'inset 0 0 0 1px light-dark(rgba(255,255,255,0.7), rgba(255,255,255,0.23))' }} />}
        {devBar && target ? (
          <div className="relative z-[1]">
            <DevToolbar tab={target} expanded={expanded} editor={input('', 'Search or Enter URL...')} />
          </div>
        ) : (
          <div className="relative z-[1] mx-[11.5px] flex h-[64px] shrink-0 items-center pb-px pl-[11px] pr-[10px]" style={{ borderBottom: `0.5px solid ${ink(0.1)}` }}>
            <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center" style={{ color: ink(0.92) }}>
              <FieldIcon row={site || (!q && mirror === null) ? undefined : rows[selected]} />
            </span>
            {actionScope && (
              <button
                type="button"
                aria-label="Exit action search"
                className="ml-[13px] flex h-[24px] w-[67px] shrink-0 items-center justify-center rounded-full text-[13px] text-white focus-visible:ring-2"
                style={capsuleStyle}
                onMouseDown={e => e.preventDefault()}
                onClick={() => changeActionScope(false)}
              >
                Actions
              </button>
            )}
            {sitePicker}
            {input(`text-[18px] font-medium placeholder:text-[light-dark(rgba(0,0,0,0.5),rgba(255,255,255,0.55))] ${site || actionScope ? 'ml-[9.5px]' : 'ml-[11px]'}`, actionScope ? 'Search…' : site ? 'Search...' : 'Search or Enter URL...')}
            {searchHint}
            {!actionScope && privateTip === 'icon' && (
              <button
                aria-label="About Incognito search"
                title="About Incognito search"
                className="ml-2 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/50 text-[#9395ff] hover:bg-black/80"
                onMouseDown={e => e.preventDefault()}
                onClick={() => { setTip('open'); inputRef.current?.focus() }}
              >
                <Info size={15} />
              </button>
            )}
          </div>
        )}
        {hasRows && (
          <div {...listProps} className="oa-scroll relative z-[1] mb-[9.5px] mt-[4px] max-h-[250px]" style={{ maxHeight: Math.min(250, viewport.height - cardTop - (devBar ? 60 : 92)) }}>
            {rows.map((row, i) => {
              const isSel = i === selected
              const keys = row.action?.keys
              return (
                <div key={row.id} {...optionProps(i)} className="h-[50px] px-[9.5px] py-[2px]" onClick={(e) => row.run({ meta: e.metaKey, shift: e.shiftKey, alt: e.altKey })}>
                  <div className="group flex h-[46px] items-center rounded-[6.5px] pl-[10px] pr-[10px]" style={{ background: isSel ? rowColor : hovered === i ? ink(0.05) : undefined }}>
                    <RowIcon row={row} selected={isSel} />
                    <span className="ml-[8px] min-w-0 shrink-[1] truncate text-[13px] font-medium" style={{ color: isSel ? '#fff' : ink(0.8), maxWidth: row.subtitle ? '70%' : undefined }}>
                      {row.title}
                    </span>
                    {row.subtitle && (
                      <span className="ml-[6px] min-w-[80px] shrink-[4] truncate text-[13px] font-medium" style={{ color: isSel ? 'rgba(255,255,255,0.5)' : ink(0.33) }}>
                        — {row.subtitle}
                      </span>
                    )}
                    {row.action && <ArgumentPill action={row.action} selected={isSel} />}
                    <span className="min-w-[12px] flex-1" />
                    {removeSuggestion(row)}
                    {keys && (
                      <span
                        className="flex h-[23px] min-w-[34.5px] shrink-0 items-center justify-center rounded-[4px] px-[6px] text-[12px] font-medium tracking-[1px]"
                        style={{ background: isSel ? '#fff' : ink(0.05), color: isSel ? ON_WHITE : ink(0.68) }}
                      >
                        {keys}
                      </span>
                    )}
                    {row.kind === 'tab' && !devBar && (
                      <>
                        <span className="max-w-[30%] shrink-0 truncate text-[13px] font-medium" style={{ color: isSel ? '#fff' : ink(0.33) }}>
                          {row.spaceName ?? 'Switch to Tab'}
                        </span>
                        <span className="ml-[9px] mr-[3px] flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[4px]" style={{ background: isSel ? '#fff' : ink(0.05), color: isSel ? ON_WHITE : ink(1) }}>
                          <ArrowRight size={20} strokeWidth={1.9} style={{ opacity: isSel ? 1 : 0.68 }} />
                        </span>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {actionScope && !hasRows && <div role="status" className="sr-only">No matching actions</div>}
        {!actionScope && privateTip === 'open' && (
          <PrivateSearchInfo
            open={path => open('openarc://browser-settings/' + path, { meta: false, shift: false })}
            dismiss={() => {
              dismissedPrivateTip = true
              setTip('hidden')
              inputRef.current?.focus()
            }}
          />
        )}
      </div>
    </div>
  )
}
