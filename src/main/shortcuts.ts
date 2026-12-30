import type { Input, WebContents } from 'electron'
import { acceleratorFor, COMMANDS } from '@shared/commands'
import { runCommand } from './commands'
import { store } from './store'
import { windows } from './windows'

/**
 * Browser shortcuts are matched before the page sees the key, like Chrome's reserved keys, so sites that
 * handle keydown themselves (Docs, Notion, GitHub) can't swallow them. Other shortcuts (find, zoom, reload,
 * print) stay in the menu, where pages may override them.
 */
const RESERVED = [
  'tab.new',
  'tab.openLocation',
  'devtools.console',
  'devtools.toggle',
  'devtools.inspect',
  'devtools.network',
  'tab.close',
  'tab.reopenClosed',
  'window.new',
  'window.incognito',
  'window.close',
  'littleArc.open',
  'little.moveToSpace',
  'sidebar.toggle',
  'tab.copyUrl',
  'tab.copyMarkdown',
  'tab.clearToday',
  'tab.pin',
  'tab.next',
  'tab.previous',
  'tab.switcher',
  'tab.switcherBack',
  'space.next',
  'space.previous',
  'split.add',
  'split.remove',
  'history.view',
  'library.downloads',
  'settings.open'
]

/** Commands that are in no menu, so a key they have (their own, or one set in Settings) is matched here. */
const UNLISTED = [
  'window.blank',
  'space.rename',
  'space.changeProfile',
  'tab.unfavorite',
  'folder.withTab',
  'folders.collapseAll',
  'tab.mute',
  'tabs.unmuteAll',
  'split.horizontal',
  'split.vertical',
  'split.duplicate',
  'split.next',
  'split.previous',
  'settings.airTrafficControl',
  'settings.search',
  'settings.siteSearch',
  'settings.security',
  'settings.languages',
  'settings.site',
  'appearance.system',
  'tab.stop',
  'page.screenshot',
  'page.fullScreenshot',
  'page.translate',
  'page.revertTranslation',
  'folders.expandAll',
  'tabs.muteAll',
  'tab.share',
  'tab.reveal',
  'split.addLeft',
  'split.addRight',
  'split.addTop',
  'split.addBottom',
  'archive.clear',
  'site.clearCache',
  'site.clearCookies',
  'tasks.open',
  'passwords.manage',
  'browser.settings',
  'privacy.clearData',
  'appearance.light',
  'appearance.dark',
  'settings.profiles',
  'settings.links',
  'settings.shortcuts',
  'settings.icon',
  'settings.advanced',
  'app.checkForUpdates',
  'app.about',
  'app.copyInfo',
  'app.revealData'
]

/** Repeating while the key is held makes sense only for stepping through tabs and spaces. */
const REPEATABLE = new Set(['tab.next', 'tab.previous', 'space.next', 'space.previous', 'split.next', 'split.previous'])

/** Commands whose keys mean text editing inside a field, and a browser action everywhere else (⌃D deletes forward in a field). */
const CONTEXTUAL = ['tab.undo', 'tab.redo', 'site.devMode']

/** Arc's second keys for back/forward (⌘[ and ⌘] are the menu ones); also text editing inside a field. */
const CONTEXTUAL_ALIASES: { accelerator: string; command: string }[] = [
  { accelerator: 'CmdOrCtrl+Left', command: 'tab.back' },
  { accelerator: 'CmdOrCtrl+Right', command: 'tab.forward' }
]

interface Binding {
  command: string
  arg?: number
  mods: string
  code: string
  contextual?: boolean
}

const editing = new WeakSet<WebContents>()

export function setEditing(wc: WebContents, value: boolean): void {
  if (value) editing.add(wc)
  else editing.delete(wc)
}

const KEY_CODES: Record<string, string> = {
  '=': 'Equal',
  Plus: 'Equal',
  '-': 'Minus',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Tab: 'Tab',
  Space: 'Space',
  Enter: 'Enter',
  Return: 'Enter',
  Backspace: 'Backspace'
}

/** Accelerator key to KeyboardEvent.code, so ⌥/⇧ (which change the produced character) don't break matching. */
function codeFor(key: string): string {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return `Digit${key}`
  return KEY_CODES[key] ?? key
}

function modsKey(meta: boolean, ctrl: boolean, alt: boolean, shift: boolean): string {
  return `${meta ? 'M' : ''}${ctrl ? 'C' : ''}${alt ? 'A' : ''}${shift ? 'S' : ''}`
}

function parse(accelerator: string): { mods: string; code: string } {
  const parts = accelerator.split('+')
  const key = parts.pop() ?? ''
  const mods = new Set(parts.map((p) => p.toLowerCase()))
  const isMac = process.platform === 'darwin'
  const cmd = mods.has('cmdorctrl') || mods.has('commandorcontrol')
  const meta = mods.has('cmd') || mods.has('command') || mods.has('super') || mods.has('meta') || (cmd && isMac)
  const ctrl = mods.has('ctrl') || mods.has('control') || (cmd && !isMac)
  return { mods: modsKey(meta, ctrl, mods.has('alt') || mods.has('option'), mods.has('shift')), code: codeFor(key) }
}

let cache: { overrides: Record<string, string>; little: boolean; map: Map<string, Binding> } | null = null

