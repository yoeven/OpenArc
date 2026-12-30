import { app, ipcMain, Menu, type Session, type WebContents } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TRANSLATE_LANGUAGES, translateCode, translateLanguageName, type TabTranslate } from '@shared/translate'
import { overrideListeners, sessionOverrides } from './browserSettings'
import { nativeWindows } from './nativeWindows'
import { store } from './store'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

/**
 * Page translation with Google Translate, driven the way Chromium drives it.
 *
 * Chromium fetches Google's translate element (`translate_a/element.js`, in "library" mode) and runs it with its own
 * small driver (`cr.googleTranslate`, vendored unchanged as src/main/vendor/chromium-translate.js) in an isolated
 * world of the page whose origin is translate.googleapis.com. OpenArc does the same, without Chrome's API key: the
 * element works without one. The page half is src/preload/translate.ts.
 *
 * What a page is written in is decided on this Mac (the page's own `lang` plus NLLanguageRecognizer over a sample of
 * its text, native/windows.m); nothing goes to Google until a page is translated. Whether to offer follows Chrome:
 * not for a language the user reads, a site or language they said never to, or a page that asks not to be translated.
 */

interface PageInfo {
  htmlLang: string
  metaLang: string
  noTranslate: boolean
  sample: string
}
interface Page {
  tabId: string
  /** Google code of the page's language; '' when it could not be told. */
  source: string
  noTranslate: boolean
  host: string
}
interface RunResult {
  ok: boolean
  /** What the element took the page to be in, when it was asked to find out. */
  detected?: string
  /** Chromium's TranslateErrors value. */
  code?: number
}

/** Chromium's TranslateErrors, in a few words for the toast. */
const ERRORS: Record<number, string> = { 1: 'network', 2: 'could not start', 4: 'unsupported language', 6: 'translation failed', 7: 'timed out', 8: 'script error', 9: 'script error', 10: 'could not load' }

/** A translation toast, on the tab's window while the tab is the one showing. */
function toast(tabId: string, message: string): void {
  const win = windows.forTab(tabId)
  if (win && (win.focusedTabId() === tabId || win.activeTabId() === tabId)) win.toast(message)
}

/** The last "Use Original": ⌘Z translates the page again while nothing else undoable has happened since (Arc's toast offers it). */
let reverted: { tabId: string; wcId: number; generation: number; target: string; checkpoints: number } | null = null

/** ⌘Z after "Translated back to …": true when it was used up translating the page again. */
export function undoRevert(tabId: string | null | undefined): boolean {
  const last = reverted
  if (!last || last.tabId !== tabId || last.checkpoints !== store.checkpoints) return false
  reverted = null
  const wc = tabs.view(last.tabId)?.webContents
  if (!wc || wc.isDestroyed() || wc.id !== last.wcId || (generations.get(wc.id) ?? 0) !== last.generation) return false
  void translatePage(last.tabId, last.target)
  return true
}

const pages = new Map<number, Page>()
/** A page reached from a translated one is translated too when it is in the same language, as in Chrome. */
const followOn = new Map<number, { source: string; target: string }>()
/** Invalidates both pending script fetches and replies from a superseded translation. */
const generations = new Map<number, number>()
const waiting = new Map<number, { id: number; resolve: (result: RunResult) => void }>()
let requests = 0
function abandon(wcId: number): number {
  if (reverted?.wcId === wcId) reverted = null
  const generation = (generations.get(wcId) ?? 0) + 1
  generations.set(wcId, generation)
  waiting.get(wcId)?.resolve({ ok: false })
  waiting.delete(wcId)
  return generation
}

// ---------------------------------------------------------------------------
// The engine's script: Chromium's prelude, its driver, Google's element. Kept a day, as Chromium keeps it.
// ---------------------------------------------------------------------------

let cached: { text: string; at: number } | null = null
let fetching: Promise<string> | null = null

