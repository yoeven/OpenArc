import type { AppState, SearchResult, Tab, WindowState } from './types'
import { hostOf, hostPortOf } from './urls'

/** Little OpenArc can switch to a regular tab, but private tabs belong to just their own window. */
export function searchableTab(tab: Tab, win: WindowState): boolean {
  return !tab.sharedTabId && tab.id !== win.peekTabId && (tab.windowScope === null ? win.kind !== 'incognito' && tab.profileId === win.profileId : tab.windowScope === win.id)
}

/** Tabs can move between Spaces and profiles after they entered the window's recent list. */
export function recentTabs(app: AppState, win: WindowState): Tab[] {
  const active = win.activeTabBySpace[win.activeSpaceId]
  return win.mru
    .filter((id) => id !== active && id !== win.peekTabId)
    .map((id) => app.tabs[id])
    .filter((t) => t && (win.kind === 'main' ? t.windowScope === null && t.profileId === win.profileId : t.windowScope === win.id))
}

export function recentResults(app: AppState, win: WindowState): SearchResult[] {
  return recentTabs(app, win).slice(0, 5).map((t) => ({
    kind: 'tab',
    id: `tab-${t.id}`,
    title: t.customTitle || t.title || hostOf(t.url) || 'New Tab',
    subtitle: hostPortOf(t.url),
    url: t.url,
    favicon: t.favicon,
    tabId: t.id
  }))
}
