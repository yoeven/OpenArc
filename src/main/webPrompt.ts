import { app, BrowserWindow, dialog, type BaseWindow, type WebContents, type WebFrameMain } from 'electron'
import { trackClientCertificates } from './clientCertificates'
import { nativeWindowId, nativeWindows } from './nativeWindows'
import { onPageIpc } from './pageIpc'
import { requestHub } from './requestHub'
import { store } from './store'

const owners = new WeakMap<WebContents, () => BaseWindow | undefined>()
/** The window a page belongs to, whether or not it is showing. */
const homes = new WeakMap<WebContents, () => BaseWindow | undefined>()
/** Sites that opened more than one alert() or confirm() in a page, and whether the user stopped them. */
const dialogs = new WeakMap<WebContents, Map<string, 'shown' | 'stopped'>>()

/** A blocking extension can provide credentials, cancel (null), or defer to the user (undefined). */
export type LoginAnswer = [string, string] | null | undefined
type LoginReply = (username?: string, password?: string) => void
type LoginResource = { active: number; replies: LoginReply[] }
const pending = new WeakMap<WebContents, { key: string; resources: Map<string, LoginResource> }>()
let sequence = 0

/** HTTP authentication belongs to a network challenge, never to the page or the shell renderer. */
export async function requestLogin(
  wc: WebContents,
  details: Electron.AuthenticationResponseDetails & { isMainFrame?: boolean },
  info: Electron.AuthInfo,
  reply: LoginReply,
  extension?: Promise<LoginAnswer>
): Promise<void> {
  const url = URL.parse(details.url)
  if (!url || !/^https?:$/.test(url.protocol)) return reply()
  const host = info.host.includes(':') && !info.host.startsWith('[') ? `[${info.host}]` : info.host
  if (!info.isProxy && (host !== url.hostname || info.port !== Number(url.port || (url.protocol === 'https:' ? 443 : 80)))) return reply()
  // Electron 44 supplies isMainFrame in login_handler.cc, but omits it from its type declarations.
  const main = details.isMainFrame && details.isRequestForNavigation
  const owner = owners.get(wc)
  const win = owner?.()
  const native = nativeWindows()
  const id = win && !win.isDestroyed() ? nativeWindowId(win) : 0
  const visible = (): boolean => !!win && !win.isDestroyed() && !win.isMinimized() && owner?.() === win
  const eligible = (): boolean => visible() && (main || wc.mainFrame.origin === url.origin)
  if (!extension && !eligible()) return reply()
  const key = JSON.stringify([url.origin, details.isRequestForNavigation, main, info.isProxy, host, info.port, info.scheme, info.realm])
  const resource = { active: 1, replies: [reply] }
  const resources = new Map([[details.url, resource]])
  const hub = details.isRequestForNavigation ? undefined : requestHub(wc.session)
  const stage = `auth-${++sequence}`
  let finished = false
  let showing = false
  const detach = (): void => {
    finished = true
    hub?.set('errorOccurred', stage, null)
    unsubscribe()
    win?.off('close', cancel)
    win?.off('minimize', cancel)
    wc.off('destroyed', cancel)
    wc.off('render-process-gone', cancel)
    wc.off('did-start-navigation', navigate)
    wc.off('did-stop-loading', cancel)
    if (pending.get(wc)?.resources === resources) pending.delete(wc)
  }
  const finish = (username: string | null, password?: string): void => {
    if (finished) return
    detach()
    const valid = username !== null && !wc.isDestroyed() && (showing ? eligible() : !win || visible())
    for (const { replies } of resources.values()) {
      for (const send of replies) {
        if (valid) send(username, password)
        else send()
      }
    }
  }
  const cancel = (): void => {
    if (showing && !finished) native?.cancelPrompt?.(id)
    finish(null)
  }
  const navigate = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (event.isMainFrame && !event.isSameDocument) cancel()
  }
  const unsubscribe = store.onChange(() => {
    if (wc.isDestroyed() || (win && !visible())) cancel()
  })
  win?.once('close', cancel)
  win?.once('minimize', cancel)
  wc.once('destroyed', cancel)
  wc.once('render-process-gone', cancel)
  wc.on('did-start-navigation', navigate)
  if (details.isRequestForNavigation) wc.once('did-stop-loading', cancel)
  // Electron's login event has no request ID. For identical URLs, keep every
  // callback until the last fetch ends. Chromium drops replies to aborted requests.
  hub?.set('errorOccurred', stage, (failed) => {
    if (failed.webContentsId !== wc.id) return
    const target = resources.get(failed.url)
    if (!target || --target.active > 0) return
    if (resources.size === 1) return cancel()
    resources.delete(failed.url)
    for (const send of target.replies) send()
  })
  if (extension) {
    const answer = await extension.catch(() => null)
    if (finished) return
    if (answer === null) return finish(null)
    if (answer) return finish(...answer)
  }
  if (!eligible() || !native?.showLogin) return finish(null)
  // Requests for multiple resources in the same protection space can arrive together,
  // including when a blocking extension defers each request to the browser.
  const current = pending.get(wc)
  if (current) {
    if (current.key !== key) return finish(null)
    detach()
    const existing = current.resources.get(details.url)
    if (existing) {
      existing.active++
      existing.replies.push(reply)
    } else current.resources.set(details.url, resource)
    return
  }
  const title = info.isProxy ? `Sign in to proxy ${host}:${info.port}` : `Sign in to ${url.host}`
  const trusted = url.protocol === 'https:' || /^(?:127\.\d+\.\d+\.\d+|\[::1\]|(?:.*\.)?localhost\.?)$/.test(url.hostname)
  const caption = info.isProxy ? 'The proxy requires a username and password.' : trusted ? 'Your connection to this site is private.' : 'Your connection to this site is not private.'
  pending.set(wc, { key, resources })
  showing = native.showLogin(id, title, caption, finish)
  if (!showing) finish(null)
}

