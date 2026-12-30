type CommandSection = 'Navigation' | 'Organization' | 'Split View' | 'Tools' | 'Other'

interface CommandDef {
  id: string
  title: string
  section: CommandSection
  /** Default Electron accelerator. Users can override in Settings > Shortcuts. */
  accelerator?: string
  keywords?: string[]
  /** Hidden from the Command Bar (menu-only). */
  menuOnly?: boolean
}

export const COMMANDS: CommandDef[] = [
  // Navigation
  { id: 'window.new', title: 'New Window', section: 'Navigation', accelerator: 'CmdOrCtrl+N' },
  { id: 'window.blank', title: 'Blank Window', section: 'Navigation' },
  { id: 'window.incognito', title: 'New Incognito Window', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+N', keywords: ['private'] },
  { id: 'littleArc.open', title: 'Little OpenArc', section: 'Navigation', accelerator: 'CmdOrCtrl+Alt+N', keywords: ['mini', 'popup'] },
  { id: 'tab.new', title: 'New Tab', section: 'Navigation', accelerator: 'CmdOrCtrl+T', menuOnly: true },
  { id: 'tab.openLocation', title: 'Open Location', section: 'Navigation', accelerator: 'CmdOrCtrl+L', menuOnly: true },
  { id: 'file.open', title: 'Open File...', section: 'Navigation', accelerator: 'CmdOrCtrl+O' },
  { id: 'sidebar.toggle', title: 'Toggle Sidebar', section: 'Navigation', accelerator: 'CmdOrCtrl+S' },
  { id: 'tab.reopenClosed', title: 'Reopen Last Closed Tab', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+T' },
  { id: 'tab.copyUrl', title: 'Copy Current URL', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+C', keywords: ['link'] },
  { id: 'tab.copyMarkdown', title: 'Copy Current URL as Markdown', section: 'Navigation', accelerator: 'CmdOrCtrl+Alt+Shift+C', keywords: ['link', 'markdown'] },
  { id: 'tab.copyQuote', title: 'Copy URL as Quote', section: 'Navigation', accelerator: 'Control+Shift+CmdOrCtrl+C', keywords: ['quote', 'highlight', 'shared quotes'] },
  { id: 'tab.clearToday', title: 'Clear Today', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+K', keywords: ['unpinned', 'tabs', 'clear unpinned'] },
  { id: 'tab.reveal', title: 'Reveal Tab in Sidebar', section: 'Navigation' },
  { id: 'space.reset', title: 'Reset Space', section: 'Navigation', keywords: ['pinned'] },
  { id: 'tab.back', title: 'Go Back in History', section: 'Navigation', accelerator: 'CmdOrCtrl+[' },
  { id: 'tab.forward', title: 'Go Forward in History', section: 'Navigation', accelerator: 'CmdOrCtrl+]' },
  { id: 'library.downloads', title: 'Downloads', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+J' },
  { id: 'app.quit', title: 'Quit OpenArc', section: 'Navigation', accelerator: 'CmdOrCtrl+Q' },
  { id: 'find.open', title: 'Find...', section: 'Navigation', accelerator: 'CmdOrCtrl+F', keywords: ['search page'] },
  { id: 'find.next', title: 'Find Next', section: 'Navigation', accelerator: 'CmdOrCtrl+G', menuOnly: true },
  { id: 'find.previous', title: 'Find Previous', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+G', menuOnly: true },
  { id: 'tab.close', title: 'Close Tab', section: 'Navigation', accelerator: 'CmdOrCtrl+W' },
  { id: 'tab.archive', title: 'Archive Tab', section: 'Navigation' },
  { id: 'window.minimize', title: 'Minimize Window', section: 'Navigation', accelerator: 'CmdOrCtrl+M' },
  { id: 'window.close', title: 'Close Window', section: 'Navigation', accelerator: 'CmdOrCtrl+Shift+W' },
  { id: 'tab.next', title: 'Next Tab', section: 'Navigation', accelerator: 'CmdOrCtrl+Alt+Down' },
  { id: 'tab.previous', title: 'Previous Tab', section: 'Navigation', accelerator: 'CmdOrCtrl+Alt+Up' },
  { id: 'tab.switcher', title: 'Switch to Recent Tab', section: 'Navigation', accelerator: 'Ctrl+Tab', menuOnly: true },
  { id: 'tab.switcherBack', title: 'Switch to Recent Tab (Reverse)', section: 'Navigation', accelerator: 'Ctrl+Shift+Tab', menuOnly: true },

  // Organization
  { id: 'space.new', title: 'New Space...', section: 'Organization' },
  { id: 'space.next', title: 'Select Next Space', section: 'Organization', accelerator: 'CmdOrCtrl+Alt+Right' },
  { id: 'space.previous', title: 'Select Previous Space', section: 'Organization', accelerator: 'CmdOrCtrl+Alt+Left' },
  { id: 'space.edit', title: 'Edit Space Theme...', section: 'Organization', keywords: ['color', 'theme'] },
  { id: 'tab.pin', title: 'Pin / Unpin Tab', section: 'Organization', accelerator: 'CmdOrCtrl+D' },
  { id: 'tab.favorite', title: 'Add to Favorites', section: 'Organization' },
  { id: 'folder.new', title: 'New Folder...', section: 'Organization', accelerator: 'CmdOrCtrl+Alt+Shift+N' },
  { id: 'tab.rename', title: 'Rename Current Tab...', section: 'Organization' },
  { id: 'tab.duplicate', title: 'Duplicate Current Tab', section: 'Organization' },
  { id: 'tab.reset', title: 'Reset Tab', section: 'Organization', keywords: ['pinned url'] },
  { id: 'tab.replacePin', title: 'Replace Pin with Current Page', section: 'Organization', keywords: ['replace pinned tab with the current site'] },
  { id: 'profile.new', title: 'New Profile...', section: 'Organization' },
  { id: 'space.rename', title: 'Rename Space', section: 'Organization' },
  { id: 'space.changeProfile', title: 'Change Profile', section: 'Organization' },
  { id: 'folders.expandAll', title: 'Expand All Folders', section: 'Organization' },
  { id: 'tab.unfavorite', title: 'Remove from Favorites', section: 'Organization' },
  { id: 'folder.withTab', title: 'Move to New Folder…', section: 'Organization' },
  { id: 'folders.collapseAll', title: 'Collapse All Folders', section: 'Organization' },
  { id: 'tab.mute', title: 'Mute or Unmute Tab', section: 'Organization' },
  { id: 'tabs.unmuteAll', title: 'Unmute All Tabs', section: 'Organization' },
  { id: 'tabs.muteAll', title: 'Mute All Tabs', section: 'Organization' },
  { id: 'tab.share', title: 'Share URL', section: 'Organization' },

  // Split View
  { id: 'split.add', title: 'Add Split View', section: 'Split View', accelerator: 'Ctrl+Shift+=' },
  { id: 'split.addVertical', title: 'Add Split View (Vertical)', section: 'Split View' },
  { id: 'split.remove', title: 'Close Split View', section: 'Split View', accelerator: 'Ctrl+Shift+-' },
  { id: 'split.expand', title: 'Expand Current Split', section: 'Split View' },
  { id: 'split.horizontal', title: 'Convert to Horizontal Split View', section: 'Split View' },
  { id: 'split.vertical', title: 'Convert to Vertical Split View', section: 'Split View' },
  { id: 'split.duplicate', title: 'Duplicate Split View', section: 'Split View' },
  { id: 'split.next', title: 'Focus Next Pane', section: 'Split View' },
  { id: 'split.previous', title: 'Focus Previous Pane', section: 'Split View' },
  { id: 'split.addLeft', title: 'Add Left Split', section: 'Split View' },
  { id: 'split.addRight', title: 'Add Right Split', section: 'Split View' },
  { id: 'split.addTop', title: 'Add Top Split', section: 'Split View' },
  { id: 'split.addBottom', title: 'Add Bottom Split', section: 'Split View' },

  // Tools
  { id: 'library.open', title: 'Open Library', section: 'Tools' },
  { id: 'archive.view', title: 'View Archive', section: 'Tools' },
  { id: 'history.view', title: 'View History', section: 'Tools', accelerator: 'CmdOrCtrl+Y' },
  { id: 'extensions.manage', title: 'Manage Extensions', section: 'Tools' },
  { id: 'extensions.store', title: 'Chrome Web Store', section: 'Tools', keywords: ['extensions', 'add'] },
  { id: 'settings.open', title: 'Settings', section: 'Tools', accelerator: 'CmdOrCtrl+,' },
  { id: 'app.import', title: 'Import from Another Browser...', section: 'Tools' },
  { id: 'privacy.clearData', title: 'Clear Browsing Data...', section: 'Tools', accelerator: 'CmdOrCtrl+Shift+Backspace', keywords: ['cache', 'cookies', 'history'] },
  { id: 'app.setDefault', title: 'Set as Default Browser', section: 'Tools' },
  { id: 'archive.clear', title: 'Clear Archive', section: 'Tools' },
  { id: 'site.clearCache', title: 'Clear Cache and Refresh', section: 'Tools' },
  { id: 'site.clearCookies', title: 'Clear Cookies and Refresh', section: 'Tools' },
  { id: 'tasks.open', title: 'Open Task Manager', section: 'Tools', keywords: ['memory', 'performance'] },
  { id: 'passwords.manage', title: 'Manage Passwords', section: 'Tools' },
  { id: 'browser.settings', title: 'Browser Settings', section: 'Tools', keywords: ['chrome', 'privacy', 'site settings'] },
  { id: 'settings.profiles', title: 'Open Profile Preferences', section: 'Tools' },
  { id: 'settings.airTrafficControl', title: 'Open Air Traffic Control', section: 'Tools' },
  { id: 'settings.search', title: 'Open Search Settings', section: 'Tools' },
  { id: 'settings.siteSearch', title: 'Manage Search Engines and Site Search', section: 'Tools' },
  { id: 'settings.security', title: 'Open Security Settings', section: 'Tools' },
  { id: 'settings.languages', title: 'Open Language Settings', section: 'Tools' },
  { id: 'settings.site', title: 'Open Site Settings', section: 'Tools' },
  { id: 'settings.links', title: 'Open Link Preferences', section: 'Tools', keywords: ['little', 'peek'] },
  { id: 'settings.shortcuts', title: 'Edit Keyboard Shortcuts', section: 'Tools' },
  { id: 'settings.icon', title: 'Open App Icon', section: 'Tools' },
  { id: 'settings.advanced', title: 'Open Advanced Preferences', section: 'Tools' },
  { id: 'app.checkForUpdates', title: 'Check for Updates...', section: 'Tools' },
  { id: 'app.about', title: 'About OpenArc', section: 'Tools', keywords: ['version'] },
  { id: 'app.copyInfo', title: 'Copy OpenArc Info', section: 'Tools', keywords: ['version'] },
  { id: 'app.restoreData', title: 'Restore Data', section: 'Tools', keywords: ['restore sidebar', 'recover tabs', 'recover space', 'restore backup'] },
  { id: 'app.revealData', title: 'Reveal OpenArc Data', section: 'Tools', keywords: ['folder', 'finder'] },

  // Other
  { id: 'tab.undo', title: 'Undo Tab Action', section: 'Other', accelerator: 'CmdOrCtrl+Z', keywords: ['reopen', 'closed', 'restore'] },
  { id: 'tab.redo', title: 'Redo Tab Action', section: 'Other', accelerator: 'CmdOrCtrl+Shift+Z' },
  { id: 'page.saveAs', title: 'Save Page As...', section: 'Other', accelerator: 'CmdOrCtrl+Shift+S' },
  { id: 'page.print', title: 'Print...', section: 'Other', accelerator: 'CmdOrCtrl+P' },
  { id: 'tab.reload', title: 'Reload Page', section: 'Other', accelerator: 'CmdOrCtrl+R' },
  { id: 'tab.hardReload', title: 'Hard Reload Page', section: 'Other', accelerator: 'CmdOrCtrl+Shift+R' },
  { id: 'zoom.reset', title: 'Zoom to Actual Size', section: 'Other', accelerator: 'CmdOrCtrl+0' },
  { id: 'zoom.in', title: 'Zoom In', section: 'Other', accelerator: 'CmdOrCtrl+=' },
  { id: 'zoom.out', title: 'Zoom Out', section: 'Other', accelerator: 'CmdOrCtrl+-' },
  { id: 'appearance.light', title: 'Switch to Light Mode', section: 'Other' },
  { id: 'appearance.system', title: 'Use System Appearance', section: 'Other' },
  { id: 'tab.stop', title: 'Stop Loading', section: 'Other' },
  { id: 'page.screenshot', title: 'Capture Area', section: 'Other' },
  { id: 'page.fullScreenshot', title: 'Capture Full Page', section: 'Other' },
  { id: 'page.translate', title: 'Translate Page', section: 'Other' },
  { id: 'page.revertTranslation', title: 'Show Original Page', section: 'Other' },
  { id: 'appearance.dark', title: 'Switch to Dark Mode', section: 'Other' },
  { id: 'devtools.toggle', title: 'Developer Tools', section: 'Other', accelerator: 'CmdOrCtrl+Alt+I', keywords: ['inspect'] },
  { id: 'devtools.console', title: 'JavaScript Console', section: 'Other', accelerator: 'CmdOrCtrl+Alt+J', keywords: ['developer', 'logs'] },
  { id: 'devtools.inspect', title: 'Inspect Elements', section: 'Other', accelerator: 'CmdOrCtrl+Alt+C', keywords: ['developer', 'dom'] },
  { id: 'devtools.network', title: 'Network Inspector', section: 'Other', keywords: ['developer', 'requests'] },
  { id: 'site.devMode', title: 'Toggle Developer Mode for this Site', section: 'Other', accelerator: 'Ctrl+D' },
  { id: 'page.viewSource', title: 'View Page Source', section: 'Other', accelerator: 'CmdOrCtrl+Alt+U', keywords: ['developer', 'html'] },
  { id: 'window.fullscreen', title: 'Enter Full Screen', section: 'Other', accelerator: 'Ctrl+CmdOrCtrl+F' },
  { id: 'little.moveToSpace', title: 'Open in Space…', section: 'Other', accelerator: 'CmdOrCtrl+Shift+O', menuOnly: true }
]

export const COMMANDS_BY_ID: Record<string, CommandDef> = Object.fromEntries(COMMANDS.map((c) => [c.id, c]))

export function acceleratorFor(id: string, overrides: Record<string, string>): string | undefined {
  return overrides[id] ?? COMMANDS_BY_ID[id]?.accelerator
}

/** Renders an Electron accelerator as macOS glyphs, e.g. CmdOrCtrl+Shift+T -> ⇧⌘T. */
export function formatAccelerator(acc?: string): string {
  if (!acc) return ''
  const parts = acc.split('+')
  const key = parts.pop() ?? ''
  const mods = new Set(parts.map((p) => p.toLowerCase()))
  let out = ''
  if (mods.has('ctrl') || mods.has('control')) out += '⌃'
  if (mods.has('alt') || mods.has('option')) out += '⌥'
  if (mods.has('shift')) out += '⇧'
  if (mods.has('cmdorctrl') || mods.has('cmd') || mods.has('command') || mods.has('commandorcontrol') || mods.has('meta') || mods.has('super')) out += '⌘'
  const keyMap: Record<string, string> = { Up: '↑', Down: '↓', Left: '←', Right: '→', Tab: '⇥', Plus: '+', Space: '␣', Enter: '↩', Return: '↩', Backspace: '⌫', Delete: '⌦', Escape: '⎋' }
  return out + (keyMap[key] ?? key.toUpperCase())
}

/** Additional native Edit and app menu keys, contextual history keys, and numbered selectors. */
const fixedKeys = new Map<string, string>([
  ['⌘A', 'Select All'], ['⌘C', 'Copy'], ['⌘V', 'Paste'], ['⌥⇧⌘V', 'Paste and Match Style'], ['⌘X', 'Cut'],
  ['⌘H', 'Hide OpenArc'], ['⌥⌘H', 'Hide Others'], ['⌘⇥', 'Switch Applications'], ['⇧⌘⇥', 'Switch Applications'],
  ['⌘␣', 'Spotlight'], ['⌘`', 'Switch Windows'], ['⇧⌘`', 'Switch Windows'],
  ['⌘←', 'Go Back in History'], ['⌘→', 'Go Forward in History'], ['⌘.', 'Add Split View'], ['⇧⌘=', 'Zoom In']
])

export function shortcutConflict(id: string, accelerator: string, shortcuts: Record<string, string>, globalLittle: boolean): string | undefined {
  const key = formatAccelerator(accelerator)
  if (!key) return
  const existing = COMMANDS.find(c => c.id !== id && formatAccelerator(acceleratorFor(c.id, shortcuts)) === key)
  if (existing) return existing.title
  if (/^⌘[1-9]$/.test(key)) return 'Select Tab ' + key.at(-1)
  if (/^⌃[1-9]$/.test(key)) return 'Select Space ' + key.at(-1)
  if (/^⌃⇧[1-4]$/.test(key)) return 'Focus Split ' + key.at(-1)
  if (globalLittle && key === '⌥⌘N' && id !== 'littleArc.open') return 'Little OpenArc'
  if ((key === '⌘Z' && id !== 'tab.undo') || (key === '⇧⌘Z' && id !== 'tab.redo')) return key === '⌘Z' ? 'Undo' : 'Redo'
  return fixedKeys.get(key)
}
