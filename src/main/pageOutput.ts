import { dialog, webContents, type WebContents, type WebFrameMain } from 'electron'
import { openPdfCopy, type PdfCopy } from './pdfPrint'
import { canSaveDocument, saveDownloadAs } from './profiles'
import { tabs } from './tabs'
import { windows } from './windows'

const saving = new WeakSet<WebContents>()
const printing = new WeakSet<WebContents>()
const watchedPdfPages = new WeakSet<WebContents>()
export const pdfViewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'
export const pdfPrintSignal = 'openarc-pdf-print'

// A Favorite can move to another window while a print or save dialog is pending.
function outputOwner(wc: WebContents) {
  const tab = tabs.tabForWebContents(wc)
  return (tab && windows.pageOwner(tab.id)) ?? windows.forContents(wc)
}

// The viewer's own Print button asks here once the document has added or removed text.
export function watchPdfPrints(viewer: WebFrameMain): void {
  const wc = webContents.fromFrame(viewer)
  if (!wc || watchedPdfPages.has(wc)) return
  watchedPdfPages.add(wc)
  wc.on('console-message', ({ message, frame }) => {
    if (message !== pdfPrintSignal || wc.isDestroyed() || !frame || frame.isDestroyed() || frame.detached ||
        frame.url !== pdfViewer || !wc.mainFrame.frames.includes(frame)) return
    printPage(wc)
  })
}

export function printPage(wc?: WebContents): void {
  if (!wc || wc.isDestroyed() || printing.has(wc)) return
  const ownerId = outputOwner(wc)?.id
  if (ownerId === undefined) return
  printing.add(wc)
  const main = wc.mainFrame
  const frame = main.frames.find(f => f.url === pdfViewer)
  const left = new AbortController()
  let copy: PdfCopy | undefined
  let edited = !!frame
  let finished = false
  // Electron never answers for a PDF that forbids printing. Leaving the page still has to end the print.
  const leave = (): void => {
    left.abort()
    done(true, '')
  }
  const navigating = (e: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (!e.isSameDocument && (e.isMainFrame || (frame && e.frame === frame))) leave()
  }
  wc.on('did-start-navigation', navigating)
  wc.once('destroyed', leave)
  const current = () => !left.signal.aborted && !wc.isDestroyed() && !wc.isCrashed() && wc.mainFrame === main && outputOwner(wc)?.id === ownerId &&
    (!frame || (!frame.detached && !frame.isDestroyed() && frame.url === pdfViewer && main.frames.includes(frame)))
  const shown = (): boolean => {
    const win = outputOwner(wc)
    const id = tabs.tabForWebContents(wc)?.id
    return !!id && !!win && win.isShowing(id) && win.focusedTabId() === id
  }
  const done = (success: boolean, reason: string): void => {
    if (finished) return
    finished = true
    printing.delete(wc)
    wc.off('did-start-navigation', navigating)
    wc.off('destroyed', leave)
    if (!success && !/cancelled|canceled/i.test(reason) && current()) {
      outputOwner(wc)?.toast(edited ? 'Couldn’t print the PDF with text. Your edits are still open.' : 'Couldn’t print page')
    }
    // Electron can still be using the copy while it reports the result.
    setImmediate(leave)
  }
  const result = (success: boolean, reason: string): void => {
    // Electron refuses before opening AppKit on Macs without a configured printer.
    // Chromium's page path can still show Paper Size and Save as PDF.
    if (process.platform !== 'darwin' || success || reason !== 'No printers available on the network' || !current()) return done(success, reason)
    if (!shown()) return done(true, '')
    const retry = copy ? copy.printFromViewer() : frame
      ? frame.executeJavaScript(`if (location.href === ${JSON.stringify(pdfViewer)}) document.querySelector('pdf-viewer').pluginController_.print()`, true)
      : wc.executeJavaScriptInIsolatedWorld(1001, [{ code: 'window.print()' }], true)
    void retry.then(() => done(true, ''), () => done(false, reason))
  }
  const printPdf = async (viewer: WebFrameMain): Promise<void> => {
    const drop = (): void => done(true, '')
    left.signal.addEventListener('abort', drop, { once: true })
    const bytes = await viewer.executeJavaScript(`location.href === ${JSON.stringify(pdfViewer)} && document.querySelector('pdf-viewer')?.openArcPrintBytes_?.()`, true) as ArrayBuffer | null | undefined | false
    if (!current()) return drop()
    if (!bytes) {
      edited = false
      left.signal.removeEventListener('abort', drop)
      return wc.print({ silent: false }, result)
    }
    if (!shown()) return drop()
    copy = await openPdfCopy(new Uint8Array(bytes), outputOwner(wc)!.win.getTitle(), left.signal)
    if (!current() || !shown()) return drop()
    copy.wc.print({ silent: false }, result)
  }
  try {
    if (frame) void printPdf(frame).catch(() => done(false, ''))
    else wc.print({ silent: false }, result)
  } catch {
    done(false, '')
  }
}

// Use the built-in viewer so edited and original documents get the same choices as its Download button.
async function downloadPdf(wc: WebContents): Promise<boolean> {
  const frame = wc.mainFrame.frames.find(f => f.url === pdfViewer)
  if (!frame) return false
  const clicked = await frame.executeJavaScript(`(() => {
    if (location.href !== ${JSON.stringify(pdfViewer)}) return false
    const toolbar = document.querySelector('pdf-viewer')?.shadowRoot?.querySelector('viewer-toolbar')
    const downloads = toolbar?.shadowRoot?.querySelector('viewer-download-controls')
    const save = downloads?.shadowRoot?.querySelector('#save')
    if (!save || save.disabled) return false
    save.click()
    return true
  })()`, true)
  return clicked === true
}

export async function savePage(wc?: WebContents): Promise<void> {
  if (!wc || wc.isDestroyed() || saving.has(wc)) return
  const win = outputOwner(wc)
  if (!win) return
  saving.add(wc)
  let stale = false
  const navigating = (e: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (e.isMainFrame && !e.isSameDocument) stale = true
  }
  const current = (): boolean => !stale && !wc.isDestroyed() && !wc.isCrashed() && !win.win.isDestroyed() && outputOwner(wc) === win
  wc.on('did-start-navigation', navigating)
  try {
    const type = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: 'document.contentType' }])
    if (!current()) return
    if (type === 'application/pdf') {
      if (!(await downloadPdf(wc)) && current()) win.toast('Couldn’t save PDF')
      return
    }
    // HTMLComplete saves Chromium's generated image, media and text wrappers as HTML.
    const url = wc.getURL()
    const archive = url.startsWith('file:') && /\.mht(ml)?$/i.test(URL.parse(url)?.pathname ?? '')
    if (archive || (type !== 'text/html' && type !== 'application/xhtml+xml' && !url.startsWith('view-source:'))) {
      if (!canSaveDocument(wc, url)) return win.toast('Couldn’t save the original file')
      saveDownloadAs(wc, url, win.id)
      return
    }
    const title = wc.getTitle().replace(/[/\\?%*:|"<>]/g, '-').trim().replace(/^\.+|\.html?$/gi, '') || 'page'
    const result = await dialog.showSaveDialog(win.win, { defaultPath: `${title}.html` })
    if (!current() || result.canceled || !result.filePath) return
    await wc.savePage(result.filePath, 'HTMLComplete')
  } catch {
    if (current()) win.toast('Couldn’t save page')
  } finally {
    wc.off('did-start-navigation', navigating)
    saving.delete(wc)
  }
}