export function confirmLeave(win: BaseWindow, closing: boolean): boolean {
  return dialog.showMessageBoxSync(win, {
    message: closing ? 'Close this tab?' : 'Leave site?',
    detail: 'Changes you made may not be saved.',
    buttons: [closing ? 'Close' : 'Leave', 'Cancel'],
    defaultId: 0,
    cancelId: 1
  }) === 0
}

// Electron closes each accepting renderer immediately. With several live documents
// a later Cancel cannot recover edits in the ones that have already closed.
export function confirmDiscardDrafts(win: BaseWindow, action: 'window' | 'tab'): boolean {
  return dialog.showMessageBoxSync(win, {
    type: 'warning',
    message: action === 'window' ? 'Close this window?' : 'Close this tab in all windows?',
    detail: action === 'window'
      ? 'Changes in this window may be lost. Your other windows will stay open.'
      : 'This tab has separate pages open in multiple windows. Changes on those pages may be lost.',
    buttons: ['Cancel', action === 'window' ? 'Close Window' : 'Close Tab'],
    defaultId: 0,
    cancelId: 0
  }) === 1
}

/** Who is speaking, in Chrome's words. Never let a page's text stand alone, as if OpenArc said it. */
function speaker(wc: WebContents, frame: WebFrameMain): { site: string; title: string } {
  const origin = URL.parse(frame.origin)
  const embedded = frame !== wc.mainFrame && frame.origin !== wc.mainFrame.origin
  if (origin && /^https?:$/.test(origin.protocol)) return { site: origin.host, title: embedded ? `An embedded page at ${origin.host} says` : `${origin.host} says` }
  const extension = origin?.protocol === 'chrome-extension:' && wc.session.extensions.getExtension(origin.host)
  return { site: extension ? extension.name : 'this page', title: extension ? `${extension.name} says` : embedded ? 'An embedded page on this page says' : 'This page says' }
}

/** AppKit lays the text out on the main thread and never scrolls it, so a long message would push the buttons off the screen. */
function dialogText(message: string): string {
  const lines = message.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/, 21)
  const text = lines.slice(0, 20).join('\n')
  return lines.length > 20 || text.length > 1000 ? text.slice(0, 1000) + '…' : text
}

type PageDialog = { frame: WebFrameMain; dialogType: 'alert' | 'confirm' | 'prompt'; messageText: string }