function bindings(): Map<string, Binding> {
  const overrides = store.state.settings.shortcuts
  const little = store.state.settings.littleArcGlobalShortcut !== false
  if (cache && cache.overrides === overrides && cache.little === little) return cache.map
  const map = new Map<string, Binding>()
  const add = (b: Binding): void => {
    const key = `${b.mods}:${b.code}`
    if (!map.has(key)) map.set(key, b)
  }
  for (const command of [...RESERVED, ...UNLISTED]) {
    if (command === 'littleArc.open' && !little) continue
    const accelerator = acceleratorFor(command, overrides)
    if (accelerator) add({ command, ...parse(accelerator) })
  }
  for (let n = 1; n <= 9; n++) {
    add({ command: 'tab.select', arg: n, ...parse(`CmdOrCtrl+${n}`) })
    add({ command: 'space.select', arg: n, ...parse(`Ctrl+${n}`) })
    if (n <= 4) add({ command: 'split.focus', arg: n, ...parse(`Ctrl+Shift+${n}`) })
  }
  for (const command of CONTEXTUAL) {
    const accelerator = acceleratorFor(command, overrides)
    if (accelerator) add({ command, contextual: true, ...parse(accelerator) })
  }
  for (const c of CONTEXTUAL_ALIASES) add({ command: c.command, contextual: true, ...parse(c.accelerator) })
  cache = { overrides, little, map }
  return map
}

/** Handles browser shortcuts typed into a page or the browser UI; returns true when the key was used. */
function handleShortcut(wc: WebContents, input: Input): boolean {
  if ((input.type !== 'keyDown' && input.type !== 'rawKeyDown') || (!input.meta && !input.control)) return false
  const mods = modsKey(input.meta, input.control, input.alt, input.shift)
  if (input.code === 'KeyO' && mods === (process.platform === 'darwin' ? 'M' : 'C')) {
    const win = windows.forContents(wc)
    if (win?.kind === 'little' && win.activeTabId()) {
      if (!input.isAutoRepeat) void win.moveToSpace()
      return true
    }
  }
  const binding = bindings().get(`${mods}:${input.code}`)
  if (!binding) return false
  if (binding.contextual && editing.has(wc)) return false
  const win = windows.forContents(wc)
  if (!win) return false
  if (binding.command === 'little.moveToSpace' && win.kind !== 'little') return false
  if (!input.isAutoRepeat || REPEATABLE.has(binding.command)) runCommand(win, binding.command, binding.arg)
  return true
}

/** Keyboard commands of extensions (chrome.commands), asked after the browser's own shortcuts. */
export const extensionShortcuts = new Set<(wc: WebContents, input: Input, mods: string) => boolean>()

const recording = new WeakMap<WebContents, (input?: Input) => void>()

/** Only the Extensions page can start a recorder. Never let a page navigation inherit it. */
export function recordExtensionShortcut(wc: WebContents): Promise<Input | null> {
  recording.get(wc)?.()
  return new Promise((resolve, reject) => {
    const cancel = (): void => finish()
    const timer = setTimeout(cancel, 15000)
    const finish = (input?: Input): void => {
      clearTimeout(timer)
      recording.delete(wc)
      wc.off('blur', cancel)
      wc.off('did-start-navigation', cancel)
      wc.off('destroyed', cancel)
      if (!input || input.key === 'Escape') return resolve(null)
      const mods = modsKey(input.meta, input.control, input.alt, input.shift)
      const reserved = bindings().has(`${mods}:${input.code}`) || COMMANDS.some(({ id }) => {
        const acc = acceleratorFor(id, store.state.settings.shortcuts)
        if (!acc) return false
        const binding = parse(acc)
        return binding.mods === mods && binding.code === input.code
      })
      if (reserved) return reject(new Error('This shortcut is already used by OpenArc.'))
      resolve(input)
    }
    recording.set(wc, finish)
    wc.once('blur', cancel)
    wc.once('did-start-navigation', cancel)
    wc.once('destroyed', cancel)
  })
}

export function cancelExtensionShortcut(wc: WebContents): void {
  recording.get(wc)?.()
}

const shortcutEditors = new WeakMap<WebContents, () => void>()

export function isRecordingShortcut(wc: WebContents): boolean {
  return shortcutEditors.has(wc) || recording.has(wc)
}

/** Let the Settings keycap see the chord before either the browser or the native menu consumes it. */
export function setShortcutRecording(wc: WebContents, active: boolean): void {
  shortcutEditors.get(wc)?.()
  if (!active || wc.isDestroyed() || !wc.getURL().startsWith('openarc://settings/')) return
  const stop = (): void => {
    shortcutEditors.delete(wc)
    wc.off('blur', stop)
    wc.off('did-start-navigation', stop)
    wc.off('render-process-gone', stop)
    wc.off('destroyed', stop)
    if (!wc.isDestroyed()) wc.setIgnoreMenuShortcuts(false)
  }
  shortcutEditors.set(wc, stop)
  wc.setIgnoreMenuShortcuts(true)
  wc.once('blur', stop)
  wc.once('did-start-navigation', stop)
  wc.once('render-process-gone', stop)
  wc.once('destroyed', stop)
}

export function watchShortcuts(wc: WebContents): void {
  wc.on('before-input-event', (event, input) => {
    if (input.isComposing || shortcutEditors.has(wc)) return
    const record = recording.get(wc)
    if (record && (input.type === 'keyDown' || input.type === 'rawKeyDown')) {
      if (input.key === 'Tab' && !input.meta && !input.control && !input.alt) return record()
      if (!input.isAutoRepeat && !['Control', 'Meta', 'Shift', 'Alt'].includes(input.key)) record(input)
      return event.preventDefault()
    }
    if (handleShortcut(wc, input)) return event.preventDefault()
    if (!extensionShortcuts.size || (input.type !== 'keyDown' && input.type !== 'rawKeyDown')) return
    if (!input.meta && !input.control && !input.alt && !input.code.startsWith('Media')) return
    const mods = modsKey(input.meta, input.control, input.alt, input.shift)
    for (const handle of extensionShortcuts) if (handle(wc, input, mods)) return event.preventDefault()
  })
}
