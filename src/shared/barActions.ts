import type { AppState, Folder, Space, Tab, WindowState } from '@shared/types'
import { COMMANDS, COMMANDS_BY_ID, acceleratorFor, formatAccelerator } from '@shared/commands'
import { isDevModeSite } from '@shared/urls'
import { canSplitPeek, rowAtDestination, splitCommandPlacement } from '@shared/sidebar'

/** The pill after an action's title: a Space, or a folder with the path that leads to it. */
interface BarArgument {
  name: string
  space?: Space
  folderSpaceId?: string
  path?: string[]
}

export type BarIntent =
  | { command: string; arg?: unknown }
  | { url: string }
  | { pinnedOpen: boolean }
  | { extensionId: string }

export interface BarEntry {
  id: string
  title: string
  menuTitle?: string
  icon: string
  /** Arc draws these glyphs solid. */
  filled?: boolean
  argument?: BarArgument
  /** Formatted keys, e.g. ⇧⌘K. */
  keys?: string
  keywords?: string[]
  intent: BarIntent
}

export interface BarContext {
  fullscreen: boolean
  app: AppState
  win: WindowState
  /** The tab the bar acts on. */
  tab?: Tab
}

interface Entry {
  title: string
  icon: string
  /** Command id also supplies the displayed shortcut. */
  cmd?: string
  filled?: boolean
  keys?: string
  keywords?: string[]
  /** Needs a main window (Spaces, pins, folders, the sidebar). */
  main?: boolean
  /** Needs a tab to act on. */
  tab?: boolean
  when?: (c: BarContext) => boolean
  intent?: BarIntent
}

const command = (command: string, arg?: unknown): BarIntent => ({ command, arg })
const inPeek = (c: BarContext): boolean => !!c.tab && c.tab.id === c.win.peekTabId
const web = (c: BarContext): boolean => /^https?:/.test(c.tab?.url ?? '')
const archivable = (c: BarContext): boolean => c.win.kind === 'main' && c.tab?.windowScope === null && c.tab.location === 'today' && c.tab.url !== 'about:blank'
const devMode = (c: BarContext): boolean => !!c.tab && isDevModeSite(c.tab.url, c.app.settings, c.win.privateDevMode)
const pinnedOpen = (c: BarContext): boolean => c.app.spaces.find((sp) => sp.id === c.win.activeSpaceId)?.pinnedOpen !== false

const splitOf = ({ app, tab }: BarContext) => tab?.splitId ? app.splits[tab.splitId] : undefined
const hasSplit = (c: BarContext): boolean => !!splitOf(c)
const translating = (c: BarContext): boolean => c.tab?.translate?.state === 'translated'

