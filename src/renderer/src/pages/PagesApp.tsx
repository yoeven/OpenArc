import { useLayoutEffect } from 'react'
import { useAppearanceDark } from '../lib/theme'
import { BrowserSettingsPage } from './BrowserSettings'
import { ChromeUrlsPage } from './ChromeUrls'
import { ExtensionsPage } from './Extensions'
import { HistoryPage } from './History'
import { LibraryPage } from './Library'
import { SettingsPage } from './Settings'

const LIGHT = {
  '--oa-text': 'rgba(0,0,0,0.88)',
  '--oa-text-dim': 'rgba(0,0,0,0.55)',
  '--oa-text-faint': 'rgba(0,0,0,0.35)',
  '--oa-hover': 'rgba(0,0,0,0.04)',
  '--oa-active': 'rgba(0,0,0,0.07)',
  '--oa-pill': 'rgba(0,0,0,0.05)',
  '--oa-divider': 'rgba(0,0,0,0.08)',
  '--oa-overlay-bg': '#ffffff',
  '--oa-overlay-border': 'rgba(0,0,0,0.1)',
  '--page-bg': '#f6f6f8',
  '--oa-accent': '#5b57e6',
  '--oa-accent-text': '#fff'
}
const DARK = {
  '--oa-text': 'rgba(255,255,255,0.92)',
  '--oa-text-dim': 'rgba(255,255,255,0.58)',
  '--oa-text-faint': 'rgba(255,255,255,0.32)',
  '--oa-hover': 'rgba(255,255,255,0.05)',
  '--oa-active': 'rgba(255,255,255,0.1)',
  '--oa-pill': 'rgba(255,255,255,0.07)',
  '--oa-divider': 'rgba(255,255,255,0.08)',
  '--oa-overlay-bg': '#1f1f22',
  '--oa-overlay-border': 'rgba(255,255,255,0.1)',
  '--page-bg': '#161618',
  '--oa-accent': '#7c78ff',
  '--oa-accent-text': '#fff'
}

export default function PagesApp({ page, subpage }: { page: string; subpage: string }): React.JSX.Element {
  const dark = useAppearanceDark()
  useLayoutEffect(() => {
    const root = document.documentElement
    for (const [k, v] of Object.entries(dark ? DARK : LIGHT)) root.style.setProperty(k, v)
    root.style.colorScheme = dark ? 'dark' : 'light'
    document.title =
      { history: 'History', library: 'Library', extensions: 'Extensions', settings: 'Settings', 'browser-settings': 'Settings', 'chrome-urls': 'Chrome URLs' }[page] ?? 'OpenArc'
  }, [dark, page])

  return (
    <div className="h-full overflow-y-auto" style={{ background: page === 'settings' ? 'transparent' : 'var(--page-bg)', color: 'var(--oa-text)' }}>
      {page === 'history' && <HistoryPage />}
      {page === 'library' && <LibraryPage section={subpage || 'downloads'} />}
      {page === 'extensions' && <ExtensionsPage />}
      {page === 'settings' && <SettingsPage />}
      {page === 'browser-settings' && <BrowserSettingsPage section={subpage} />}
      {page === 'chrome-urls' && <ChromeUrlsPage />}
    </div>
  )
}

export function PageHeader({ title, children }: { title: string; children?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center gap-3 px-8 pb-4 pt-7 backdrop-blur max-[520px]:px-3" style={{ background: 'color-mix(in srgb, var(--page-bg) 85%, transparent)' }}>
      <h1 className="flex-1 text-[22px] font-bold tracking-tight">{title}</h1>
      {children}
    </div>
  )
}

const dayFormat = { weekday: 'long', month: 'long', day: 'numeric' } as const
const thisYear = new Intl.DateTimeFormat(undefined, dayFormat)
const otherYear = new Intl.DateTimeFormat(undefined, { ...dayFormat, year: 'numeric' })

export function groupByDay<T>(items: T[], time: (t: T) => number): [string, T[]][] {
  const groups = new Map<string, T[]>()
  const now = new Date()
  const today = now.toDateString()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
  for (const item of items) {
    const d = new Date(time(item))
    const date = d.toDateString()
    const format = d.getFullYear() === now.getFullYear() ? thisYear : otherYear
    const key = date === today ? 'Today' : date === yesterday ? 'Yesterday' : Number.isFinite(d.getTime()) ? format.format(d) : 'Unknown date'
    const list = groups.get(key) ?? []
    list.push(item)
    groups.set(key, list)
  }
  return [...groups.entries()]
}
