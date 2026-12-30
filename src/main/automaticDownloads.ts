import { dialog, type BaseWindow, type WebContents } from 'electron'

interface Batch {
  dismissed?: boolean
  missed?: boolean
  allowedOnce?: string
}

const batches = new WeakMap<WebContents, Batch>()
let prompting: WebContents | undefined

/** Chromium keeps hasUserGesture() true for every download in one click. Count the input itself. */
export function resetDownloadBatch(wc: WebContents): void {
  if (prompting !== wc) batches.delete(wc)
}

export function allowPageDownload(
  wc: WebContents,
  origin: string,
  permission: () => { setting: 'allow' | 'block' | 'ask'; controlled: boolean },
  owner: () => BaseWindow | undefined,
  remember: (setting: 'allow' | 'block') => void,
  missed: () => void
): boolean {
  if (wc.isDestroyed() || prompting === wc) return false
  const batch = batches.get(wc)
  if (!batch) {
    // One free download per tab, not per iframe or destination.
    batches.set(wc, {})
    return true
  }
  if (!/^https?:\/\//.test(origin) || URL.parse(origin)?.origin !== origin) return false
  const { setting, controlled } = permission()
  if (setting !== 'ask') return setting === 'allow'
  if (controlled && batch.allowedOnce === origin) return true
  if (prompting || batch.dismissed) return false

  const win = owner()
  const main = wc.mainFrame
  const frame = main.origin === origin ? main : main.framesInSubtree.find(f => !f.isDestroyed() && !f.detached && f.origin === origin)
  const miss = () => {
    if (!batch.missed) missed()
    batch.missed = true
    return false
  }
  if (!win || !frame) return miss()
  let stale = false
  const invalidate = () => { stale = true }
  const navigating = (details: Electron.WebContentsDidStartNavigationEventParams) => {
    if (!details.isSameDocument && (details.isMainFrame || details.frame === frame)) invalidate()
  }
  const current = () =>
    !stale && !wc.isDestroyed() && wc.mainFrame === main && !frame.isDestroyed() && !frame.detached && frame.origin === origin &&
    !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused() && owner() === win
  if (!current()) return miss()

  // will-download cannot be deferred. Even a paused small file can finish before an async prompt resolves.
  prompting = wc
  batch.dismissed = true
  wc.on('did-start-navigation', navigating)
  wc.once('render-process-gone', invalidate)
  try {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      message: `Allow ${origin} to download multiple files?`,
      detail: (frame === main ? '' : `This request comes from content embedded in ${main.origin}. `) +
        (controlled ? 'Your choice applies to this batch.' : 'You can change this permission in Site Settings.'),
      buttons: ['Allow', 'Cancel', 'Block'],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    })
    if ((choice !== 0 && choice !== 2) || !current()) return false
    const latest = permission()
    if (latest.setting !== 'ask' || latest.controlled !== controlled) return false
    if (!controlled) remember(choice === 0 ? 'allow' : 'block')
    else if (choice === 0) batch.allowedOnce = origin
    return choice === 0
  } finally {
    wc.off('did-start-navigation', navigating)
    wc.off('render-process-gone', invalidate)
    prompting = undefined
  }
}
