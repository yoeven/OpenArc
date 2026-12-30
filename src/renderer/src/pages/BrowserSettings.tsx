import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Accessibility,
  AppWindow,
  Download,
  Gauge,
  KeyRound,
  Languages,
  Menu,
  Palette,
  Power,
  Puzzle,
  RotateCcw,
  Search,
  Shield,
  UserRound,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import type { BrowserInfo } from '@shared/types'
import { AppIcon } from '../components/AppIcon'
import { invoke, on } from '../lib/api'
import { useStore } from '../lib/store'
import { useAppearanceDark } from '../lib/theme'
import { AboutPage, AccessibilityPage, AppearancePage, DefaultBrowserPage, DownloadsPage, LanguagesPage, ResetPage, SearchPage, StartupPage, SystemPage } from './settings/browser/general'
import { CancelIcon, Card, CR_DARK, CR_LIGHT, IconButton, OpenInNewIcon, Query, OpenArcMark, type PageProps } from './settings/browser/kit'
import { Modal } from './settings/Modal'
import { PerformancePage } from './settings/browser/performance'
import { AutofillPage, PeoplePage } from './settings/browser/people'
import { PrivacyPage } from './settings/browser/privacy'

const navIcon = (Icon: LucideIcon): React.ReactNode => <Icon size={20} strokeWidth={1.75} className="shrink-0" />

const PAGES = [
  { id: 'people', label: 'You and Google', icon: navIcon(UserRound), Body: PeoplePage },
  { id: 'autofill', label: 'Autofill and passwords', icon: navIcon(KeyRound), Body: AutofillPage },
  { id: 'privacy', label: 'Privacy and security', icon: navIcon(Shield), Body: PrivacyPage },
  { id: 'performance', label: 'Performance', icon: navIcon(Gauge), Body: PerformancePage },
  { id: 'appearance', label: 'Appearance', icon: navIcon(Palette), Body: AppearancePage },
  { id: 'search', label: 'Search engine', icon: navIcon(Search), Body: SearchPage },
  { id: 'defaultBrowser', label: 'Default browser', icon: navIcon(AppWindow), Body: DefaultBrowserPage },
  { id: 'onStartup', label: 'On startup', icon: navIcon(Power), Body: StartupPage },
  { id: 'languages', label: 'Languages', icon: navIcon(Languages), Body: LanguagesPage },
  { id: 'downloads', label: 'Downloads', icon: navIcon(Download), Body: DownloadsPage },
  { id: 'accessibility', label: 'Accessibility', icon: navIcon(Accessibility), Body: AccessibilityPage },
  { id: 'system', label: 'System', icon: navIcon(Wrench), Body: SystemPage },
  { id: 'reset', label: 'Reset settings', icon: navIcon(RotateCcw), Body: ResetPage },
  { id: 'about', label: 'About OpenArc', icon: <OpenArcMark />, Body: AboutPage }
] as const satisfies readonly { id: string; label: string; icon: React.ReactNode; Body: (props: PageProps) => React.JSX.Element }[]

type Page = (typeof PAGES)[number]

/** chrome://settings paths, for links that use Chrome's names. */
const ALIASES: Record<string, string> = {
  passwords: 'autofill',
  payments: 'autofill/payments',
  addresses: 'autofill/addresses',
  security: 'privacy/security',
  cookies: 'privacy/cookies',
  thirdpartycookies: 'privacy/cookies',
  content: 'privacy/content',
  clearbrowserdata: 'privacy/clear',
  syncsetup: 'people',
  importdata: 'people/importData',
  manageprofile: 'people/manageProfile',
  efficiency: 'performance',
  fonts: 'appearance',
  searchengines: 'search/searchEngines',
  resetprofilesettings: 'reset',
  help: 'about'
}

function resolve(path: string): { page: Page; sub: string } {
  const [head = '', ...rest] = path.replace(/^\/+|\/+$/g, '').split('/')
  const page = PAGES.find((p) => p.id.toLowerCase() === head.toLowerCase())
  if (page) return { page, sub: rest.join('/') }
  const key = head.toLowerCase()
  if (Object.hasOwn(ALIASES, key)) return resolve([ALIASES[key], ...rest].join('/'))
  return { page: PAGES[0], sub: '' }
}

const NAV_WIDTH = 256
const NARROW = 900

const SEARCH_CSS = `
.cr-searching [data-group]:not(:has(mark)) { display: none }
.cr-searching [data-results]:has(mark) + [data-empty] { display: none }
`