/** Arc's Command Bar actions, by Arc's names, for the ones OpenArc has. */
const ENTRIES: Entry[] = [
  { title: 'Close Peek', icon: 'CircleX', cmd: 'tab.close', when: inPeek, keywords: ['dismiss peek'] },
  { title: 'Open as Tab', icon: 'Maximize2', cmd: 'peek.expand', when: inPeek, keywords: ['expand peek', 'peek', 'open peek as tab'] },
  { title: 'Open in Split View', icon: 'Columns2', cmd: 'peek.split', when: c => inPeek(c) && canSplitPeek(c.app, c.win), keywords: ['split peek', 'peek', 'open peek in split view'] },
  { title: 'Pin Tab', icon: 'Pin', filled: true, cmd: 'tab.pin', main: true, tab: true, keywords: ['save'], when: (c) => c.tab?.location === 'today' },
  { title: 'Unpin Tab', icon: 'Pin', filled: true, cmd: 'tab.pin', main: true, tab: true, when: (c) => c.tab?.location === 'pinned' },
  { title: 'Favorite Tab', icon: 'Star', filled: true, cmd: 'tab.favorite', main: true, tab: true, keywords: ['add to favorites', 'move to top apps', 'move to favorites', 'pin to favorites'], when: (c) => c.tab?.location !== 'favorite' },
  { title: 'Remove from Favorites', icon: 'Star', cmd: 'tab.unfavorite', main: true, when: (c) => c.tab?.location === 'favorite', keywords: ['unfavorite', 'remove from top apps', 'unpin from top apps', 'unpin from favorites'] },
  { title: 'Move to New Folder…', icon: 'FolderClosed', cmd: 'folder.withTab', tab: true, main: true, keywords: ['pin to new folder', 'new folder with current tab'] },
  { title: 'Archive Tab', icon: 'Archive', cmd: 'tab.archive', tab: true, keywords: ['close', 'exit'], when: archivable },
  { title: 'Close Tab', icon: 'CircleX', cmd: 'tab.close', tab: true, keywords: ['exit'], when: (c) => !inPeek(c) },
  { title: 'Restore Last Closed Tab', icon: 'Undo2', cmd: 'tab.reopenClosed', keywords: ['reopen'], main: true },
  { title: 'Duplicate Current Tab', icon: 'CopyPlus', cmd: 'tab.duplicate', tab: true, keywords: ['copy', 'copy current tab', 'duplicate tab'] },
  { title: 'Rename Current Tab…', icon: 'TextCursorInput', cmd: 'tab.rename', tab: true, keywords: ['title', 'change', 'rename current item', 'change current item name'] },
  { title: 'Next Tab', icon: 'ArrowRight', cmd: 'tab.next' },
  { title: 'Previous Tab', icon: 'ArrowLeft', cmd: 'tab.previous' },
  { title: 'Reveal Tab in Sidebar', icon: 'CircleArrowLeft', cmd: 'tab.reveal', main: true, tab: true, keywords: ['show'] },
  { title: 'Mute Tab', icon: 'VolumeX', cmd: 'tab.mute', tab: true, when: (c) => !!c.tab?.audible && !c.tab.muted && !c.tab.siteMuted },
  { title: 'Unmute Tab', icon: 'Volume2', cmd: 'tab.mute', tab: true, when: (c) => !!c.tab?.muted && !c.tab.siteMuted },
  { title: 'Unmute All Tabs', icon: 'Volume2', cmd: 'tabs.unmuteAll', keywords: ['sound', 'audio'] },
  { title: 'Mute All Tabs', icon: 'VolumeX', cmd: 'tabs.muteAll', keywords: ['sound', 'audio'] },
  { title: 'Clear Today', icon: 'Sparkles', cmd: 'tab.clearToday', main: true, keywords: ['unpin', 'close'] },
  { title: 'Copy URL', icon: 'Copy', cmd: 'tab.copyUrl', tab: true, keywords: ['link'] },
  { title: 'Copy URL as Markdown', icon: 'Copy', cmd: 'tab.copyMarkdown', tab: true, keywords: ['link'] },
  { title: 'Share URL', icon: 'Share', cmd: 'tab.share', tab: true, when: web },
  { title: 'Refresh the Page', icon: 'RotateCw', cmd: 'tab.reload', tab: true, keywords: ['reload'] },
  { title: 'Force Refresh the Page', icon: 'RotateCw', cmd: 'tab.hardReload', tab: true, keywords: ['reload', 'hard'] },
  { title: 'Clear Cache and Refresh', icon: 'Trash2', cmd: 'site.clearCache', tab: true, when: web },
  { title: 'Clear Cookies and Refresh', icon: 'Trash2', cmd: 'site.clearCookies', tab: true, when: web },
  { title: 'Stop Loading', icon: 'CircleX', cmd: 'tab.stop', when: (c) => !!c.tab?.loading },
  { title: 'Capture Area', icon: 'Camera', cmd: 'page.screenshot', when: web, keywords: ['screenshot', 'copy selection'] },
  { title: 'Capture Full Page', icon: 'Camera', cmd: 'page.fullScreenshot', when: web, keywords: ['screenshot', 'copy full page'] },
  { title: 'Translate Page', icon: 'Languages', cmd: 'page.translate', when: (c) => web(c) && !translating(c) && c.tab?.translate?.state !== 'translating' },
  { title: 'Show Original Page', icon: 'Languages', cmd: 'page.revertTranslation', when: translating, keywords: ['translate', 'use original'] },
  { title: 'Print', icon: 'Printer', cmd: 'page.print', tab: true },
  { title: 'Save Page As', icon: 'Download', cmd: 'page.saveAs', tab: true, keywords: ['download'] },
  { title: 'View Source', icon: 'Braces', cmd: 'page.viewSource', tab: true, when: web },
  { title: 'Zoom In', icon: 'ZoomIn', cmd: 'zoom.in', tab: true },
  { title: 'Zoom Out', icon: 'ZoomOut', cmd: 'zoom.out', tab: true },
  { title: 'Copy', icon: 'Copy', keys: '⌘C', tab: true, cmd: 'page.copy' },
  { title: 'Select All', icon: 'LayoutGrid', filled: true, keys: '⌘A', tab: true, cmd: 'page.selectAll' },
  { title: 'Undo', icon: 'Undo2', cmd: 'tab.undo', main: true },
  { title: 'Redo', icon: 'Redo2', cmd: 'tab.redo', main: true },

  { title: 'Convert to Horizontal Split View', icon: 'Columns2', cmd: 'split.horizontal', keywords: ['flip to horizontal split view'], when: (c) => splitOf(c)?.direction === 'column' },
  { title: 'Convert to Vertical Split View', icon: 'Rows2', cmd: 'split.vertical', keywords: ['flip to vertical split view'], when: (c) => splitOf(c)?.direction === 'row' },
  { title: 'Duplicate Split View', icon: 'CopyPlus', cmd: 'split.duplicate', when: hasSplit },
  { title: 'Focus Next Pane', icon: 'ArrowRight', cmd: 'split.next', when: hasSplit, keywords: ['split'] },
  { title: 'Focus Previous Pane', icon: 'ArrowLeft', cmd: 'split.previous', when: hasSplit, keywords: ['split'] },
  { title: 'Add Split View', icon: 'Columns2', cmd: 'split.add', main: true, tab: true, keywords: ['new split view'] },
  { title: 'Add Vertical Split View', icon: 'Rows2', cmd: 'split.addVertical', main: true, tab: true, keywords: ['new vertical split view'] },
  { title: 'Add Left Split', icon: 'Columns2', cmd: 'split.addLeft', main: true, tab: true, keywords: ['new left split'] },
  { title: 'Add Right Split', icon: 'Columns2', cmd: 'split.addRight', main: true, tab: true, keywords: ['new right split'] },
  { title: 'Add Top Split', icon: 'Rows2', cmd: 'split.addTop', main: true, tab: true, keywords: ['new top split'] },
  { title: 'Add Bottom Split', icon: 'Rows2', cmd: 'split.addBottom', main: true, tab: true, keywords: ['new bottom split'] },

  { title: 'New Window', icon: 'SquarePlus', cmd: 'window.new', keywords: ['copy'] },
  { title: 'Blank Window', icon: 'AppWindowMac', cmd: 'window.blank' },
  { title: 'New Incognito Window', icon: 'AppWindowMac', cmd: 'window.incognito', keywords: ['private'] },
  { title: 'New Little OpenArc Window', icon: 'AppWindowMac', cmd: 'littleArc.open', keywords: ['mini'] },
  { title: 'Close Window', icon: 'CircleX', cmd: 'window.close', keywords: ['exit'] },
  { title: 'Minimize Window', icon: 'Minimize2', cmd: 'window.minimize' },
  { title: 'Enter Full Screen', icon: 'Maximize2', cmd: 'window.fullscreen', keywords: ['toggle'], when: c => !c.fullscreen },
  { title: 'Exit Full Screen', icon: 'Minimize2', cmd: 'window.fullscreen', keywords: ['toggle', 'leave full screen'], when: c => c.fullscreen },
  { title: 'Hide OpenArc', icon: 'AppWindowMac', keys: '⌘H', cmd: 'app.hide' },
  { title: 'Hide Other Windows', icon: 'AppWindowMac', keys: '⌥⌘H', cmd: 'app.hideOthers' },
  { title: 'Quit OpenArc', icon: 'Hand', keys: '⌘Q', cmd: 'app.quit' },

  { title: 'New Space…', icon: 'SquarePlus', cmd: 'space.new', main: true, keywords: ['create'] },
  { title: 'New Profile', icon: 'UserRound', filled: true, cmd: 'profile.new', main: true },
  { title: 'New Folder…', icon: 'CirclePlus', cmd: 'folder.new', main: true, keywords: ['create', 'create new folder', 'create a new folder'] },
  { title: 'Next Space', icon: 'ArrowRightToLine', cmd: 'space.next', main: true, keywords: ['focus'] },
  { title: 'Previous Space', icon: 'ArrowLeftToLine', cmd: 'space.previous', main: true, keywords: ['focus'] },
  { title: 'Edit Theme…', icon: 'Paintbrush', filled: true, cmd: 'space.edit', main: true, keywords: ['color', 'colour'] },
  { title: 'Rename Space', icon: 'TextCursorInput', cmd: 'space.rename', main: true },
  { title: 'Change Profile', icon: 'UserRound', filled: true, cmd: 'space.changeProfile', main: true },
  { title: 'Manage Spaces…', icon: 'Copy', cmd: 'library.spaces', main: true, keywords: ['toggle'] },
  { title: 'Collapse All Folders', icon: 'FoldVertical', cmd: 'folders.collapseAll', main: true, keywords: ['hide', 'fold', 'clean up folders', 'close all folders', 'hide all folders'] },
  { title: 'Expand All Folders', icon: 'UnfoldVertical', cmd: 'folders.expandAll', main: true, keywords: ['show', 'reveal', 'reveal all folders', 'show all folders', 'open all folders'] },
  { title: 'Collapse Pinned Tabs', icon: 'ChevronRight', main: true, keywords: ['hide'], when: (c) => pinnedOpen(c), intent: { pinnedOpen: false } },
  { title: 'Expand Pinned Tabs', icon: 'ChevronRight', main: true, keywords: ['show'], when: (c) => !pinnedOpen(c), intent: { pinnedOpen: true } },
  { title: 'Show Sidebar', icon: 'PanelLeft', cmd: 'sidebar.toggle', main: true, keywords: ['toggle', 'lock sidebar', 'anchor sidebar'], when: (c) => c.win.sidebarCollapsed },
  { title: 'Hide Sidebar', icon: 'PanelLeft', cmd: 'sidebar.toggle', main: true, keywords: ['toggle'], when: (c) => !c.win.sidebarCollapsed },
  { title: 'Toggle Sidebar', icon: 'PanelLeft', cmd: 'sidebar.toggle', main: true, keywords: ['hide', 'show'] },

  { title: 'Open Library…', icon: 'Archive', cmd: 'library.open', main: true },
  { title: 'View Archive…', icon: 'Archive', cmd: 'archive.view' },
  { title: 'Clear Archive', icon: 'Archive', cmd: 'archive.clear' },
  { title: 'View Downloads…', icon: 'CircleArrowDown', cmd: 'library.downloads' },
  { title: 'View Media…', icon: 'Images', cmd: 'library.open', main: true },
  { title: 'View History', icon: 'BookOpen', cmd: 'history.view', keywords: ['show'] },

  { title: 'Developer Tools', icon: 'Hammer', cmd: 'devtools.toggle', tab: true, keywords: ['inspect'] },
  { title: 'JavaScript Console', icon: 'SquareTerminal', cmd: 'devtools.console', tab: true, keywords: ['developer', 'toggle'] },
  { title: 'Inspect Elements', icon: 'Crosshair', cmd: 'devtools.inspect', tab: true, keywords: ['developer', 'inspect element'] },
  { title: 'Network Inspector', icon: 'Wifi', cmd: 'devtools.network', tab: true, keywords: ['developer'] },
  { title: 'Turn on Developer Mode for this site', icon: 'Hammer', cmd: 'site.devMode', tab: true, when: (c) => web(c) && !devMode(c) },
  { title: 'Turn off Developer Mode for this site', icon: 'Hammer', cmd: 'site.devMode', tab: true, when: (c) => web(c) && devMode(c) },

  { title: 'Settings', icon: 'Settings', cmd: 'browser.settings', keywords: ['account', 'privacy', 'site settings'] },
  { title: 'Open General Preferences', icon: 'Settings', cmd: 'settings.open' },
  { title: 'Open Profile Preferences', icon: 'Settings', cmd: 'settings.profiles' },
  { title: 'Open Air Traffic Control', icon: 'Route', cmd: 'settings.airTrafficControl', keywords: ['air traffic control', 'air traffic controller', 'link rules', 'routing', 'route links'] },
  { title: 'Open Search Settings', icon: 'Search', cmd: 'settings.search', keywords: ['search settings', 'manage search settings', 'search engine'] },
  { title: 'Manage Search Engines and Site Search', icon: 'Search', cmd: 'settings.siteSearch', keywords: ['tab to search'] },
  { title: 'Open Language Settings', icon: 'Languages', cmd: 'settings.languages', keywords: ['translation', 'spell check'] },
  { title: 'Open Site Settings', icon: 'Settings', cmd: 'settings.site', keywords: ['permissions'] },
  { title: 'Open Security Settings', icon: 'ShieldCheck', cmd: 'settings.security', keywords: ['safe browsing', 'privacy'] },
  { title: 'Open Link Preferences', icon: 'Settings', cmd: 'settings.links', keywords: ['little', 'peek'] },
  { title: 'Open App Icon', icon: 'Settings', cmd: 'settings.icon' },
  { title: 'Open Advanced Preferences', icon: 'Settings', cmd: 'settings.advanced' },
  { title: 'Edit Keyboard Shortcuts', icon: 'Settings', cmd: 'settings.shortcuts', keywords: ['keyboard shortcuts'] },
  { title: 'Essential Keyboard Shortcuts', icon: 'Keyboard', cmd: 'settings.shortcuts' },
  { title: 'Manage Extensions…', icon: 'Puzzle', cmd: 'extensions.manage' },
  { title: 'Add Extension…', icon: 'CirclePlus', cmd: 'extensions.store', keywords: ['install', 'chrome web store'] },
  { title: 'Manage Passwords', icon: 'KeyRound', cmd: 'passwords.manage', keywords: ['open password manager', 'password manager', 'saved passwords'] },
  { title: 'Open Task Manager', icon: 'TriangleAlert', cmd: 'tasks.open', keywords: ['memory'] },
  { title: 'Import from Another Browser…', icon: 'CornerRightDown', cmd: 'app.import' },
  { title: 'Check for Updates…', icon: 'Sparkles', cmd: 'app.checkForUpdates', keywords: ['download'] },
  { title: 'About OpenArc', icon: 'Book', cmd: 'app.about' },
  { title: 'Copy OpenArc Info', icon: 'ClipboardList', cmd: 'app.copyInfo' },
  { title: 'Restore Data', icon: 'Undo2', cmd: 'app.restoreData' },
  { title: 'Reveal OpenArc Data', icon: 'ClipboardList', cmd: 'app.revealData' },
  { title: 'Switch to Dark Mode', icon: 'MoonStar', cmd: 'appearance.dark', main: true },
  { title: 'Use System Appearance', icon: 'Monitor', cmd: 'appearance.system', main: true, keywords: ['switch to system', 'automatic', 'theme'] },
  { title: 'Open in Space…', icon: 'Compass', cmd: 'little.moveToSpace', tab: true, when: (c) => c.win.kind === 'little', keywords: ['move to'] },
  { title: 'Switch to Light Mode', icon: 'Sun', cmd: 'appearance.light', main: true },

  { title: 'New Google Doc', icon: 'File', intent: { url: 'https://docs.new' } },
  { title: 'New Google Sheet', icon: 'File', intent: { url: 'https://sheet.new' }, keywords: ['spreadsheet'] },
  { title: 'New Microsoft Word Document', icon: 'File', intent: { url: 'https://word.new' }, keywords: ['new word'] },
  { title: 'New Replit Project', icon: 'File', intent: { url: 'https://replit.com/new' }, keywords: ['new repl'] },
  { title: 'New Google Slide', icon: 'File', intent: { url: 'https://slides.new' } },
  { title: 'New Google Meet', icon: 'Video', intent: { url: 'https://meet.new' } },
  { title: 'New Notion Page', icon: 'File', intent: { url: 'https://notion.new' } },
  { title: 'New Figma Document', icon: 'File', intent: { url: 'https://figma.new' } },
  { title: 'New FigJam', icon: 'File', intent: { url: 'https://figjam.new' } }
]