// Electron's own handler shows the page's words with nothing to say whose they are. The page stays blocked until `reply`.
app.on('web-contents-created', (_event, wc) => {
  const events: NodeJS.EventEmitter = wc
  const open = new Set<AbortController>()
  const seen = new Map<string, 'shown' | 'stopped'>()
  dialogs.set(wc, seen)
  events.removeAllListeners('-run-dialog')
  events.on('-run-dialog', async ({ frame, dialogType, messageText }: PageDialog, reply: (accepted: boolean, text: string) => void) => {
    const { origin } = frame
    const before = seen.get(origin)
    if (before === 'stopped' || dialogType === 'prompt') return reply(false, '')
    seen.set(origin, 'shown')
    const { site, title } = speaker(wc, frame)
    const win = owners.get(wc)?.() ?? homes.get(wc)?.() ?? BrowserWindow.fromWebContents(wc)
    const closed = new AbortController()
    const options: Electron.MessageBoxOptions = {
      message: title, detail: dialogText(messageText), signal: closed.signal,
      checkboxLabel: before ? `Don’t allow ${site} to prompt you again` : '',
      ...(dialogType === 'confirm' ? { buttons: ['OK', 'Cancel'], defaultId: 0, cancelId: 1 } : { buttons: ['OK'], defaultId: 0, cancelId: 0 })
    }
    // Closing the page cancels nothing by itself, and would leave its dialog over the window.
    const gone = (): void => closed.abort()
    open.add(closed)
    wc.once('destroyed', gone)
    try {
      const { response, checkboxChecked } = await (win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
      if (wc.isDestroyed()) return
      // The page still waits for an answer, and holds up the next one in its process.
      if (closed.signal.aborted) return reply(false, '')
      if (checkboxChecked) seen.set(origin, 'stopped')
      reply(response === 0, '')
    } finally {
      open.delete(closed)
      wc.off('destroyed', gone)
    }
  })
  const close = (): void => {
    for (const closed of open) closed.abort()
    open.clear()
  }
  events.on('-cancel-dialogs', close)
  // Reloading or typing an address is a fresh start, and must not wait for the old page's dialog. A page cannot reset the offer by reloading itself.
  wc.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument || details.initiator) return
    seen.clear()
    close()
  })
})

/**
 * Block the calling script until AppKit answers, leaving the main process and other windows responsive.
 * `owner` is the window when the page may ask for attention now, `home` the one it belongs to.
 */
export function setupWebPrompt(wc: WebContents, owner: () => BaseWindow | undefined, home = owner): void {
  owners.set(wc, owner)
  homes.set(wc, home)
  trackClientCertificates(wc, owner)
  onPageIpc(wc, 'web-prompt', (event, message: string, initial: string) => {
    const frame = event.senderFrame
    const win = owner()
    const native = nativeWindows()
    if (!frame || frame.detached || frame.top !== wc.mainFrame || frame.origin !== wc.mainFrame.origin ||
      !win || win.isDestroyed() || win.isMinimized() || !native?.showPrompt ||
      typeof message !== 'string' || typeof initial !== 'string') {
      event.returnValue = null
      return
    }
    if (dialogs.get(wc)?.get(frame.origin) === 'stopped' || (!/^https?:/.test(frame.origin) && !wc.mainFrame.url.startsWith('file:'))) {
      event.returnValue = null
      return
    }
    const id = nativeWindowId(win)
    const cancel = (): void => native.cancelPrompt?.(id)
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
      if (!details.isSameDocument && (details.isMainFrame || details.frame === frame)) cancel()
    }
    const unsubscribe = store.onChange(() => {
      if (wc.isDestroyed() || frame.detached || owner() !== win) cancel()
    })
    const finish = (answer: string | null): void => {
      unsubscribe()
      win.off('close', cancel)
      win.off('minimize', cancel)
      wc.off('destroyed', cancel)
      wc.off('render-process-gone', cancel)
      wc.off('did-start-navigation', navigate)
      event.returnValue = !wc.isDestroyed() && !win.isDestroyed() && !win.isMinimized() && owner() === win ? answer : null
    }
    win.once('close', cancel)
    win.once('minimize', cancel)
    wc.once('destroyed', cancel)
    wc.once('render-process-gone', cancel)
    wc.on('did-start-navigation', navigate)
    // Blink cuts both strings at 10K characters. Laying out a longer default would stop every window.
    if (!native.showPrompt(id, speaker(wc, frame).title, dialogText(message), initial.slice(0, 10240), finish)) finish(null)
  })
}