// The page's own session has its proxy, including an extension's. Extension rules never apply here (extapi/net.ts): this script runs with more rights than the page.
function engineScript(ses: Session): Promise<string> {
  if (cached && Date.now() - cached.at < 86_400_000) return Promise.resolve(cached.text)
  return (fetching ??= (async () => {
    const started = Date.now()
    const hl = translateCode(app.getLocale()) || 'en'
    const url = `https://translate.googleapis.com/translate_a/element.js?aus=true&cb=cr.googleTranslate.onTranslateElementLoad&clc=cr.googleTranslate.onLoadCSS&jlc=cr.googleTranslate.onLoadJavascript&hl=${hl}`
    const response = await ses.fetch(url, { headers: { 'Google-Translate-Element-Mode': 'library' }, credentials: 'omit', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`translate element: HTTP ${response.status}`)
    const element = await response.text()
    const driver = readFileSync(join(__dirname, 'chromium-translate.js'), 'utf8')
    const text = `var gtTimeInfo = {'fetchStart': ${started}, 'fetchEnd': ${Date.now()}};\nvar serverParams = '';\nvar securityOrigin = 'https://translate.googleapis.com/';\nvar translateApiKey = '';\n${driver}\n${element}\n;0`
    cached = { text, at: Date.now() }
    return text
  })().finally(() => {
    fetching = null
  }))
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const readLanguages = (): string[] => {
  const chosen = store.state.settings.preferredLanguages
  return chosen.length ? chosen : app.getPreferredSystemLanguages()
}

/** The language pages are translated to: the one picked in Settings, else the first language the user reads. */
export function translateTarget(): string {
  return store.state.settings.translateTarget || translateCode(readLanguages()[0]) || translateCode(app.getLocale()) || 'en'
}

/** Languages never offered: the list from Settings, which starts as the languages the user reads (Chrome's default). */
function translateNeverLanguages(): string[] {
  return store.state.settings.translateNeverLanguages ?? [...new Set(readLanguages().map(translateCode).filter(Boolean))]
}

// Concurrent Incognito windows share website storage but each has its own translation choices.
const privateNeverSites = new WeakMap<BrowserWindowController, Set<string>>()
const enabledFor = (wc: WebContents): boolean => sessionOverrides(wc.session).translate ?? store.state.settings.translateEnabled

/** Whether Chrome would let this page be translated at all (its menu item is there). */
export function translatable(wc: WebContents): boolean {
  return enabledFor(wc) && /^https?:/.test(wc.getURL()) && !pages.get(wc.id)?.noTranslate
}

// ---------------------------------------------------------------------------
// The page's language
// ---------------------------------------------------------------------------

/** Languages a detector mixes up: between two of a group the page's own word is taken, as in Chromium. */
const SIMILAR = [['bs', 'hr', 'sr'], ['id', 'ms'], ['zh-CN', 'zh-TW'], ['hi', 'mr', 'ne'], ['no', 'da'], ['cs', 'sk'], ['be', 'ru', 'uk', 'bg', 'mk']]

function pageLanguage(info: PageInfo): string {
  const declared = translateCode(info.htmlLang) || translateCode(info.metaLang)
  const sample = info.sample.trim()
  const guess = sample.length >= 100 ? (nativeWindows()?.language(sample.slice(0, 4000)) ?? null) : null
  const model = guess && guess.confidence >= 0.6 ? translateCode(guess.language) : ''
  if (!model || model === declared) return declared
  if (!declared) return model
  if (SIMILAR.some((group) => group.includes(model) && group.includes(declared))) return declared
  return model
}

function offerable(wc: WebContents, page: Page, target: string): boolean {
  const { translateNeverSites } = store.state.settings
  const owner = wc.session.isPersistent() ? null : windows.forTab(page.tabId)
  return translatable(wc) && !!page.source && page.source !== target && !translateNeverLanguages().includes(page.source) &&
    !translateNeverSites.includes(page.host) && (!owner || !privateNeverSites.get(owner)?.has(page.host))
}

function evaluate(wc: WebContents, info: PageInfo): void {
  const tab = tabs.tabForWebContents(wc)
  if (!tab) return
  let host = ''
  try {
    host = new URL(wc.getURL()).hostname
  } catch {
    // Not a page with a site.
  }
  const page: Page = { tabId: tab.id, source: pageLanguage(info), noTranslate: !!info.noTranslate, host }
  pages.set(wc.id, page)
  const carried = followOn.get(wc.id)
  followOn.delete(wc.id)
  const target = translateTarget()
  if (!offerable(wc, page, target)) {
    if (tab.translate) tabs.patch(tab.id, { translate: undefined })
    return
  }
  if (store.state.settings.translateAlwaysLanguages.includes(page.source)) void translatePage(tab.id, target)
  else if (carried && carried.source === page.source && carried.target !== page.source) void translatePage(tab.id, carried.target)
  else tabs.patch(tab.id, { translate: { source: page.source, target, state: 'offer' } })
}

// ---------------------------------------------------------------------------
// Translating
// ---------------------------------------------------------------------------

const contentsOf = (tabId: string): WebContents | null => {
  const wc = tabs.view(tabId)?.webContents
  return wc && !wc.isDestroyed() ? wc : null
}

/**
 * Translates a tab's page to `to` (the offered or default language when left out). The page's language is found by Google when OpenArc could not tell.
 * Arc says nothing when it is done: the line under the address turns to "Translated". `announce` is for a request made where that line cannot be seen.
 */
export async function translatePage(tabId: string, to?: string, announce = false): Promise<void> {
  const tab = tabs.get(tabId)
  const wc = contentsOf(tabId)
  if (!tab || !wc || !/^https?:/.test(wc.getURL())) return
  const page = pages.get(wc.id)
  const source = page?.source ?? ''
  const target = to || tab.translate?.target || translateTarget()
  // Asked again for what is there or on its way (the page menu on a translated page): Google's element never answers a second request for the same language.
  if (tab.translate?.target === target && (tab.translate.state === 'translated' || tab.translate.state === 'translating')) return
  const wcId = wc.id
  const generation = abandon(wcId)
  const current = (): boolean => !wc.isDestroyed() && generations.get(wcId) === generation
  const show = (state: TabTranslate['state'], from = source): void => tabs.patch(tabId, { translate: { source: from, target, state } })
  show('translating')
  let result: RunResult = { ok: false }
  try {
    const script = await engineScript(wc.session)
    if (!current()) return
    // No clock here: the element waits for a hidden page to be shown (a tab opened in the background), and the page half times what can be timed.
    const ask = (): Promise<RunResult> =>
      new Promise<RunResult>((resolve) => {
        const id = ++requests
        wc.send('translate-run', { id, script, source: source || 'auto', target })
        waiting.set(wcId, { id, resolve })
      })
    result = await ask()
    // Google now and then refuses the first request of a session (an answer without CORS headers, seen twice in fresh profiles); the next one goes through.
    if (!result.ok && result.code === 6 && current()) {
      console.warn('Translate: the first request failed, trying once more')
      result = await ask()
    }
  } catch (err) {
    console.warn(`Translate: ${(err as Error).message}`)
  }
  // The page left, or another translation of it was asked for meanwhile.
  if (!current()) return
  const now = tabs.get(tabId)?.translate
  if (!now || now.state !== 'translating' || now.target !== target) return
  show(result.ok ? 'translated' : 'error', source || translateCode(result.detected))
  if (!result.ok) toast(tabId, `Translation error (${ERRORS[result.code ?? 1] ?? 'network'})`)
  else if (announce) toast(tabId, `Translated to ${translateLanguageName(target)}`)
}

/** Puts the page back in its own language. */
export function revertTranslation(tabId: string): void {
  const tab = tabs.get(tabId)
  const wc = contentsOf(tabId)
  if (!tab?.translate || !wc) return
  abandon(wc.id)
  wc.send('translate-revert')
  if (tab.translate.state === 'translated' && tab.translate.source) {
    reverted = { tabId, wcId: wc.id, generation: generations.get(wc.id) ?? 0, target: tab.translate.target, checkpoints: store.checkpoints }
    toast(tabId, `Translated back to ${translateLanguageName(tab.translate.source)}! Use ⌘Z to undo.`)
  }
  const page = pages.get(wc.id)
  const target = translateTarget()
  // Back to the offer when there is one to make; a page translated by hand from a language the user reads has none.
  tabs.patch(tabId, { translate: page && offerable(wc, page, target) ? { source: page.source, target, state: 'offer' } : undefined })
}

/** "Never Translate This Site": the site is remembered, and its open pages go back to their own language. */
function neverTranslateSite(wc: WebContents, { host, tabId }: Page): void {
  if (!host) return
  if (!wc.session.isPersistent()) {
    const owner = windows.forTab(tabId)
    if (owner?.kind !== 'incognito' || owner.win.isDestroyed()) return
    const sites = privateNeverSites.get(owner) ?? new Set<string>()
    sites.add(host)
    privateNeverSites.set(owner, sites)
    translateSettingsChanged(host, owner.id)
    return
  }
  const sites = store.state.settings.translateNeverSites
  if (!sites.includes(host)) store.update((s) => (s.settings.translateNeverSites = [...sites, host]))
  translateSettingsChanged(host)
}

/** The bubble's options, in Arc's words: another language, never this site, the language settings. */
export function translateMenu(tabId: string, openSettings: () => void, isCurrent: () => boolean): Menu {
  const now = tabs.get(tabId)?.translate
  const wc = contentsOf(tabId)
  const page = wc && pages.get(wc.id)
  const action = (run: (wc: WebContents, page: Page) => void) => (): void => {
    if (wc && page && isCurrent() && contentsOf(tabId) === wc && pages.get(wc.id) === page && tabs.get(tabId)?.translate) run(wc, page)
  }
  return Menu.buildFromTemplate([
    {
      label: 'Choose Another Language',
      submenu: TRANSLATE_LANGUAGES.filter((l) => l.code !== now?.source).map((l) => ({ label: l.name, type: 'checkbox' as const, checked: now?.state === 'translated' && now.target === l.code, click: action(() => void translatePage(tabId, l.code)) }))
    },
    { label: 'Never Translate This Site', click: action(neverTranslateSite) },
    { type: 'separator' },
    { label: 'Language Settings', click: action(openSettings) }
  ])
}

/** Refresh open pages when a rule is added or removed, without starting a translation. */
export function translateSettingsChanged(host?: string, windowId?: number): void {
  const target = translateTarget()
  for (const [wcId, page] of pages) {
    if (host && page.host !== host) continue
    const tab = tabs.get(page.tabId)
    const wc = contentsOf(page.tabId)
    if (!tab || !wc || wc.id !== wcId || (windowId !== undefined && tab.windowScope !== windowId)) continue
    if (offerable(wc, page, target)) {
      if (!tab.translate || (tab.translate.state === 'offer' && tab.translate.target !== target)) {
        tabs.patch(tab.id, { translate: { source: page.source, target, state: 'offer' } })
      }
      continue
    }
    if (!tab.translate) continue
    abandon(wcId)
    if (tab.translate.state === 'translated' || tab.translate.state === 'translating') wc.send('translate-revert')
    tabs.patch(tab.id, { translate: undefined })
  }
}

// ---------------------------------------------------------------------------

export function setupTranslate(): void {
  overrideListeners.add(translateSettingsChanged)
  ipcMain.on('translate-page', (event, info: PageInfo) => {
    const wc = event.sender
    if (event.senderFrame !== wc.mainFrame || !info || typeof info !== 'object') return
    evaluate(wc, { htmlLang: String(info.htmlLang ?? ''), metaLang: String(info.metaLang ?? ''), noTranslate: !!info.noTranslate, sample: String(info.sample ?? '') })
  })
  ipcMain.on('translate-result', (event, id: number, result: RunResult) => {
    const request = waiting.get(event.sender.id)
    if (!request || request.id !== id) return
    waiting.delete(event.sender.id)
    request.resolve({ ok: !!result?.ok, detected: typeof result?.detected === 'string' ? result.detected : undefined, code: typeof result?.code === 'number' ? result.code : undefined })
  })
  app.on('web-contents-created', (_e, wc) => {
    const wcId = wc.id
    wc.on('did-navigate', () => {
      const tab = tabs.tabForWebContents(wc)
      if (!tab) return
      abandon(wc.id)
      pages.delete(wc.id)
      const was = tab.translate
      if (was?.state === 'translated' && was.source) followOn.set(wc.id, { source: was.source, target: was.target })
      else followOn.delete(wc.id)
      if (was) tabs.patch(tab.id, { translate: undefined })
    })
    wc.on('render-process-gone', () => {
      abandon(wcId)
      followOn.delete(wcId)
      const page = pages.get(wcId)
      pages.delete(wcId)
      if (page && tabs.get(page.tabId)?.translate) tabs.patch(page.tabId, { translate: undefined })
    })
    wc.once('destroyed', () => {
      abandon(wcId)
      const page = pages.get(wcId)
      pages.delete(wcId)
      followOn.delete(wcId)
      generations.delete(wcId)
      if (page && tabs.get(page.tabId)?.translate) tabs.patch(page.tabId, { translate: undefined })
    })
  })
}