// Never alias a title owned by a different state of the command. In particular
// "Enter Full Screen" must not run "Exit Full Screen" after the window changes.
const menuTitles = new Map<string, string>()
for (const cmd of COMMANDS) {
  const title = cmd.id === 'settings.open' ? 'Settings…' : cmd.title.replace(/\.\.\.$/, '…')
  if (!ENTRIES.some(e => e.title === title)) menuTitles.set(cmd.id, title.toLowerCase())
}

/** OpenArc commands Arc's list doesn't name; they keep their menu titles. */
const EXTRA: Record<string, string> = {
  'file.open': 'File',
  'space.reset': 'RotateCw',
  'tab.copyQuote': 'Copy',
  'tab.back': 'ArrowLeft',
  'tab.forward': 'ArrowRight',
  'find.open': 'Search',
  'tab.reset': 'RotateCw',
  'tab.replacePin': 'Pin',
  'split.remove': 'CircleX',
  'split.expand': 'Maximize2',
  'privacy.clearData': 'Trash2',
  'app.setDefault': 'Star',
  'zoom.reset': 'Search'
}

function folderPath(app: AppState, folder: Folder): string[] {
  const path: string[] = []
  const seen = new Set([folder.id])
  for (let f = folder.parentId ? app.folders[folder.parentId] : undefined; f; f = f.parentId ? app.folders[f.parentId] : undefined) {
    if (seen.has(f.id) || f.spaceId !== folder.spaceId) break
    seen.add(f.id)
    path.unshift(f.name)
  }
  const space = app.spaces.find((sp) => sp.id === folder.spaceId)
  return space ? [space.name, ...path] : path
}

