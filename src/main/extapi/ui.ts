import { BrowserWindow, ipcMain, MenuItem, nativeImage, Notification, type ContextMenuParams, type Input, type MenuItemConstructorOptions, type NativeImage, type Session, type WebContents, type WebFrameMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, normalize, sep } from 'node:path'
import type { ActionResult } from '@shared/actions'
import { declaredPermissions } from '../extensionAccess'
import { extensionShortcuts } from '../shortcuts'
import { store } from '../store'
import { tabs } from '../tabs'
import { windows, type BrowserWindowController } from '../windows'
import { duringUserGesture, matchesAny, noteInvoked, noteUserGesture, type ExtApi } from './core'
import type { TabsApi } from './tabs'

/**
 * What an extension shows: its toolbar button (chrome.action, and browserAction/pageAction before it), context menu
 * items, keyboard commands, notifications, its side panel and declarativeContent rules.
 *
 * electron-chrome-extensions keeps the button's state and draws its popup; the calls are answered here because the
 * library's lose per-tab values, colours and the enabled state. Context menus and notifications are OpenArc's own:
 * the library's forget checked items, have no `update`, and return the wrong ids.
 */

type Json = Record<string, unknown>

interface ActionProps {
  title?: string
  popup?: string
  text?: string
  color?: number[]
  textColor?: number[]
  enabled?: boolean
  icon?: unknown
  iconModified?: number
}
interface ActionState extends ActionProps {
  tabs: Record<number, ActionProps>
}
interface LibraryAction {
  getAction(extensionId: string): ActionState
  onUpdate(): void
  activateClick(details: { extensionId: string; tabId: number; anchorRect: { x: number; y: number; width: number; height: number }; alignment?: string }): void
  popup?: { extensionId: string; isDestroyed(): boolean; destroy(): void; browserWindow?: BrowserWindow }
}

interface MenuEntry {
  /** As the extension gave it: a click reports it in that type. */
  id: string | number
  parentId?: string | number
  type: 'normal' | 'checkbox' | 'radio' | 'separator'
  title?: string
  checked?: boolean
  contexts?: string[]
  visible?: boolean
  enabled?: boolean
  documentUrlPatterns?: string[]
  targetUrlPatterns?: string[]
}

interface PanelOptions {
  path?: string
  enabled?: boolean
}

interface Rule {
  id: string
  priority: number
  tags?: string[]
  conditions: Json[]
  actions: Json[]
}

export interface UiApi {
  commands(): ActionResult<'extension.commands'>
  setShortcut(id: string, name: string, input: Input | null): void
  /** POPUP or SIDE_PANEL when the page is one an extension shows in such a surface. */
  surfaceOf(wc: WebContents): 'POPUP' | 'SIDE_PANEL' | undefined
  /** True while the extension's popup or a side panel of its is open. */
  showing(extensionId: string): boolean
  /** What the toolbar shows for an extension on a tab. */
  actionFor(extensionId: string, tabId: number | undefined): { title: string; badge: string; badgeColor: number[] | null; badgeTextColor: number[] | null; enabled: boolean; iconVersion: number }
  onActionChanged(callback: (extensionId: string) => void): void
}

const manifestOf = (extension: Electron.Extension): Json => extension.manifest as Json
const isLazy = (extension: Electron.Extension): boolean => {
  const manifest = manifestOf(extension) as { manifest_version?: number; background?: { persistent?: boolean } }
  return manifest.manifest_version === 3 || manifest.background?.persistent === false
}

/** The file an extension's own URL or path names, or null when it has none. */
export function extensionFile(extension: Electron.Extension, path: string): string | null {
  let url: URL
  try {
    url = new URL(path, extension.url)
  } catch {
    return null
  }
  if (`${url.protocol}//${url.host}/` !== extension.url) return null
  try {
    const full = normalize(join(extension.path, decodeURIComponent(url.pathname)))
    return full.startsWith(extension.path + sep) && existsSync(full) ? full : null
  } catch {
    return null
  }
}

function extensionIcon(extension: Electron.Extension, size: number): NativeImage | undefined {
  const icons = (manifestOf(extension).icons ?? {}) as Record<string, string>
  const sizes = Object.keys(icons).map(Number).filter((n) => n > 0).sort((a, b) => a - b)
  const pick = sizes.find((n) => n >= size * 2) ?? sizes[sizes.length - 1]
  const file = pick ? extensionFile(extension, icons[String(pick)]) : null
  if (!file) return undefined
  const image = nativeImage.createFromPath(file)
  return image.isEmpty() ? undefined : image.resize({ width: size, height: size })
}

/** What a page of an extension is, for the page itself (src/preload/extension-compat.ts asks as it starts). */
const contextKinds = new WeakMap<Session, (event: Electron.IpcMainEvent, extensionId: string) => Json>()
let contextIpc = false

