import { app, dialog, type WebContents, type WebFrameMain } from 'electron'
import { existsSync } from 'node:fs'
import { lstat, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, relative } from 'node:path'
import { downloadQuarantine } from './downloadSecurity'
import { uploadDrivePdf } from './driveUpload'
import { pdfViewer } from './pageOutput'
import { isolatedTestVault } from './vaultIsolation'
import { tabs } from './tabs'
import { windows } from './windows'

declare const __OPENARC_DRIVE_ID__: string
const saving = new WeakSet<WebContents>()
const driveSignal = 'openarc-pdf-save-to-drive'
const cloudStorage = () => join(app.getPath('home'), 'Library', 'CloudStorage')

function addButton(signal: string) {
  const viewer = document.querySelector('pdf-viewer') as any
  const toolbar = viewer?.shadowRoot?.querySelector('viewer-toolbar')?.shadowRoot
  const downloads = toolbar?.querySelector('viewer-download-controls')
  if (!downloads || !viewer.openArcDriveBytes_ || toolbar.querySelector('#openarc-drive')) return false
  const drive = document.createElement('cr-icon-button')
  drive.id = 'openarc-drive'
  drive.title = 'Save to Google Drive'
  drive.setAttribute('aria-label', drive.title)
  drive.style.setProperty('--cr-icon-image', 'url("data:image/svg+xml,' + encodeURIComponent('<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="none" stroke="black" stroke-width="1.7" stroke-linejoin="round" d="M9 3h6l7 12-3 5H5l-3-5zM9 3l7 12M5 20l7-12M8 15h14"/></svg>') + '")')
  drive.addEventListener('click', event => {
    if (!event.isTrusted || !navigator.userActivation.isActive || downloads.disabled || drive.hasAttribute('disabled')) return
    console.info(signal)
  })
  downloads.before(drive)
  return true
}

export async function installPdfDrive(wc: WebContents, frame: WebFrameMain): Promise<void> {
  if (frame.url !== pdfViewer || !wc.session.isPersistent() || !wc.mainFrame.frames.includes(frame)) return
  const enabled = isolatedTestVault ? !app.isPackaged && existsSync(cloudStorage()) : __OPENARC_DRIVE_ID__ || existsSync('/Applications/Google Drive.app')
  if (!enabled) return
  await frame.executeJavaScript('location.href === ' + JSON.stringify(pdfViewer) + ' && (' + addButton + ')(' + JSON.stringify(driveSignal) + ')')
}

// Drive for desktop exposes each signed-in account as a File Provider root.
// Keep account names in the native panel. Never pass folders or tokens to the viewer.
async function desktopTarget(owner: Electron.BaseWindow, name: string) {
  const folder = cloudStorage()
  const accounts = (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(f => f.isDirectory() && f.name.startsWith('GoogleDrive-'))
  if (!accounts.length) throw Error('missing-drive')
  const parent = accounts.length === 1 ? join(folder, accounts[0].name) : folder
  const result = await dialog.showSaveDialog(owner, {
    defaultPath: join(parent, name), message: 'Choose a folder in Google Drive for desktop.',
    filters: [{ name: 'PDF document', extensions: ['pdf'] }], properties: ['createDirectory', 'showOverwriteConfirmation']
  })
  if (result.canceled || !result.filePath) return
  const path = result.filePath
  const actual = await realpath(dirname(path))
  const root = await realpath(folder)
  if (!accounts.some(f => relative(root, actual).split('/')[0] === f.name) || !/\.pdf$/i.test(path)) throw Error('outside-drive')
  return join(actual, basename(path))
}

async function saveLocal(path: string, bytes: Uint8Array, signal: AbortSignal) {
  const temp = join(dirname(path), '.openarc-' + randomUUID())
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, signal })
    if (!(await downloadQuarantine(temp, true))) throw Error('Could not mark download')
    const target = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
    if (target && !target.isFile()) throw Error('Invalid destination')
    signal.throwIfAborted()
    await rename(temp, path)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