export function BrowserSettingsPage({ section }: { section: string }): React.JSX.Element | null {
  const settings = useStore((s) => s.app?.settings)
  const dark = useAppearanceDark()
  const [path, setPath] = useState(section)
  const [query, setQuery] = useState(() => new URLSearchParams(location.search).get('search') ?? '')
  const [info, setInfo] = useState<BrowserInfo | null>(null)
  const [infoFailed, setInfoFailed] = useState(false)
  const [networkRetry, setNetworkRetry] = useState(0)
  const [narrow, setNarrow] = useState(() => innerWidth < NARROW)
  const [drawer, setDrawer] = useState(false)
  const mainRef = useRef<HTMLElement>(null)
  const q = query.trim().toLowerCase()
  const { page, sub } = resolve(path)

  useEffect(() => {
    let latest = 0
    const refresh = (): void => {
      const request = ++latest
      setInfoFailed(false)
      invoke('browser.info').then(
        value => { if (latest === request) setInfo(value) },
        () => { if (latest === request) setInfoFailed(true) }
      )
    }
    const off = on('widevineChanged', refresh)
    const offCookies = on('cookieSettingsChanged', refresh)
    refresh()
    return () => {
      latest++
      off()
      offCookies()
    }
  }, [settings?.proxy.mode, settings?.proxy.server, settings?.secureDns.enabled, settings?.secureDns.server, networkRetry])

  useEffect(() => {
    history.scrollRestoration = 'manual'
    const onPop = (): void => {
      setDrawer(false)
      setPath(location.pathname.slice(1))
      setQuery(new URLSearchParams(location.search).get('search') ?? '')
    }
    const onResize = (): void => {
      setNarrow(innerWidth < NARROW)
      if (innerWidth >= NARROW) setDrawer(false)
    }
    addEventListener('popstate', onPop)
    addEventListener('resize', onResize)
    return () => {
      removeEventListener('popstate', onPop)
      removeEventListener('resize', onResize)
    }
  }, [])

  useEffect(() => {
    const title = page.id === 'privacy' && (sub === 'cookies' || sub === 'content/cookies') ? 'Third-party cookies'
      : page.id === 'privacy' && sub.toLowerCase() === 'content/sitedata' ? 'On-device site data' : page.label
    document.title = q ? 'Settings' : `Settings - ${title}`
  }, [page, q, sub])

  useLayoutEffect(() => {
    mainRef.current?.scrollTo(0, history.state?.scroll ?? 0)
  }, [path, q])

  const go = (next: string, back = false): void => {
    const depth = !q && sub ? sub.split('/').length : 0
    setDrawer(false)
    // Chromium returns to the invoking settings section or search. A deep link has no such entry.
    if (back && (history.state?.fromDepth <= depth || history.state?.returnToSource)) {
      history.back()
      return
    }
    if (back) {
      history.replaceState(null, '', '/' + next)
    } else {
      if (path === next && !query) return
      history.replaceState({ ...history.state, scroll: mainRef.current?.scrollTop ?? 0 }, '')
      const returnToSource = next === 'privacy/cookies' || next === 'privacy/content/siteData'
      history.pushState({ fromDepth: depth, returnToSource }, '', '/' + next)
    }
    setPath(next)
    setQuery('')
  }

  const search = (text: string): void => {
    setQuery(text)
    const t = text.trim()
    history.replaceState({ ...history.state, scroll: 0 }, '', `/${path}${t ? `?search=${encodeURIComponent(t)}` : ''}`)
    mainRef.current?.scrollTo(0, 0)
  }

  if (!settings) return null

  const onNetworkRetry = info?.dnsFailed || info?.proxyFailed ? () => setNetworkRetry(n => n + 1) : undefined
  const props = { settings, info, go, searching: !!q, onNetworkRetry }
  const cookiePage = !q && page.id === 'privacy' && ['cookies', 'content/cookies', 'content/sitedata'].includes(sub.toLowerCase())
  const metrics = cookiePage ? { '--spacing': '4px', '--radius-lg': '8px', '--radius-xl': '12px' } : undefined
  const navWidth = narrow ? 0 : NAV_WIDTH
  const column: React.CSSProperties = { width: `min(680px, calc(100% - ${navWidth}px - 48px))`, marginLeft: `max(${navWidth + 24}px, calc((100% - 680px) / 2))` }
  const nav = <Nav current={q ? null : page.id} onGo={(id) => go(id)} />
  const title = (
    <>
      <AppIcon size={28} />
      <h1 className="whitespace-nowrap text-[22px] font-normal leading-7">Settings</h1>
    </>
  )

  return (
    <div className="flex h-full flex-col text-[13px]" style={{ ...(dark ? CR_DARK : CR_LIGHT), ...metrics, background: 'var(--cr-bg)', color: 'var(--cr-text)' }}>
      <style>{SEARCH_CSS}</style>
      <header className={`relative flex h-14 shrink-0 items-center ${narrow ? 'gap-3 pl-2 pr-6' : ''}`}>
        {narrow && (
          <IconButton title="Main menu" onClick={() => setDrawer(true)}>
            <Menu size={20} />
          </IconButton>
        )}
        {narrow ? title : <div className="absolute inset-y-0 left-0 flex items-center gap-3 pl-[18px]">{title}</div>}
        <div className={narrow ? 'ml-3 min-w-0 max-w-[680px] flex-1' : undefined} style={narrow ? undefined : column}>
          <div className={!narrow && cookiePage ? '-mx-[6px]' : undefined}><SearchField value={query} onChange={search} /></div>
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        {!narrow && (
          <div className="absolute inset-y-0 left-0 z-10 overflow-y-auto" style={{ width: NAV_WIDTH }}>
            {nav}
          </div>
        )}
        <main ref={mainRef} className={`h-full overflow-y-auto ${q ? 'cr-searching' : ''}`}>
          <div className="pb-20" style={column}>
            {/* Permission defaults depend on the page session. Never show regular controls while it is unknown. */}
            {!info ? (
              <div role="status" className="py-8 text-center">
                {infoFailed ? (
                  <>Couldn’t load settings. <button className="underline" onClick={() => setNetworkRetry(n => n + 1)}>Try again</button></>
                ) : 'Loading settings…'}
              </div>
            ) : q ? (
              <Query.Provider value={q}>
                <div data-results>
                  {PAGES.map((p) => (
                    <p.Body key={p.id} {...props} sub="" />
                  ))}
                </div>
                <div data-empty className="pt-7">
                  <Card>
                    <div className="py-12 text-center" style={{ color: 'var(--cr-text2)' }}>
                      No search results found
                    </div>
                  </Card>
                </div>
              </Query.Provider>
            ) : (
              <page.Body key={page.id} {...props} sub={sub} />
            )}
          </div>
        </main>
      </div>
      {narrow && drawer && (
        <Modal
          title="Main menu"
          onClose={() => setDrawer(false)}
          className="inset-y-0 left-0 m-0 h-full max-h-full max-w-full flex-col overflow-y-auto p-0 open:flex backdrop:bg-[var(--cr-scrim)]"
          style={{ width: NAV_WIDTH, background: 'var(--cr-bg)', color: 'var(--cr-text)' }}
        >
          <div className="flex h-14 shrink-0 items-center gap-3 pl-[18px]">{title}</div>
          {nav}
        </Modal>
      )}
    </div>
  )
}