export function setupUi(api: ExtApi, tabsApi: TabsApi): UiApi {
  const { ses } = api
  if (!contextIpc) {
    contextIpc = true
    ipcMain.on('openarc-extension-context', (event, extensionId: unknown) => {
      let answer: Json | null = null
      try {
        answer = contextKinds.get(event.sender.session)?.(event, String(extensionId)) ?? null
      } catch {
        // The page went away.
      }
      event.returnValue = answer
    })
  }
  const lib = api.internals.api.browserAction as unknown as LibraryAction
  const frameIdOf = (frame: WebFrameMain | null | undefined): number => {
    try {
      return !frame || frame.parent === null ? 0 : frame.frameTreeNodeId
    } catch {
      return 0
    }
  }
  const activeContents = (win: BrowserWindowController | null | undefined): WebContents | undefined => {
    const tabId = win?.focusedTabId() ?? win?.activeTabId()
    const wc = tabId ? tabs.view(tabId)?.webContents : undefined
    return wc && !wc.isDestroyed() && wc.session === ses ? wc : undefined
  }

  // -------------------------------------------------------------------------
  // action
  // -------------------------------------------------------------------------

  const actionWatchers: ((extensionId: string) => void)[] = []
  const manifestAction = (extension: Electron.Extension): Json | undefined => {
    const manifest = manifestOf(extension)
    const declared = manifest.manifest_version === 3 ? manifest.action : (manifest.browser_action ?? manifest.page_action)
    return declared && typeof declared === 'object' ? (declared as Json) : undefined
  }
  const actionDefaults = (extension: Electron.Extension): ActionProps => {
    const declared = manifestAction(extension)
    const manifest = manifestOf(extension)
    return {
      title: (declared?.default_title as string) || extension.name,
      popup: typeof declared?.default_popup === 'string' && declared.default_popup ? declared.default_popup : undefined,
      // A page action shows on no tab until the extension says so.
      enabled: manifest.manifest_version !== 3 && !manifest.browser_action && manifest.page_action ? false : undefined
    }
  }
  const prepared = new Set<string>()
  const actionOf = (extension: Electron.Extension): ActionState => {
    const action = lib.getAction(extension.id)
    if (!prepared.has(extension.id)) {
      prepared.add(extension.id)
      const defaults = actionDefaults(extension)
      for (const key of ['title', 'popup', 'enabled'] as const) if (action[key] === undefined && defaults[key] !== undefined) (action as unknown as Json)[key] = defaults[key]
    }
    return action
  }
  ses.extensions.on('extension-unloaded', (_e, extension) => void prepared.delete(extension.id))
  const read = <K extends keyof ActionProps>(extension: Electron.Extension, tabId: unknown, key: K): ActionProps[K] => {
    const action = actionOf(extension)
    const own = typeof tabId === 'number' ? action.tabs[tabId]?.[key] : undefined
    return own !== undefined ? own : action[key]
  }
  const write = <K extends keyof ActionProps>(extension: Electron.Extension, tabId: unknown, key: K, value: ActionProps[K] | undefined): void => {
    const action = actionOf(extension)
    if (typeof tabId === 'number') {
      tabsApi.tab(tabId)
      const own = (action.tabs[tabId] ??= {})
      if (value === undefined) delete own[key]
      else own[key] = value
    } else {
      const fallback = value === undefined ? actionDefaults(extension)[key] : value
      if (fallback === undefined) delete action[key]
      else action[key] = fallback as ActionState[K]
    }
    lib.onUpdate()
    for (const tell of actionWatchers) tell(extension.id)
  }
  const colour = (value: unknown): number[] | undefined => {
    if (value === undefined || value === null) return undefined
    if (!Array.isArray(value) || value.length !== 4 || value.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) throw new Error('The color specification could not be parsed.')
    return value as number[]
  }

  api.handle('action.getTitle', ({ extension }, details: { tabId?: number } = {}) => read(extension, details.tabId, 'title') ?? extension.name)
  api.handle('action.setTitle', ({ extension }, details: { title?: string | null; tabId?: number } = {}) => write(extension, details.tabId, 'title', details.title ?? undefined))
  api.handle('action.getPopup', ({ extension }, details: { tabId?: number } = {}) => {
    const popup = read(extension, details.tabId, 'popup')
    return popup ? new URL(popup, extension.url).href : ''
  })
  api.handle('action.setPopup', ({ extension }, details: { popup?: string | null; tabId?: number } = {}) => write(extension, details.tabId, 'popup', details.popup ?? undefined))
  api.handle('action.getBadgeText', ({ extension }, details: { tabId?: number } = {}) => read(extension, details.tabId, 'text') ?? '')
  api.handle('action.setBadgeText', ({ extension }, details: { text?: string | null; tabId?: number } = {}) => write(extension, details.tabId, 'text', details.text ?? undefined))
  api.handle('action.getBadgeBackgroundColor', ({ extension }, details: { tabId?: number } = {}) => read(extension, details.tabId, 'color') ?? [0, 0, 0, 0])
  api.handle('action.setBadgeBackgroundColor', ({ extension }, details: { color?: unknown; tabId?: number } = {}) => write(extension, details.tabId, 'color', colour(details.color)))
  api.handle('action.getBadgeTextColor', ({ extension }, details: { tabId?: number } = {}) => read(extension, details.tabId, 'textColor') ?? [255, 255, 255, 255])
  api.handle('action.setBadgeTextColor', ({ extension }, details: { color?: unknown; tabId?: number } = {}) => write(extension, details.tabId, 'textColor', colour(details.color)))
  api.handle('action.enable', ({ extension }, tabId?: number) => write(extension, tabId, 'enabled', true))
  api.handle('action.disable', ({ extension }, tabId?: number) => write(extension, tabId, 'enabled', false))
  api.handle('action.isEnabled', ({ extension }, tabId?: number) => read(extension, tabId ?? undefined, 'enabled') ?? true)
  api.handle('action.getUserSettings', () => ({ isOnToolbar: true }))

  // Pixels arrive as { width, height, rgba } (base64); the library serves icons from PNG data URLs.
  const png = (image: unknown): unknown => {
    if (!image || typeof image !== 'object') throw new Error('The imageData property is not valid.')
    const one = image as { width?: number; height?: number; rgba?: string }
    if (typeof one.rgba === 'string' && typeof one.width === 'number' && typeof one.height === 'number') {
      const pixels = Buffer.from(one.rgba, 'base64')
      if (pixels.length !== one.width * one.height * 4) throw new Error('The imageData property is not valid.')
      // nativeImage reads BGRA.
      for (let i = 0; i < pixels.length; i += 4) [pixels[i], pixels[i + 2]] = [pixels[i + 2], pixels[i]]
      return nativeImage.createFromBitmap(pixels, { width: one.width, height: one.height }).toDataURL()
    }
    return Object.fromEntries(Object.entries(image).map(([size, sized]) => [size, png(sized)]))
  }
  api.handle('action.setIcon', ({ extension }, details: { tabId?: number; path?: string | Record<string, string>; imageData?: unknown } = {}) => {
    let icon: Json
    if (details.imageData !== undefined && details.imageData !== null) icon = { imageData: png(details.imageData) }
    else if (details.path !== undefined && details.path !== null) {
      for (const path of typeof details.path === 'string' ? [details.path] : Object.values(details.path)) {
        if (!extensionFile(extension, path)) throw new Error(`Failed to set icon '${path}': Failed to fetch`)
      }
      icon = { path: details.path }
    } else throw new Error('Either the path or imageData property must be specified.')
    const action = actionOf(extension)
    const target = typeof details.tabId === 'number' ? (tabsApi.tab(details.tabId), (action.tabs[details.tabId] ??= {})) : action
    target.icon = icon
    target.iconModified = Date.now()
    lib.onUpdate()
    for (const tell of actionWatchers) tell(extension.id)
  })

  const panelOnClick = (extension: Electron.Extension, tabId: number): boolean => {
    if (!behaviors.data[extension.id]?.openPanelOnActionClick) return false
    const options = panelOptions(extension, tabId)
    return options.enabled !== false && !!options.path && !!extensionFile(extension, options.path)
  }
  const activateClick = lib.activateClick.bind(lib)
  // Every click on an extension's button comes through here (the toolbar, the Site Controls list, a keyboard command).
  lib.activateClick = (details) => {
    const extension = api.extension(details.extensionId)
    if (!extension || !shownFor(extension, details.tabId)) return
    noteUserGesture(ses, extension.id)
    noteInvoked(extension.id, tabsApi.contents(details.tabId))
    if (panelOnClick(extension, details.tabId)) {
      const wc = tabsApi.contents(details.tabId)
      const tab = wc && tabs.tabForWebContents(wc)
      const win = tab ? windows.forTab(tab.id) : windows.focused()
      if (win) return void openPanel(extension, win, details.tabId)
    }
    activateClick(details)
  }
  const popupAnchor = (win: BrowserWindowController): { anchorRect: { x: number; y: number; width: number; height: number }; alignment: string } => {
    const right = store.state.settings.sidebarPosition === 'right'
    const [width] = win.win.getContentSize()
    return { anchorRect: { x: right ? width - 12 : 12, y: 40, width: 0, height: 0 }, alignment: right ? 'bottom left' : 'bottom right' }
  }
  api.handle('action.openPopup', async ({ extension }, options: { windowId?: number } = {}) => {
    const win = typeof options.windowId === 'number' ? windows.byId(options.windowId) : (windows.focused() ?? windows.anyMain())
    const wc = activeContents(win)
    if (!win || !wc) throw new Error(typeof options.windowId === 'number' ? `No window with id: ${options.windowId}.` : 'Could not find an active browser window.')
    if (!read(extension, wc.id, 'popup')) throw new Error('Extension does not have a popup on the active tab.')
    if (lib.popup && !lib.popup.isDestroyed()) lib.popup.destroy()
    lib.popup = undefined
    activateClick({ extensionId: extension.id, tabId: wc.id, ...popupAnchor(win) })
  })

  // -------------------------------------------------------------------------
  // declarativeContent: rules that show the button on matching pages
  // -------------------------------------------------------------------------

  const rules = api.file<Record<string, Rule[]>>('extension-declarative-content.json', {})
  /** Tabs each extension's rules show its button on. */
  const declared = new Map<string, Set<number>>()
  const shownFor = (extension: Electron.Extension, tabId: number | undefined): boolean => {
    if (read(extension, tabId, 'enabled') ?? true) return true
    return typeof tabId === 'number' && !!declared.get(extension.id)?.has(tabId)
  }
  const urlTests: Record<string, (u: URL, raw: string, v: never) => boolean> = {
    hostContains: (u, _r, v: string) => `.${u.hostname}.`.includes(v),
    hostEquals: (u, _r, v: string) => u.hostname === v,
    hostPrefix: (u, _r, v: string) => u.hostname.startsWith(v),
    hostSuffix: (u, _r, v: string) => u.hostname.endsWith(v),
    pathContains: (u, _r, v: string) => u.pathname.includes(v),
    pathEquals: (u, _r, v: string) => u.pathname === v,
    pathPrefix: (u, _r, v: string) => u.pathname.startsWith(v),
    pathSuffix: (u, _r, v: string) => u.pathname.endsWith(v),
    queryContains: (u, _r, v: string) => u.search.slice(1).includes(v),
    queryEquals: (u, _r, v: string) => u.search.slice(1) === v,
    queryPrefix: (u, _r, v: string) => u.search.slice(1).startsWith(v),
    querySuffix: (u, _r, v: string) => u.search.slice(1).endsWith(v),
    urlContains: (_u, raw, v: string) => raw.includes(v),
    urlEquals: (_u, raw, v: string) => raw === v,
    urlPrefix: (_u, raw, v: string) => raw.startsWith(v),
    urlSuffix: (_u, raw, v: string) => raw.endsWith(v),
    urlMatches: (_u, raw, v: string) => new RegExp(v).test(raw),
    originAndPathMatches: (u, _r, v: string) => new RegExp(v).test(u.origin + u.pathname),
    schemes: (u, _r, v: string[]) => Array.isArray(v) && v.includes(u.protocol.slice(0, -1)),
    ports: (u, _r, v: (number | number[])[]) => {
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : 0))
      return Array.isArray(v) && v.some((p) => (Array.isArray(p) ? port >= p[0] && port <= p[1] : port === p))
    }
  }
  const pageMatches = async (wc: WebContents, condition: Json): Promise<boolean> => {
    const raw = wc.getURL().split('#')[0]
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return false
    }
    const filter = (condition.pageUrl ?? {}) as Json
    for (const [key, value] of Object.entries(filter)) {
      try {
        if (urlTests[key] && !urlTests[key](url, raw, value as never)) return false
      } catch {
        return false
      }
    }
    // OpenArc has no bookmarks.
    if (condition.isBookmarked === true) return false
    const selectors = Array.isArray(condition.css) ? condition.css.filter((s): s is string => typeof s === 'string') : []
    if (!selectors.length) return true
    try {
      return !!(await wc.executeJavaScriptInIsolatedWorld(997, [{ code: `(${JSON.stringify(selectors)}).every((s) => { try { return !!document.querySelector(s) } catch { return false } })` }]))
    } catch {
      return false
    }
  }
  const evaluate = async (wc: WebContents): Promise<void> => {
    if (wc.isDestroyed()) return
    for (const [extensionId, list] of Object.entries(rules.data)) {
      if (!list.length || !api.extension(extensionId)) continue
      let show = false
      for (const rule of list) {
        if (!rule.actions.some((a) => a.instanceType === 'declarativeContent.ShowAction' || a.instanceType === 'declarativeContent.ShowPageAction')) continue
        for (const condition of rule.conditions) if (!show && (await pageMatches(wc, condition))) show = true
      }
      if (wc.isDestroyed()) return
      const shown = declared.get(extensionId) ?? new Set<number>()
      declared.set(extensionId, shown)
      if (shown.has(wc.id) === show) continue
      if (show) shown.add(wc.id)
      else shown.delete(wc.id)
      for (const tell of actionWatchers) tell(extensionId)
    }
  }
  let anyRules = Object.values(rules.data).some((list) => list.length > 0)
  const watched = new WeakSet<WebContents>()
  const watchPage = (wc: WebContents): void => {
    if (watched.has(wc)) return
    watched.add(wc)
    const check = (): void => {
      if (anyRules) void evaluate(wc)
    }
    wc.on('did-navigate', check)
    wc.on('did-navigate-in-page', check)
    wc.on('dom-ready', check)
    wc.on('did-finish-load', check)
    wc.once('destroyed', () => {
      for (const shown of declared.values()) shown.delete(wc.id)
    })
  }
  api.internals.ctx.store.on('tab-added', watchPage)
  const pages = (): WebContents[] => tabs.allWebContents().filter((wc) => wc.session === ses && !wc.isDestroyed())
  for (const wc of pages()) watchPage(wc)
  const rulesChanged = (extensionId: string): void => {
    anyRules = Object.values(rules.data).some((list) => list.length > 0)
    rules.save()
    if (!rules.data[extensionId]?.length && declared.delete(extensionId)) for (const tell of actionWatchers) tell(extensionId)
    for (const wc of pages()) void evaluate(wc)
  }
  let ruleIds = 0
  api.handle('declarativeContent.addRules', ({ extension }, added: Json[] = []) => {
    const list = (rules.data[extension.id] ??= [])
    const made: Rule[] = []
    for (const rule of Array.isArray(added) ? added : []) {
      const id = typeof rule.id === 'string' ? rule.id : `_${ruleIds++}_`
      if (list.some((r) => r.id === id) || made.some((r) => r.id === id)) throw new Error(`Duplicate rule ID: ${id}`)
      made.push({ id, priority: typeof rule.priority === 'number' ? rule.priority : 100, ...(Array.isArray(rule.tags) ? { tags: rule.tags as string[] } : {}), conditions: (rule.conditions as Json[]) ?? [], actions: (rule.actions as Json[]) ?? [] })
    }
    list.push(...made)
    rulesChanged(extension.id)
    return made
  })
  api.handle('declarativeContent.getRules', ({ extension }, ids?: string[]) => (rules.data[extension.id] ?? []).filter((r) => !Array.isArray(ids) || ids.includes(r.id)))
  api.handle('declarativeContent.removeRules', ({ extension }, ids?: string[]) => {
    rules.data[extension.id] = Array.isArray(ids) ? (rules.data[extension.id] ?? []).filter((r) => !ids.includes(r.id)) : []
    rulesChanged(extension.id)
  })

  // -------------------------------------------------------------------------
  // commands: the extension's keyboard shortcuts
  // -------------------------------------------------------------------------

  interface Command {
    name: string
    description: string
    mods: string
    code: string
    shown: string
  }
  const CODES: Record<string, string> = { Comma: 'Comma', Period: 'Period', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Space: 'Space', Insert: 'Insert', Delete: 'Delete', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Tab: 'Tab', MediaNextTrack: 'MediaTrackNext', MediaPrevTrack: 'MediaTrackPrevious', MediaPlayPause: 'MediaPlayPause', MediaStop: 'MediaStop' }
  const GLYPHS: Record<string, string> = { Comma: ',', Period: '.', Up: '↑', Down: '↓', Left: '←', Right: '→', Space: 'Space', Tab: '⇥', Delete: '⌦', Home: '↖', End: '↘', PageUp: '⇞', PageDown: '⇟' }
  const parseKey = (spec: string): { mods: string; code: string; shown: string } | null => {
    const parts = spec.split('+').map((p) => p.trim())
    const key = parts.pop() ?? ''
    const mac = process.platform === 'darwin'
    const has = (name: string): boolean => parts.includes(name)
    // As in Chrome: "Ctrl" means ⌘ on a Mac, "MacCtrl" the Control key.
    const meta = has('Command') || (mac && has('Ctrl'))
    const ctrl = has('MacCtrl') || (!mac && has('Ctrl'))
    const alt = has('Alt')
    const shift = has('Shift')
    const code = /^[A-Z]$/.test(key) ? `Key${key}` : /^[0-9]$/.test(key) ? `Digit${key}` : /^F([1-9]|1[0-2])$/.test(key) ? key : CODES[key]
    if (!code) return null
    if (!meta && !ctrl && !alt && !key.startsWith('Media')) return null
    return { mods: `${meta ? 'M' : ''}${ctrl ? 'C' : ''}${alt ? 'A' : ''}${shift ? 'S' : ''}`, code, shown: `${ctrl ? '⌃' : ''}${alt ? '⌥' : ''}${shift ? '⇧' : ''}${meta ? '⌘' : ''}${GLYPHS[key] ?? key}` }
  }
  const commandsOf = new Map<string, Command[]>()
  const overrides = api.file<Record<string, Record<string, string>>>('extension-shortcuts.json', {})
  api.onForget(id => {
    if (!overrides.data[id]) return
    delete overrides.data[id]
    overrides.save()
  })
  const loadCommands = (extension: Electron.Extension): void => {
    const declaredCommands = (manifestOf(extension).commands ?? {}) as Record<string, { description?: string; suggested_key?: string | Record<string, string> }>
    const list: Command[] = []
    const entries = Object.entries(declaredCommands)
    const press = Number(manifestOf(extension).manifest_version) >= 3 ? (manifestOf(extension).action ? '_execute_action' : '') : manifestOf(extension).browser_action ? '_execute_browser_action' : ''
    if (press && !entries.some(([name]) => name === press)) entries.unshift([press, {}])
    const keys = overrides.data[extension.id] ?? {}
    for (const [name, details] of entries) {
      const suggested = typeof details?.suggested_key === 'string' ? details.suggested_key : (details?.suggested_key?.[process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'] ?? details?.suggested_key?.default)
      const spec = Object.hasOwn(keys, name) ? keys[name] : suggested
      const parsed = spec && typeof spec === 'string' ? parseKey(spec) : null
      const matches = (c: Command): boolean => c.code === parsed?.code && c.mods === parsed.mods
      const taken = parsed && (list.some(matches) || [...commandsOf.entries()].some(([id, others]) => id !== extension.id && others.some(matches)))
      list.push({ name, description: details?.description ?? '', ...(parsed && !taken ? parsed : { mods: '', code: '', shown: '' }) })
    }
    if (list.length) commandsOf.set(extension.id, list)
    else commandsOf.delete(extension.id)
  }
  for (const extension of ses.extensions.getAllExtensions()) loadCommands(extension)
  ses.extensions.on('extension-loaded', (_e, extension) => loadCommands(extension))
  ses.extensions.on('extension-unloaded', (_e, extension) => void commandsOf.delete(extension.id))
  const commandInfo = (id: string) => (commandsOf.get(id) ?? []).map(c => ({ name: c.name, description: c.description, shortcut: c.shown }))
  api.handle('commands.getAll', ({ extension }) => commandInfo(extension.id))
  const setShortcut = (id: string, name: string, input: Input | null): void => {
    const extension = api.extension(id)
    if (!extension || !commandsOf.get(id)?.some(c => c.name === name)) throw new Error('This command is no longer available.')
    let spec = ''
    if (input) {
      const key = /^(Key[A-Z]|Digit[0-9]|F[0-9]+)$/.test(input.code) ? input.code.replace(/^(Key|Digit)/, '') : Object.keys(CODES).find(k => CODES[k] === input.code)
      spec = [input.meta && 'Command', input.control && 'MacCtrl', input.shift && 'Shift', input.alt && 'Alt', key].filter(Boolean).join('+')
      const parsed = key && parseKey(spec)
      if (!parsed) throw new Error('Use a key with Command, Control or Option.')
      for (const [other, list] of commandsOf) {
        if (list.some(c => (other !== id || c.name !== name) && c.mods === parsed.mods && c.code === parsed.code)) throw new Error('Another extension command already uses this shortcut.')
      }
    }
    overrides.data[id] = { ...overrides.data[id], [name]: spec }
    overrides.save()
    loadCommands(extension)
  }
  api.track(extensionShortcuts, (wc: WebContents, input: Input, mods: string): boolean => {
    const win = windows.forContents(wc)
    const page = activeContents(win)
    if (!win || !page) return false
    for (const [extensionId, list] of commandsOf) {
      const command = list.find((c) => c.code && c.code === input.code && c.mods === mods)
      const extension = command && api.extension(extensionId)
      if (!command || !extension) continue
      if (input.isAutoRepeat) return true
      if (/^_execute_(action|browser_action|page_action)$/.test(command.name)) {
        if (!shownFor(extension, page.id)) continue
        lib.activateClick({ extensionId, tabId: page.id, ...popupAnchor(win) })
      } else {
        noteUserGesture(ses, extension.id)
        noteInvoked(extensionId, page)
        api.send(extensionId, 'commands.onCommand', command.name, tabsApi.detailsFor(page, extension))
      }
      return true
    }
    return false
  })

  // -------------------------------------------------------------------------
  // contextMenus
  // -------------------------------------------------------------------------

  const NO_ITEM = (id: unknown): Error => new Error(`Cannot find menu item with id ${id}`)
  const kept = api.file<Record<string, MenuEntry[]>>('extension-context-menus.json', {})
  /** Chrome keeps the items of an extension whose background is a worker or an event page; a persistent page makes its own each time it starts. */
  const menus = new Map<string, MenuEntry[]>(Object.entries(kept.data))
  const saveMenus = (): void => {
    kept.data = Object.fromEntries([...menus].filter(([id, list]) => list.length && (!api.extension(id) || isLazy(api.extension(id)!))))
    kept.save()
  }
  const same = (a: unknown, b: unknown): boolean => String(a) === String(b)
  const itemsOf = (extension: Electron.Extension): MenuEntry[] => {
    let list = menus.get(extension.id)
    if (!list) menus.set(extension.id, (list = []))
    return list
  }
  ses.extensions.on('extension-loaded', (_e, extension) => {
    if (!isLazy(extension)) menus.delete(extension.id)
  })
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    if (!isLazy(extension)) menus.delete(extension.id)
  })
  const MENU_FIELDS = ['type', 'title', 'checked', 'contexts', 'visible', 'enabled', 'documentUrlPatterns', 'targetUrlPatterns'] as const
  const withDescendants = (list: MenuEntry[], id: unknown): MenuEntry[] => {
    const out = list.filter((item) => same(item.id, id))
    for (let i = 0; i < out.length; i++) out.push(...list.filter((item) => item.parentId !== undefined && same(item.parentId, out[i].id) && !out.includes(item)))
    return out
  }
  /** Of neighbouring radio items exactly one is checked. */
  const settleRadios = (list: MenuEntry[]): void => {
    const parents = new Set(list.map((item) => String(item.parentId ?? '')))
    for (const parent of parents) {
      let group: MenuEntry[] = []
      const close = (): void => {
        if (group.length) {
          const on = group.find((item) => item.checked) ?? group[0]
          for (const item of group) item.checked = item === on
        }
        group = []
      }
      for (const item of list.filter((i) => String(i.parentId ?? '') === parent)) {
        if (item.type === 'radio') group.push(item)
        else close()
      }
      close()
    }
  }
  api.handle('contextMenus.create', ({ extension }, props: Json & { generatedId?: boolean } = {}) => {
    const list = itemsOf(extension)
    if (props.generatedId && isLazy(extension)) throw new Error('Extensions using event pages or Service Workers must pass an id parameter to chrome.contextMenus.create')
    const id = props.generatedId ? Number(props.id) : (props.id as string | number)
    if (list.some((item) => same(item.id, id))) throw new Error(`Cannot create item with duplicate id ${id}`)
    const type = (props.type as MenuEntry['type']) ?? 'normal'
    if (type !== 'separator' && !props.title) throw new Error('All menu items except for separators must have a title')
    const entry: MenuEntry = { id, type }
    if (props.parentId !== undefined && props.parentId !== null) {
      const parent = list.find((item) => same(item.id, props.parentId))
      if (!parent) throw NO_ITEM(props.parentId)
      if (parent.type !== 'normal') throw new Error('Parent items must have type "normal"')
      entry.parentId = parent.id
    }
    for (const key of MENU_FIELDS) if (props[key] !== undefined && props[key] !== null) (entry as unknown as Json)[key] = props[key]
    entry.type = type
    list.push(entry)
    settleRadios(list)
    saveMenus()
  })
  api.handle('contextMenus.update', ({ extension }, id: string | number, props: Json = {}) => {
    const list = itemsOf(extension)
    const entry = list.find((item) => same(item.id, id))
    if (!entry) throw NO_ITEM(id)
    if (props.parentId !== undefined && props.parentId !== null) {
      const parent = list.find((item) => same(item.id, props.parentId))
      if (!parent) throw NO_ITEM(props.parentId)
      if (withDescendants(list, id).includes(parent)) throw new Error('Cannot set an item to be a child of itself or one of its descendants')
      if (parent.type !== 'normal') throw new Error('Parent items must have type "normal"')
      entry.parentId = parent.id
      // A moved item goes to the end of its new parent's children.
      list.splice(list.indexOf(entry), 1)
      list.push(entry)
    }
    for (const key of MENU_FIELDS) if (props[key] !== undefined && props[key] !== null) (entry as unknown as Json)[key] = props[key]
    if (entry.type === 'radio' && props.checked === true) for (const other of list) if (other !== entry && other.type === 'radio' && String(other.parentId ?? '') === String(entry.parentId ?? '')) other.checked = false
    settleRadios(list)
    saveMenus()
  })
  api.handle('contextMenus.remove', ({ extension }, id: string | number) => {
    const list = itemsOf(extension)
    const gone = withDescendants(list, id)
    if (!gone.length) throw NO_ITEM(id)
    menus.set(extension.id, list.filter((item) => !gone.includes(item)))
    saveMenus()
    return gone.map((item) => item.id)
  })
  api.handle('contextMenus.removeAll', ({ extension }) => {
    menus.delete(extension.id)
    saveMenus()
  })
  api.onForget((id) => {
    menus.delete(id)
    saveMenus()
    delete rules.data[id]
    rules.save()
    delete behaviors.data[id]
    behaviors.save()
  })

  interface Where {
    contexts: Set<string>
    linkUrl?: string
    srcUrl?: string
    documentUrl?: string
  }
  const whereOf = (params: ContextMenuParams): Where => {
    const contexts = new Set<string>()
    if (params.selectionText) contexts.add('selection')
    if (params.linkURL) contexts.add('link')
    if (params.isEditable) contexts.add('editable')
    const media = ['image', 'video', 'audio'].includes(params.mediaType)
    if (media) contexts.add(params.mediaType)
    // "page" is for a click on nothing in particular, "frame" for any click in a subframe.
    if (!contexts.size) contexts.add('page')
    if (params.frameURL) contexts.add('frame')
    return { contexts, linkUrl: params.linkURL, srcUrl: params.srcURL, documentUrl: params.frameURL || params.pageURL }
  }
  const applies = (item: MenuEntry, list: MenuEntry[], where: Where): boolean => {
    if (item.visible === false) return false
    const parent = item.parentId !== undefined ? list.find((p) => same(p.id, item.parentId)) : undefined
    const contexts = item.contexts ?? parent?.contexts ?? ['page']
    // Target patterns test the link for "link" and the source for media. The other contexts ignore them.
    const targeted = (c: string): boolean => {
      const url = c === 'link' ? where.linkUrl : ['image', 'video', 'audio'].includes(c) ? where.srcUrl : undefined
      return url === undefined || !item.targetUrlPatterns?.length || matchesAny(item.targetUrlPatterns, url)
    }
    if (!contexts.some((c) => (c === 'all' ? !where.contexts.has('launcher') : where.contexts.has(c) && targeted(c)))) return false
    if (item.documentUrlPatterns?.length && where.documentUrl && !matchesAny(item.documentUrlPatterns, where.documentUrl)) return false
    return true
  }
  const label = (title: string, selection?: string): string => {
    const text = (selection ?? '').trim()
    const short = text.length > 50 ? `${text.slice(0, 50)}…` : text
    return (text ? title.split('%s').join(short) : title).replace(/&/g, '&&')
  }
  const clicked = (extension: Electron.Extension, item: MenuEntry, list: MenuEntry[], wc: WebContents, params?: ContextMenuParams): void => {
    noteUserGesture(ses, extension.id)
    noteInvoked(extension.id, wc)
    const info: Json = { menuItemId: item.id, editable: !!params?.isEditable, frameId: frameIdOf(params?.frame) }
    if (item.parentId !== undefined) info.parentMenuItemId = item.parentId
    if (item.type === 'checkbox' || item.type === 'radio') {
      info.wasChecked = !!item.checked
      if (item.type === 'checkbox') item.checked = !item.checked
      else for (const other of list) if (other.type === 'radio' && String(other.parentId ?? '') === String(item.parentId ?? '')) other.checked = other === item
      settleRadios(list)
      info.checked = !!item.checked
      saveMenus()
    }
    if (params) {
      if (['image', 'video', 'audio'].includes(params.mediaType)) info.mediaType = params.mediaType
      if (params.linkURL) info.linkUrl = params.linkURL
      if (params.srcURL) info.srcUrl = params.srcURL
      if (params.pageURL) info.pageUrl = params.pageURL
      if (params.frameURL) info.frameUrl = params.frameURL
      if (params.selectionText) info.selectionText = params.selectionText
    }
    api.send(extension.id, 'contextMenus.onClicked', info, wc.isDestroyed() ? undefined : tabsApi.detailsFor(wc, extension))
  }
  const build = (extension: Electron.Extension, where: Where, wc: WebContents, params?: ContextMenuParams, limit = Infinity): MenuItem[] => {
    const list = menus.get(extension.id) ?? []
    const template = (item: MenuEntry): MenuItemConstructorOptions => {
      const children = list.filter((child) => child.parentId !== undefined && same(child.parentId, item.id) && applies(child, list, where))
      if (item.type === 'separator') return { type: 'separator' }
      return {
        label: label(item.title ?? '', params?.selectionText),
        enabled: item.enabled !== false,
        ...(children.length ? { submenu: children.map(template) } : { type: item.type, checked: item.type === 'normal' ? undefined : !!item.checked, click: () => clicked(extension, item, list, wc, params) })
      }
    }
    const top = list.filter((item) => item.parentId === undefined && applies(item, list, where)).slice(0, limit)
    if (!top.length) return []
    const icon = extensionIcon(extension, 16)
    // As in Chrome: one item stands on its own, several go under the extension's name.
    if (top.length === 1 && top[0].type !== 'separator' && limit === Infinity) return [new MenuItem({ ...template(top[0]), icon })]
    if (limit !== Infinity) return top.map((item) => new MenuItem(template(item)))
    return [new MenuItem({ label: extension.name.replace(/&/g, '&&'), icon, submenu: top.map(template) })]
  }
  const library = api.library as unknown as { getContextMenuItems(wc: WebContents, params: ContextMenuParams): MenuItem[] }
  library.getContextMenuItems = (wc, params) => {
    if (wc.session !== ses) return []
    const where = whereOf(params)
    return ses.extensions
      .getAllExtensions()
      .filter((extension) => menus.get(extension.id)?.length)
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((extension) => build(extension, where, wc, params))
  }
  // The menu of the button itself.
  ;(api.internals.ctx.store as unknown as { buildMenuItems(extensionId: string, menuType: string): MenuItem[] }).buildMenuItems = (extensionId, menuType) => {
    const extension = api.extension(extensionId)
    const wc = api.internals.ctx.store.getActiveTabOfCurrentWindow()
    if (!extension || !wc) return []
    return build(extension, { contexts: new Set([menuType, 'action']) }, wc, undefined, 6)
  }

  // -------------------------------------------------------------------------
  // notifications
  // -------------------------------------------------------------------------

  interface Shown {
    options: Json
    notification?: Notification
    loading?: AbortController
  }
  const canNotify = (id: string): boolean => {
    const extension = !api.disposed && api.extension(id)
    return !!extension && api.has(extension, 'notifications')
  }
  const handleNote: ExtApi['handle'] = (name, handler) => api.handle(name, (event, ...args) => {
    if (!canNotify(event.extension.id)) throw new Error('Missing notifications permission')
    return handler(event, ...args)
  })
  const dismissNote = (shown: Shown): void => {
    shown.loading?.abort()
    shown.loading = undefined
    const notification = shown.notification
    shown.notification = undefined
    notification?.removeAllListeners()
    notification?.close()
  }
  const notes = new Map<string, Map<string, Shown>>()
  const notesOf = (extension: Electron.Extension): Map<string, Shown> => {
    let own = notes.get(extension.id)
    if (!own) notes.set(extension.id, (own = new Map()))
    return own
  }
  const clearNotes = (id: string): void => {
    const own = notes.get(id)
    if (!own) return
    notes.delete(id)
    for (const shown of own.values()) dismissNote(shown)
    own.clear()
  }
  api.onAccessChanged(id => {
    for (const key of notes.keys()) if ((!id || key === id) && !canNotify(key)) clearNotes(key)
  })
  api.onDispose(() => { for (const id of notes.keys()) clearNotes(id) })
  api.onForget(clearNotes)
  ses.extensions.on('extension-unloaded', (_e, extension) => clearNotes(extension.id))
  // A notification must never buffer an unbounded remote response in the browser process.
  const remoteNoteIcon = async (url: string, signal: AbortSignal): Promise<NativeImage | undefined> => {
    const maxBytes = 2 * 1024 * 1024
    const response = await ses.fetch(url, { signal })
    const reader = response.body?.getReader()
    if (!reader) return
    const stop = () => { void reader.cancel().catch(() => {}) }
    if (!response.ok || signal.aborted || Number(response.headers.get('Content-Length')) > maxBytes) {
      stop()
      return
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      const chunks: Uint8Array[] = []
      let size = 0
      while (!signal.aborted) {
        const { value, done } = await reader.read()
        if (signal.aborted) return
        if (done) return size ? nativeImage.createFromBuffer(Buffer.concat(chunks, size)) : undefined
        size += value.length
        if (size > maxBytes) {
          stop()
          return
        }
        if (value.length) chunks.push(value)
      }
    } finally {
      signal.removeEventListener('abort', stop)
      reader.releaseLock()
    }
  }
  const noteIcon = async (extension: Electron.Extension, url: string, signal: AbortSignal): Promise<NativeImage | undefined> => {
    try {
      if (url.startsWith('data:')) return nativeImage.createFromDataURL(url)
      const file = extensionFile(extension, url)
      if (file) return nativeImage.createFromPath(file)
      if (/^https?:/i.test(url)) {
        return await remoteNoteIcon(url, AbortSignal.any([signal, AbortSignal.timeout(10000)]))
      }
    } catch {
      // Shown without its icon.
    }
    return undefined
  }
  const body = (options: Json): string => {
    const lines = [String(options.message ?? '')]
    if (options.type === 'list' && Array.isArray(options.items)) lines.push(...(options.items as { title?: string; message?: string }[]).map((item) => `${item.title ?? ''} ${item.message ?? ''}`.trim()))
    if (options.type === 'progress' && typeof options.progress === 'number') lines.push(`${Math.round(options.progress)}%`)
    if (typeof options.contextMessage === 'string' && options.contextMessage) lines.push(options.contextMessage)
    return lines.filter(Boolean).join('\n')
  }
  const present = async (extension: Electron.Extension, id: string, options: Json, update = false): Promise<void> => {
    if (!options.type || typeof options.iconUrl !== 'string' || !options.iconUrl || typeof options.title !== 'string' || typeof options.message !== 'string') {
      throw new Error('Some of the required properties are missing: type, iconUrl, title and message.')
    }
    if (options.buttons !== undefined && (!Array.isArray(options.buttons) || options.buttons.some(button => typeof button?.title !== 'string'))) throw new Error('Invalid notification buttons')
    if (options.items !== undefined && (!Array.isArray(options.items) || options.items.some(item => typeof item?.title !== 'string' || typeof item?.message !== 'string'))) throw new Error('Invalid notification items')
    const own = notesOf(extension)
    const previous = own.get(id)
    // A repeated create replaces the ID. An update keeps the visible notification dismissible during the icon fetch.
    if (previous && !update) dismissNote(previous)
    const shown: Shown = update && previous ? previous : { options }
    shown.loading?.abort()
    shown.options = options
    const loading = new AbortController()
    shown.loading = loading
    own.set(id, shown)
    const icon = await noteIcon(extension, options.iconUrl, loading.signal)
    if (own.get(id) !== shown || shown.loading !== loading) return
    shown.loading = undefined
    if (!canNotify(extension.id)) return clearNotes(extension.id)
    try {
      dismissNote(shown)
      const buttons = Array.isArray(options.buttons) ? options.buttons : []
      const notification = new Notification({
        title: options.title,
        subtitle: extension.name,
        body: body(options),
        silent: !!options.silent,
        icon: icon && !icon.isEmpty() ? icon : undefined,
        timeoutType: options.requireInteraction ? 'never' : 'default',
        actions: buttons.map(button => ({ type: 'button' as const, text: button.title }))
      })
      shown.notification = notification
      const current = (): boolean => own.get(id) === shown && shown.notification === notification
      const finish = (user: boolean): boolean => {
        notification.removeAllListeners()
        if (!current()) return false
        shown.notification = undefined
        // A failure or timeout belongs to the old native alert. Only a user dismissal cancels its pending update.
        if (shown.loading && !user) return false
        own.delete(id)
        shown.loading?.abort()
        return true
      }
      notification.on('click', () => {
        if (!current() || !canNotify(extension.id)) return
        noteUserGesture(ses, extension.id)
        api.send(extension.id, 'notifications.onClicked', id)
      })
      notification.on('action', (event, index) => {
        if (!current() || !canNotify(extension.id)) return
        noteUserGesture(ses, extension.id)
        api.send(extension.id, 'notifications.onButtonClicked', id, event.actionIndex ?? index)
      })
      notification.once('failed', () => { finish(false) })
      notification.once('close', ({ reason }) => {
        const user = reason === undefined || reason === 'userCanceled'
        if (finish(user) && canNotify(extension.id)) api.send(extension.id, 'notifications.onClosed', id, user)
      })
      notification.show()
    } catch (error) {
      own.delete(id)
      dismissNote(shown)
      throw error
    }
  }
  handleNote('notifications.create', async ({ extension }, first: unknown, second?: unknown) => {
    const [given, options] = typeof first === 'string' ? [first, second as Json] : ['', first as Json]
    const id = given || randomUUID()
    await present(extension, id, { ...options })
    return id
  })
  handleNote('notifications.update', async ({ extension }, id: string, options: Json = {}) => {
    const shown = notesOf(extension).get(id)
    if (!shown) return false
    await present(extension, id, { ...shown.options, ...options }, true)
    return true
  })
  handleNote('notifications.clear', ({ extension }, id: string) => {
    const own = notesOf(extension)
    const shown = own.get(id)
    if (!shown) return false
    own.delete(id)
    dismissNote(shown)
    return true
  })
  handleNote('notifications.getAll', ({ extension }) => Object.fromEntries([...notesOf(extension).keys()].map((id) => [id, true])))
  handleNote('notifications.getPermissionLevel', () => (Notification.isSupported() ? 'granted' : 'denied'))

  // -------------------------------------------------------------------------
  // sidePanel
  // -------------------------------------------------------------------------

  // Arc has no side panel, so OpenArc's window has no place for one: an extension's panel opens as a window of its own
  // at the right edge of the browser window. Without it an extension whose whole interface is a side panel can't be used.
  const behaviors = api.file<Record<string, { openPanelOnActionClick: boolean }>>('extension-side-panels.json', {})
  api.onForget(id => {
    if (!behaviors.data[id]) return
    delete behaviors.data[id]
    behaviors.save()
  })
  // Sleep replaces the numeric id on wake. An Archive restore can reuse the sidebar key with a new Tab.
  interface PanelState {
    global: PanelOptions
    tabs: WeakMap<ReturnType<TabsApi['tab']>, PanelOptions>
  }
  const panels = new Map<string, PanelState>()
  let watchingPanelTabs = false
  const watchPanelTabs = (): void => {
    if (watchingPanelTabs) return
    watchingPanelTabs = true
    api.onDispose(store.onChange(patch => {
      for (const key in patch?.entries.tabs) {
        const tab = store.state.tabs[key]
        if (!tab) continue
        // A closed pin or favorite stays in the store, as does a tab moved into another profile.
        const bookmark = tab.windowScope === null && tab.location !== 'today' && !tab.live && !tab.crashed && !tab.asleep
        const privateTab = tab.windowScope !== null && store.state.windows[tab.windowScope]?.kind === 'incognito'
        if (tab.profileId === api.profileId && !bookmark && !privateTab) continue
        for (const panel of panels.values()) panel.tabs.delete(tab)
      }
    }))
  }
  const panelState = (extension: Electron.Extension): PanelState => {
    let state = panels.get(extension.id)
    if (!state) {
      const path = (manifestOf(extension).side_panel as { default_path?: string } | undefined)?.default_path
      panels.set(extension.id, (state = { global: { enabled: true, ...(path ? { path } : {}) }, tabs: new WeakMap() }))
    }
    return state
  }
  const panelOptions = (extension: Electron.Extension, tabId: number | undefined): PanelOptions & { tabId?: number } => {
    const state = panelState(extension)
    if (typeof tabId === 'number') {
      try {
        const own = state.tabs.get(tabsApi.tab(tabId))
        if (own) return { ...state.global, ...own, tabId }
      } catch {
        // A lookup after the tab closed falls back to the extension's default.
      }
    }
    return { ...state.global }
  }
  ses.extensions.on('extension-unloaded', (_e, extension) => {
    panels.delete(extension.id)
    for (const [key, win] of panelWindows) if (key.startsWith(`${extension.id}:`) && !win.isDestroyed()) win.destroy()
  })
  const panelWindows = new Map<string, BrowserWindow>()
  const PANEL_WIDTH = 400
  const openPanel = (extension: Electron.Extension, win: BrowserWindowController, tabId: number | undefined): void => {
    const options = panelOptions(extension, tabId)
    if (!options.path || !extensionFile(extension, options.path)) throw new Error('The side panel must be a page in this extension.')
    const url = new URL(options.path, extension.url).href
    const load = (target: BrowserWindow): void => {
      target.webContents.loadURL(url).catch((error: Error) => {
        if (target.isDestroyed() || error.message.includes('ERR_ABORTED')) return
        console.warn('Could not load extension panel', error.message)
        target.destroy()
      })
    }
    const key = `${extension.id}:${win.win.id}`
    let panel = panelWindows.get(key)
    if (panel && !panel.isDestroyed()) {
      if (panel.webContents.getURL() !== url) load(panel)
      panel.show()
      return
    }
    const outer = win.win.getBounds()
    panel = new BrowserWindow({
      parent: win.win as BrowserWindow,
      x: outer.x + outer.width - PANEL_WIDTH - 10,
      y: outer.y + 40,
      width: PANEL_WIDTH,
      height: Math.max(320, outer.height - 50),
      minWidth: 320,
      title: extension.name,
      show: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true }
    })
    panelWindows.set(key, panel)
    const info = { windowId: win.win.id, ...(typeof options.tabId === 'number' ? { tabId: options.tabId } : {}), path: options.path }
    panel.on('page-title-updated', (event) => event.preventDefault())
    panel.once('closed', () => {
      if (panelWindows.get(key) === panel) panelWindows.delete(key)
      api.send(extension.id, 'sidePanel.onClosed', info)
    })
    panel.once('ready-to-show', () => { if (!panel!.isDestroyed()) panel!.show() })
    panel.webContents.setWindowOpenHandler(({ url: target }) => {
      win.newTab({ url: target })
      return { action: 'deny' }
    })
    load(panel)
    api.send(extension.id, 'sidePanel.onOpened', info)
  }
  api.handle('sidePanel.getOptions', ({ extension }, details: { tabId?: number } = {}) => panelOptions(extension, details?.tabId))
  api.handle('sidePanel.setOptions', ({ extension }, options: PanelOptions & { tabId?: number } = {}) => {
    const state = panelState(extension)
    const { tabId, ...rest } = options
    const patch: PanelOptions = {}
    if (typeof rest.path === 'string') {
      if (!extensionFile(extension, rest.path)) throw new Error('The side panel must be a page in this extension.')
      patch.path = rest.path
    }
    if (typeof rest.enabled === 'boolean') patch.enabled = rest.enabled
    if (typeof tabId === 'number') {
      const tab = tabsApi.tab(tabId)
      watchPanelTabs()
      state.tabs.set(tab, { ...state.tabs.get(tab), ...patch })
    } else Object.assign(state.global, patch)
    if (patch.enabled === false) {
      for (const [key, panel] of panelWindows) if (key.startsWith(`${extension.id}:`) && !panel.isDestroyed() && typeof tabId !== 'number') panel.close()
    }
  })
  api.handle('sidePanel.getPanelBehavior', ({ extension }) => ({ openPanelOnActionClick: !!behaviors.data[extension.id]?.openPanelOnActionClick }))
  api.handle('sidePanel.setPanelBehavior', ({ extension }, behavior: { openPanelOnActionClick?: boolean } = {}) => {
    if (typeof behavior.openPanelOnActionClick !== 'boolean') return
    behaviors.data[extension.id] = { openPanelOnActionClick: behavior.openPanelOnActionClick }
    behaviors.save()
  })
  const panelTarget = (options: { tabId?: number; windowId?: number }): { win: BrowserWindowController; tabId?: number } => {
    if (typeof options?.tabId !== 'number' && typeof options?.windowId !== 'number') throw new Error('At least one of `tabId` and `windowId` must be provided')
    const win = typeof options.tabId === 'number' ? windows.forTab(tabsApi.tab(options.tabId).id) : windows.byId(options.windowId!)
    if (!win || win.kind === 'incognito' || win.state.profileId !== api.profileId) throw new Error(typeof options.tabId === 'number' ? `No tab with id: ${options.tabId}.` : `No window with id: ${options.windowId}.`)
    return { win, tabId: options.tabId }
  }
  api.handle('sidePanel.open', ({ extension }, options: { tabId?: number; windowId?: number } = {}) => {
    if (!duringUserGesture(ses, extension.id)) throw new Error('`sidePanel.open()` may only be called in response to a user gesture.')
    const { win, tabId } = panelTarget(options)
    const panel = panelOptions(extension, tabId)
    if (!panel.path || panel.enabled === false) throw new Error(typeof tabId === 'number' ? `No active side panel for tabId: ${tabId}` : `No active side panel for windowId: ${options.windowId}`)
    openPanel(extension, win, tabId)
  })
  api.handle('sidePanel.close', ({ extension }, options: { tabId?: number; windowId?: number } = {}) => {
    const { win } = panelTarget(options)
    const panel = panelWindows.get(`${extension.id}:${win.win.id}`)
    if (!panel || panel.isDestroyed()) throw new Error('No active side panel to close.')
    panel.close()
  })
  api.handle('sidePanel.getLayout', () => ({ side: 'right' }))

  // What a context of an extension is told as it starts: what kind of page it is, and which of the manifest's optional
  // permissions the user has granted (chrome.bookmarks is not there for an extension that lists it as optional until then).
  // …and its manifest's permissions and content scripts as published, where OpenArc loaded them differently (extensionAccess.ts).
  const toldTo = (extensionId: string): Json => {
    const extension = api.extension(extensionId)
    if (!extension) return {}
    const published = declaredPermissions(extension).published
    return { granted: api.granted(extension), ...(published ? { published } : {}) }
  }
  const told = new WeakSet<object>()
  ses.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
    if (runningStatus === 'stopped' || runningStatus === 'stopping') return
    const worker = ses.serviceWorkers.getWorkerFromVersionID(versionId)
    if (!worker || told.has(worker)) return
    told.add(worker)
    if (!worker.scope?.startsWith('chrome-extension://')) {
      worker.ipc.on('openarc-extension-context', (event) => {
        event.returnValue = null
      })
      return
    }
    worker.ipc.on('openarc-extension-context', (event) => {
      let answer: Json = {}
      try {
        answer = toldTo(new URL(worker.scope).host)
      } catch {
        // The extension is gone.
      }
      event.returnValue = answer
    })
  })
  api.onDispose(() => contextKinds.delete(ses))
  contextKinds.set(ses, (event, extensionId) => ({ ...kindOf(event, extensionId), ...toldTo(extensionId) }))
  const kindOf = (event: Electron.IpcMainEvent, extensionId: string): Json => {
    const wc = event.sender
    if (event.senderFrame?.parent) return { kind: 'frame' }
    const extension = api.extension(extensionId)
    const type = wc.getType()
    if (type === 'backgroundPage') return { kind: 'background', windowId: -1 }
    // Chromium makes an offscreen document itself: the one page of an extension that no window of OpenArc's holds.
    if (type === 'remote' && extension && api.has(extension, 'offscreen')) return { kind: 'offscreen' }
    const tab = extension && tabsApi.detailsFor(wc, extension)
    if (tab) return { kind: 'tab', tabId: tab.id, windowId: tab.windowId }
    if (lib.popup && !lib.popup.isDestroyed() && lib.popup.browserWindow && !lib.popup.browserWindow.isDestroyed() && lib.popup.browserWindow.webContents === wc) return { kind: 'popup' }
    for (const panel of panelWindows.values()) if (!panel.isDestroyed() && panel.webContents === wc) return { kind: 'side_panel' }
    return { kind: 'other' }
  }

  return {
    surfaceOf: (wc) => {
      if (lib.popup && !lib.popup.isDestroyed() && lib.popup.browserWindow && !lib.popup.browserWindow.isDestroyed() && lib.popup.browserWindow.webContents === wc) return 'POPUP'
      for (const panel of panelWindows.values()) if (!panel.isDestroyed() && panel.webContents === wc) return 'SIDE_PANEL'
      return undefined
    },
    showing: (extensionId) =>
      (!!lib.popup && !lib.popup.isDestroyed() && lib.popup.extensionId === extensionId) || [...panelWindows].some(([key, win]) => key.startsWith(`${extensionId}:`) && !win.isDestroyed()),
    actionFor: (extensionId, tabId) => {
      const extension = api.extension(extensionId)
      if (!extension) return { title: '', badge: '', badgeColor: null, badgeTextColor: null, enabled: true, iconVersion: 0 }
      return {
        title: read(extension, tabId, 'title') ?? extension.name,
        badge: read(extension, tabId, 'text') ?? '',
        badgeColor: read(extension, tabId, 'color') ?? null,
        badgeTextColor: read(extension, tabId, 'textColor') ?? null,
        enabled: shownFor(extension, tabId),
        iconVersion: read(extension, tabId, 'iconModified') ?? 0
      }
    },
    commands: () => Object.fromEntries([...commandsOf.keys()].map(id => [id, commandInfo(id)])),
    setShortcut,
    onActionChanged: (callback) => void actionWatchers.push(callback)
  }
}