export async function handlePdfDrive(wc: WebContents, frame: WebFrameMain): Promise<void> {
  if (saving.has(wc) || !frame || frame.isDestroyed() || frame.detached || frame.url !== pdfViewer ||
      wc.isDestroyed() || !wc.session.isPersistent() || !wc.mainFrame.frames.includes(frame)) return
  const id = tabs.tabForWebContents(wc)?.id
  const win = id && windows.forTab(id)
  if (!win || win.kind !== 'main' || win.win.isDestroyed() || win.focusedTabId() !== id || !win.isShowing(id) || (!isolatedTestVault && !wc.isFocused())) return
  const abort = new AbortController()
  const cancel = () => abort.abort()
  const navigate = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (!event.isSameDocument && (event.isMainFrame || event.frame === frame)) cancel()
  }
  const current = () => !abort.signal.aborted && !win.win.isDestroyed() && !wc.isDestroyed() && !frame.isDestroyed() && !frame.detached &&
    frame.url === pdfViewer && wc.mainFrame.frames.includes(frame) && tabs.view(id)?.webContents === wc && win.isShowing(id) && win.focusedTabId() === id
  saving.add(wc)
  wc.on('did-start-navigation', navigate)
  wc.once('destroyed', cancel)
  wc.once('render-process-gone', cancel)
  const button = 'document.querySelector("pdf-viewer")?.shadowRoot?.querySelector("viewer-toolbar")?.shadowRoot?.querySelector("#openarc-drive")'
  try {
    const ready = await frame.executeJavaScript('!!(' + button + ') && navigator.userActivation.isActive')
    if (!ready || !current()) return
    await frame.executeJavaScript('void (' + button + ').setAttribute("disabled", "")')
    const suggested = await frame.executeJavaScript('document.querySelector("pdf-viewer").fileName_')
    const clean = String(suggested || 'Document').replace(/[/\\:\p{Cc}\p{Cf}]/gu, '-').replace(/^\.+|\.pdf$/gi, '').trim()
    const name = [...(clean || 'Document')].slice(0, 55).join('') + '.pdf'
    const clientId = isolatedTestVault ? '' : __OPENARC_DRIVE_ID__
    if (!current()) return
    let path: string | undefined
    if (clientId) {
      const decision = await dialog.showMessageBox(win.win, {
        message: 'Save “' + name + '” to Google Drive?', detail: 'Choose a Google Account in your default browser. The PDF includes your current edits.',
        buttons: ['Choose Account', 'Cancel'], cancelId: 1, defaultId: 0, signal: abort.signal
      })
      if (decision.response !== 0) return
    } else {
      path = await desktopTarget(win.win, name)
      if (!path) return
    }
    if (!current()) return
    // Electron serializes a frame's typed array as its backing buffer. Send only the PDF slice.
    const data = await frame.executeJavaScript('document.querySelector("pdf-viewer").openArcDriveBytes_().then(b => b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer)')
    if (!current()) return
    if (!(data instanceof ArrayBuffer) || !data.byteLength) throw Error('Invalid PDF data')
    const bytes = new Uint8Array(data)
    if (path) {
      await saveLocal(path, bytes, abort.signal)
      if (current()) win.toast('Saved to Google Drive for desktop')
    } else {
      const url = await uploadDrivePdf(clientId, name, bytes, abort.signal)
      if (!current()) return
      const open = await dialog.showMessageBox(win.win, { message: 'Saved to Google Drive', buttons: ['Done', 'Open in Drive'], cancelId: 0, signal: abort.signal })
      if (open.response === 1 && current()) win.newTab({ url })
    }
  } catch (error) {
    if (!current() || !(error instanceof Error) || error.name === 'AbortError') return
    win.toast(error.message === 'missing-drive' ? 'Connect Google Drive for desktop first' :
      error.message === 'outside-drive' ? 'Choose a folder in Google Drive' : 'Couldn’t save to Google Drive')
  } finally {
    wc.off('did-start-navigation', navigate)
    wc.off('destroyed', cancel)
    wc.off('render-process-gone', cancel)
    saving.delete(wc)
    if (!abort.signal.aborted && !frame.isDestroyed() && !frame.detached && frame.url === pdfViewer) void frame.executeJavaScript('void (' + button + ')?.removeAttribute("disabled")').catch(() => {})
  }
}
