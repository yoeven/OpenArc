import { dialog, type BrowserWindow, type WebContents } from 'electron'

// Only website-created BrowserWindows can own this sheet. Extension and UI views are not eligible.
const owners = new WeakMap<WebContents, BrowserWindow>()

export const PAGE_WAIT_MS = 16_000

export function registerExternalPopup(popup: BrowserWindow): void {
  const page = popup.webContents
  owners.set(page, popup)
  // These windows have no tab shell. A sheet on this window leaves its opener usable.
  let failure: 'stalled' | 'crashed' | undefined
  let prompt: AbortController | undefined
  let retry: NodeJS.Timeout | undefined
  const cancel = (): void => {
    prompt?.abort()
    prompt = undefined
    clearTimeout(retry)
    retry = undefined
  }
  const clear = (): void => {
    failure = undefined
    cancel()
  }
  const visible = (): boolean => !popup.isDestroyed() && !page.isDestroyed() && popup.isVisible() && !popup.isMinimized()
  const offer = (): void => {
    if (!failure || prompt || retry || !visible() || !popup.isFocused()) return
    const attempt = prompt = new AbortController()
    const crashed = failure === 'crashed'
    void dialog.showMessageBox(popup, {
      message: crashed ? 'Aw, Snap!' : 'Page Unresponsive',
      detail: crashed ? 'Something went wrong while displaying this webpage.' : 'You can wait for it to become responsive or exit the page.',
      buttons: crashed ? ['Reload', 'Close Window'] : ['Wait', 'Exit Page'],
      defaultId: 0,
      cancelId: crashed ? 1 : 0,
      signal: attempt.signal
    }).then(({ response }) => {
      if (attempt !== prompt || attempt.signal.aborted) return
      prompt = undefined
      if (!visible()) return
      if (response === 1) {
        clear()
        popup.destroy()
      } else if (crashed) {
        clear()
        page.reload()
      } else {
        retry = setTimeout(() => {
          retry = undefined
          offer()
        }, PAGE_WAIT_MS)
      }
    }).catch(() => {
      if (prompt === attempt) prompt = undefined
    })
  }
  page.on('unresponsive', () => {
    if (failure) return
    failure = 'stalled'
    offer()
  })
  page.on('responsive', () => {
    if (failure === 'stalled') clear()
  })
  page.on('render-process-gone', (_event, details) => {
    clear()
    if (details.reason === 'clean-exit') return
    failure = 'crashed'
    offer()
  })
  page.on('did-navigate', clear)
  popup.on('focus', offer)
  popup.on('minimize', cancel)
  popup.on('hide', cancel)
  popup.once('closed', clear)
  page.once('destroyed', clear)
}

export function externalPopupOwner(wc: WebContents): BrowserWindow | undefined {
  const owner = owners.get(wc)
  return owner && !owner.isDestroyed() && owner.webContents === wc ? owner : undefined
}

/** Standalone sign-in windows have no browser overlay, so attach the question to the popup itself. */
export function confirmPopupLaunch(owner: BrowserWindow, origin: string, application: string, answer: (allow: boolean, remember: boolean) => void, watchBlock: (cancel: () => void) => () => void): void {
  const page = owner.webContents
  const controller = new AbortController()
  const stopWatching = watchBlock(cancel)
  // On macOS hide() can change isVisible() without emitting 'hide'. Only poll while the sheet exists.
  const visibility = setInterval(() => {
    if (owner.isDestroyed() || !owner.isVisible() || owner.isMinimized()) cancel()
  }, 500)
  visibility.unref()
  let done = false
  function finish(allow: boolean, remember = false): void {
    if (done) return
    done = true
    stopWatching()
    clearInterval(visibility)
    page.off('did-start-navigation', navigate)
    page.off('destroyed', cancel)
    page.off('render-process-gone', cancel)
    owner.off('hide', cancel)
    owner.off('minimize', cancel)
    owner.off('closed', cancel)
    if (!allow) controller.abort()
    answer(allow, remember)
  }
  function cancel(): void { finish(false) }
  function navigate(event: Electron.WebContentsDidStartNavigationEventParams): void {
    if (event.isMainFrame && !event.isSameDocument) cancel()
  }
  page.on('did-start-navigation', navigate)
  page.once('destroyed', cancel)
  page.once('render-process-gone', cancel)
  owner.once('hide', cancel)
  owner.once('minimize', cancel)
  owner.once('closed', cancel)
  void dialog.showMessageBox(owner, {
    message: `Open ${application}?`,
    detail: `${origin} wants to open this application.`,
    buttons: ['Cancel', `Open ${application}`],
    defaultId: 0,
    cancelId: 0,
    checkboxLabel: `Always allow ${origin} to open links of this type`,
    signal: controller.signal
  }).then(result => finish(result.response === 1, result.checkboxChecked), cancel)
}
