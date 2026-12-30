import { app, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isInternalPage } from '@shared/internalPages'
import { devServerUrl, isDev } from './paths'

const fixedViews = new WeakMap<WebContents, 'shell' | 'settings'>()
const pageViews = new WeakSet<WebContents>()

function sameFolder(a: string, b: string): boolean {
  if (resolve(a).toLowerCase() === resolve(b).toLowerCase()) return true
  try {
    const [x, y] = [statSync(a), statSync(b)]
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

/** A launch switch must not open the signed-in profile to a debugger, also when the switches name that profile themselves. */
export function refuseRemoteDebugging(): void {
  if (!app.isPackaged) return
  if (app.commandLine.hasSwitch('user-data-dir') && !sameFolder(app.commandLine.getSwitchValue('user-data-dir'), join(app.getPath('appData'), 'OpenArc'))) return
  for (const flag of ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address']) app.commandLine.removeSwitch(flag)
}

// Only main can load a dedicated UI view. Renderer-initiated navigation and child windows are unnecessary here.
export function lockUiView(wc: WebContents, kind: 'shell' | 'settings' = 'shell'): void {
  fixedViews.set(wc, kind)
  // Only dedicated browser controls pass through here. Page and call audio belong to separate views.
  wc.setAudioMuted(true)
  wc.on('will-frame-navigate', (event) => event.preventDefault())
  wc.on('will-redirect', (event) => event.preventDefault())
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
}

export function registerPageView(wc: WebContents): void {
  pageViews.add(wc)
}

export function retireUiView(wc: WebContents): void {
  fixedViews.delete(wc)
}

export function isUiDocument(wc: WebContents): boolean {
  if (wc.isDestroyed()) return false
  const raw = wc.mainFrame.url
  const kind = fixedViews.get(wc)
  if (!kind && (!pageViews.has(wc) || !raw.startsWith('openarc://'))) return false
  if (!URL.canParse(raw)) return false
  const url = new URL(raw)
  if (kind === 'shell') {
    if (url.pathname !== '/' || url.username || url.password) return false
    return isDev ? url.origin === new URL(devServerUrl).origin : url.protocol === 'openarc:' && url.host === 'ui'
  }
  return isInternalPage(url) && (!kind || url.hostname === 'settings')
}

export function isUiRequest(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  return !!frame && !frame.detached && frame === event.sender.mainFrame && isUiDocument(event.sender)
}