function SearchField({ value, onChange }: { value: string; onChange: (v: string) => void }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <label className="flex h-9 items-center gap-3 rounded-full px-4" style={{ background: 'var(--cr-search)' }}>
      <Search size={20} strokeWidth={1.75} className="shrink-0" style={{ color: 'var(--cr-text2)' }} />
      <input
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && !e.nativeEvent.isComposing && onChange('')}
        placeholder="Search settings"
        aria-label="Search settings"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-[var(--cr-text2)]"
        style={{ color: 'var(--cr-text)' }}
      />
      {value && (
        <button
          aria-label="Clear search"
          className="-mr-1 flex shrink-0"
          style={{ color: 'var(--cr-text2)' }}
          onClick={(e) => {
            e.preventDefault()
            onChange('')
            ref.current?.focus()
          }}
        >
          <CancelIcon />
        </button>
      )}
    </label>
  )
}

function Nav({ current, onGo }: { current: Page['id'] | null; onGo: (id: Page['id']) => void }): React.JSX.Element {
  const divider = <div className="my-2 h-px" style={{ background: 'var(--cr-divider)' }} />
  const item = (key: string, label: string, icon: React.ReactNode, active: boolean, onClick: () => void, external = false): React.JSX.Element => (
    <button
      key={key}
      data-initial-focus={active || undefined}
      aria-current={active ? 'page' : undefined}
      className="flex h-10 w-full shrink-0 items-center gap-5 rounded-r-full pl-6 pr-4 text-left hover:bg-[var(--cr-hover)]"
      style={active ? { background: 'var(--cr-nav-selected)', color: 'var(--cr-nav-selected-text)', fontWeight: 500 } : undefined}
      onClick={onClick}
    >
      {icon}
      <span className="truncate">{label}</span>
      {external && (
        <span className="-ml-2 flex shrink-0" style={{ color: 'var(--cr-text2)' }}>
          <OpenInNewIcon size={16} />
        </span>
      )}
    </button>
  )
  return (
    <nav className="flex flex-col pb-4 pr-3 pt-1">
      {PAGES.map((p) => (
        <Fragment key={p.id}>
          {p.id === 'languages' && divider}
          {p.id === 'about' && (
            <>
              {divider}
              {item('extensions', 'Extensions', navIcon(Puzzle), false, () => invoke('command.run', { id: 'extensions.manage' }), true)}
            </>
          )}
          {item(p.id, p.label, p.icon, p.id === current, () => onGo(p.id))}
        </Fragment>
      ))}
    </nav>
  )
}