/** Match complete parent names and a partial final component. The Space is optional. */
export function folderPathQuery(q: string) {
  if (!q.includes('/')) return
  const action = /^(open|pin to)\s+/.exec(q)
  const parts = q.slice(action?.[0].length ?? 0).split('/').map(part => part.trim())
  const leaf = parts.pop()!
  if (parts.some(part => !part)) return
  return {
    title: action?.[1], leaf,
    matches(path: string[]) {
      const start = path.length - parts.length
      return start >= 0 && parts.every((part, i) => part === path[start + i].normalize().toLowerCase())
    }
  }
}

export function localFolderPath(app: AppState, text: string): boolean {
  if (!text.includes('/')) return false
  const query = folderPathQuery(text.trim().normalize().toLowerCase())
  if (!query) return false
  // A folder can be renamed or removed between the keystroke and the request.
  if (query.title) return true
  return Object.values(app.folders).some(f => f.name.normalize().toLowerCase().startsWith(query.leaf) && query.matches(folderPath(app, f)))
}

/** Every action the bar can offer right now, in the order equally good matches are listed. */
export function barEntries(c: BarContext): BarEntry[] {
  const { app, win, tab } = c
  const main = win.kind === 'main'
  const overrides = app.settings.shortcuts ?? {}
  const keysOf = (cmd?: string): string | undefined => (cmd ? formatAccelerator(acceleratorFor(cmd, overrides)) || undefined : undefined)
  const out: BarEntry[] = []

  const spaces = main ? app.spaces.filter((sp) => !sp.draft) : []
  const current = spaces.find((sp) => sp.id === win.activeSpaceId)
  // Arc lists equally good matches shortest name first; the Space the window is on leads.
  const byName = (a: { name: string }, b: { name: string }): number => a.name.length - b.name.length
  const ordered = current ? [current, ...spaces.filter((sp) => sp !== current).sort(byName)] : [...spaces].sort(byName)
  const folders = main
    ? Object.values(app.folders)
        .filter((f) => spaces.some((sp) => sp.id === f.spaceId))
        .sort(byName)
    : []
  const movable = main && !!tab && tab.windowScope === null
  const pinKey = keysOf('tab.pin')

  if (movable && tab) {
    for (const sp of ordered) {
      const here = tab.spaceId === sp.id && tab.location !== 'favorite'
      if (rowAtDestination(app, tab, sp.id, 'pinned')) continue
      out.push({
        id: `pin-${sp.id}`,
        title: 'Pin to',
        icon: 'Pin',
        filled: true,
        argument: { name: sp.name, space: sp },
        keys: here && !tab.splitId && tab.location === 'today' ? pinKey : undefined,
        keywords: ['save', 'move', 'move to pinned in ' + sp.name.toLowerCase()],
        intent: command('tab.pinTo', { spaceId: sp.id })
      })
    }
    for (const sp of ordered) {
      const here = tab.spaceId === sp.id && tab.location !== 'favorite'
      if (rowAtDestination(app, tab, sp.id, 'today')) continue
      out.push({
        id: `today-${sp.id}`,
        title: 'Move to Today in',
        icon: 'Compass',
        argument: { name: sp.name, space: sp },
        keys: here && !tab.splitId && tab.location === 'pinned' ? pinKey : undefined,
        keywords: ['unpin', 'move to ' + sp.name.toLowerCase(), 'move to explore in ' + sp.name.toLowerCase()],
        intent: command('tab.moveToToday', { spaceId: sp.id })
      })
    }
  }
  for (const sp of ordered) {
    if (sp.id === win.activeSpaceId) continue
    out.push({ id: `focus-${sp.id}`, title: 'Focus on', icon: 'ArrowRight', argument: { name: sp.name, space: sp }, keywords: ['switch', 'space', 'switch to ' + sp.name.toLowerCase()], intent: command('space.focus', sp.id) })
  }
  for (const f of folders) {
    const argument = { name: f.name, path: folderPath(app, f), folderSpaceId: f.spaceId }
    out.push({ id: `open-${f.id}`, title: 'Open', icon: 'FolderClosed', argument, keywords: ['folder', 'find ' + f.name.toLowerCase()], intent: command('folder.open', f.id) })
    if (movable && tab && !rowAtDestination(app, tab, f.spaceId, 'pinned', f.id)) {
      out.push({ id: `pin-${f.id}`, title: 'Pin to', icon: 'ArrowUpLeft', argument, keywords: ['save', 'move', 'folder'], intent: command('tab.pinTo', { spaceId: f.spaceId, folderId: f.id }) })
    }
  }

  const named = new Set<string>()
  for (const e of ENTRIES) {
    if (e.cmd) named.add(e.cmd)
    const privateWindow = win.kind === 'incognito'
    if (privateWindow && e.cmd && ['passwords.manage', 'history.view', 'archive.view', 'archive.clear', 'tab.reopenClosed', 'tab.undo', 'tab.redo', 'extensions.manage', 'extensions.store'].includes(e.cmd)) continue
    if (inPeek(c) && e.cmd && (e.cmd.startsWith('split.') || ['tab.pin', 'tab.favorite', 'folder.withTab', 'tab.duplicate', 'tab.rename', 'tab.reveal', 'little.moveToSpace'].includes(e.cmd))) continue
    if (e.cmd?.startsWith('split.add')) {
      const split = splitOf(c)
      const placement = splitCommandPlacement(e.cmd)
      if (split && (split.tabIds.length >= 4 || (placement && placement.direction !== split.direction))) continue
    }
    const available = main || (privateWindow && (e.cmd?.startsWith('split.') || e.cmd === 'sidebar.toggle' || e.cmd === 'library.open' || e.cmd === 'tab.reveal'))
    if ((e.main && !available) || (e.tab && !tab) || (e.when && !e.when(c))) continue
    out.push({
      id: `entry-${e.title}`,
      title: e.title,
      menuTitle: e.cmd && menuTitles.get(e.cmd),
      icon: e.icon,
      filled: e.filled,
      keys: e.keys ?? keysOf(e.cmd),
      keywords: e.cmd ? [...(e.keywords ?? []), ...(COMMANDS_BY_ID[e.cmd]?.keywords ?? [])] : e.keywords,
      intent: e.intent ?? command(e.cmd!)
    })
  }
  for (const cmd of COMMANDS) {
    const icon = EXTRA[cmd.id]
    if (!icon || named.has(cmd.id) || cmd.menuOnly || (!main && cmd.id.startsWith('space.'))) continue
    if (cmd.id === 'tab.back' && !tab?.canGoBack) continue
    if (cmd.id === 'tab.forward' && !tab?.canGoForward) continue
    if ((cmd.id === 'tab.reset' || cmd.id === 'tab.replacePin') && (!tab?.savedUrl || tab.location === 'today' || tab.savedUrl === tab.url)) continue
    if (cmd.id.startsWith('split.') && !tab?.splitId) continue
    if (!tab && ['tab.copyQuote', 'find.open', 'zoom.reset'].includes(cmd.id)) continue
    out.push({ id: `command-${cmd.id}`, title: cmd.title.replace(/\.\.\.$/, '…'), icon, keys: keysOf(cmd.id), keywords: cmd.keywords, intent: command(cmd.id) })
  }

  if (win.kind !== 'incognito' && tab && web(c)) {
    for (const ext of app.extensions[win.profileId] ?? []) {
      if (!ext.enabled) continue
      out.push({ id: `extension-${ext.id}`, title: 'Extension', icon: 'Puzzle', argument: { name: ext.name }, intent: { extensionId: ext.id } })
    }
  }
  return out
}

// A queued click can outlive a profile switch, a split edit or a renamed
// destination. Only commit the action for the row that was actually displayed.
export function barTarget({ app, tab }: BarContext, entry: BarEntry): string {
  const destination = entry.argument
  const space = destination?.space ?? (destination?.folderSpaceId ? app.spaces.find(s => s.id === destination.folderSpaceId) : undefined)
  return JSON.stringify([
    tab?.id, tab?.profileId, tab?.spaceId, tab?.folderId, tab?.url, tab?.location, tab?.savedUrl, tab?.splitId, tab?.splitId && app.splits[tab.splitId]?.tabIds,
    destination?.name, destination?.path, space?.id, space?.profileId, entry.intent
  ])
}
