import { randomUUID } from 'node:crypto'
import { BrowserWindow, session, type Session, type WebContents, type WebFrameMain } from 'electron'
import { pdfViewer } from './pageOutput'

const waiting = new Map<string, Uint8Array>()
let copies: Session | undefined

// The copy can come from Incognito. Keep it in memory and answer every web address here, so nothing reaches the network.
function copySession(): Session {
  if (copies) return copies
  const ses = session.fromPartition('pdf-print', { cache: false })
  const answer = ({ url }: Request): Response => {
    const bytes = waiting.get(url)
    waiting.delete(url)
    if (!bytes) return new Response(null, { status: 404 })
    // A stream passes the bytes on. Response would copy the whole document first.
    const body = new ReadableStream({ start: stream => { stream.enqueue(bytes); stream.close() } })
    return new Response(body, { headers: { 'Content-Type': 'application/pdf' } })
  }
  ses.protocol.handle('https', answer)
  ses.protocol.handle('http', answer)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.on('will-download', event => event.preventDefault())
  return copies = ses
}

export interface PdfCopy {
  wc: WebContents
  /** Print through the viewer. Resolves once its dialog closed and the pages were handed over. */
  printFromViewer(): Promise<void>
}

// Chromium kills the browser when a PDF opens inside its PDF viewer page. Show the edited copy as a document of its own, in a window nobody sees.
// The window's title names the print job. `signal` closes the copy at any stage.
export async function openPdfCopy(bytes: Uint8Array, title: string, signal: AbortSignal): Promise<PdfCopy> {
  signal.throwIfAborted()
  const url = `https://${randomUUID()}.invalid/document.pdf`
  const win = new BrowserWindow({ show: false, title, webPreferences: { session: copySession(), sandbox: true, contextIsolation: true, backgroundThrottling: false } })
  const wc = win.webContents
  win.on('page-title-updated', event => event.preventDefault())
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  const close = (): void => {
    waiting.delete(url)
    if (!win.isDestroyed()) win.destroy()
  }
  signal.addEventListener('abort', close, { once: true })
  const gone = new Promise<never>((_resolve, reject) => {
    wc.once('destroyed', () => reject(Error('The PDF copy was closed')))
    wc.once('render-process-gone', () => reject(Error('The PDF copy stopped')))
  })
  gone.catch(() => {})
  const timer = setTimeout(close, 120_000)
  waiting.set(url, bytes)
  const load = async (): Promise<WebFrameMain> => {
    const opened = new Promise<WebFrameMain>(resolve => wc.on('did-frame-navigate', (_event, address, _code, _status, _main, processId, routingId) => {
      const frame = address === pdfViewer && wc.mainFrame.frames.find(f => f.processId === processId && f.routingId === routingId)
      if (frame) resolve(frame)
    }))
    await wc.loadURL(url)
    const viewer = await opened
    await viewer.executeJavaScript(`new Promise((resolve, reject) => {
      const check = () => {
        const state = document.querySelector('pdf-viewer')?.loadState_
        state === 'success' ? resolve(true) : state === 'failed' ? reject(Error('The PDF did not load')) : setTimeout(check, 50)
      }
      check()
    })`)
    return viewer
  }
  try {
    const viewer = await Promise.race([load(), gone])
    return {
      wc,
      printFromViewer: () => Promise.race([gone, (async () => {
        const plugin = viewer.frames[0]
        await plugin.executeJavaScript('void (self.printed = new Promise(resolve => addEventListener("afterprint", () => resolve(true), { once: true })))')
        await viewer.executeJavaScript('document.querySelector("pdf-viewer").pluginController_.print()', true)
        await plugin.executeJavaScript('self.printed')
      })()])
    }
  } finally {
    clearTimeout(timer)
  }
}
