import './prompt'
import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import { isInternalPage } from '@shared/internalPages'
import { reportEditing } from './editing'
import { provideMediaPlayback } from './mediaPlayback'
import { prepareWidevine } from './widevine'
import { provideDocumentPip } from './documentPip'
import { reportLiveState } from './liveState'
import { providePrivateImages } from './privateFavicon'
import { boundNotificationQueries } from './notificationQueries'
import { reportPermissionStates } from './permissionStates'
import { provideWebShare } from './webShare'
import { provideWebProtocols } from './webProtocols'
import { installChromeObject } from './chromeObject'
import { provideSwipeNavigation } from './swipeNav'
import { applyWorkerContentPolicy, tabInit } from './tabInit'
import { provideAutofill } from './autofill'
import { providePasskeys } from './passkeys'
import { provideTranslate } from './translate'
import { provideLinkModifiers, provideSharedQuotes, provideTopDrag } from './pageExtras'

// Internal pages (openarc://history, library, settings, extensions) get the app API.
if (process.isMainFrame && isInternalPage(new URL(location.href))) {
  contextBridge.exposeInMainWorld('openarc', {
    invoke: (name: string, payload?: unknown) => ipcRenderer.invoke('action', name, payload),
    on: (event: string, cb: (payload: unknown) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: unknown): void => cb(payload)
      ipcRenderer.on(event, listener)
      return () => { ipcRenderer.removeListener(event, listener) }
    },
    subscribe: () => ipcRenderer.send('subscribe'),
    platform: process.platform
  })
}

// chrome.tabs.insertCSS / removeCSS of a Manifest V2 extension, for this frame (src/main/extapi/tabs.ts).
const extensionCss = new Map<string, string>()
ipcRenderer.on('openarc-extension-css', (_event, token: string, css: string | null, origin: 'user' | 'author') => {
  try {
    const key = extensionCss.get(token)
    if (css === null) {
      if (key !== undefined) webFrame.removeInsertedCSS(key)
      extensionCss.delete(token)
    } else if (key === undefined) extensionCss.set(token, webFrame.insertCSS(css, { cssOrigin: origin }))
  } finally {
    ipcRenderer.send('openarc-extension-css-done', token)
  }
})

// chrome.storage.sync and chrome.storage.managed for content scripts: the shim OpenArc puts in each extension says hello
// here, is told nothing, and from then on its requests arrive as events named by the extension's key, which this side
// learns from the browser and the page never sees (src/main/extensionAccess.ts, src/main/extapi/events.ts).
const contentLinks = new Map<string, Promise<string | null>>()
window.addEventListener('openarc-content-hello', (event) => {
  const id = String((event as CustomEvent).detail ?? '')
  if (!/^[a-p]{32}$/.test(id)) return
  const say = (key: string, message: unknown): void => void window.dispatchEvent(new CustomEvent(`oa${key}r`, { detail: JSON.stringify(message) }))
  const known = contentLinks.get(id)
  if (known) return void known.then((key) => key && say(key, { ready: true }))
  if (contentLinks.size >= 64) return
  const linked: Promise<string | null> = ipcRenderer.invoke('openarc-content-key', id).then(
    (key: string | null) => {
      if (!key) return null
      window.addEventListener(`oa${key}`, (request) => {
        let m: { id?: number; area?: string; method?: string; args?: unknown[]; watch?: boolean }
        try {
          m = JSON.parse(String((request as CustomEvent).detail))
        } catch {
          return
        }
        if (m.watch) return void ipcRenderer.send('openarc-content-storage-watch', id)
        ipcRenderer.invoke('openarc-content-storage', id, m.area, m.method, m.args).then(
          (value) => say(key, { id: m.id, ok: true, value }),
          (err: Error) => say(key, { id: m.id, ok: false, error: String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
        )
      })
      ipcRenderer.on(`openarc-content-storage-changed-${id}`, (_event, changes: unknown, area: string) => say(key, { changes, area }))
      say(key, { ready: true })
      return key
    },
    () => null
  )
  contentLinks.set(id, linked)
})

// An extension that lists `storage` as optional: its content script asks whether the user has granted it, and has to
// know before its next line runs. The answer goes back as an event named by the extension's key, as above.
const permissionLinks = new Set<string>()
window.addEventListener('openarc-content-permissions', (event) => {
  const id = String((event as CustomEvent).detail ?? '')
  if (!/^[a-p]{32}$/.test(id) || (!permissionLinks.has(id) && permissionLinks.size >= 64)) return
  const reply = ipcRenderer.sendSync('openarc-content-permissions', id) as { key: string; storage: boolean } | null
  if (!reply) return
  const say = (storage: boolean): void => void window.dispatchEvent(new CustomEvent(`oa${reply.key}p`, { detail: storage ? '1' : '0' }))
  if (!permissionLinks.has(id)) {
    permissionLinks.add(id)
    ipcRenderer.on(`openarc-content-permissions-${id}`, (_event, storage: boolean) => say(!!storage))
  }
  say(reply.storage)
})

// Wheel events inside embedded documents don't bubble to the top-level page.
provideSwipeNavigation()
applyWorkerContentPolicy()
provideMediaPlayback()
prepareWidevine()
boundNotificationQueries()
reportPermissionStates(reportLiveState())

if (process.argv.includes('--openarc-private') && /^https?:$/.test(location.protocol)) providePrivateImages()
if (process.isMainFrame) {
  ipcRenderer.on('openarc-exit-fullscreen', async () => {
    // A fullscreen page can stack its video on top of another fullscreen element.
    try {
      while (document.fullscreenElement) await document.exitFullscreen()
    } catch {
      // Navigation or Chromium's own Escape handler can finish first.
    }
  })
  if (window.isSecureContext && /^https?:$/.test(location.protocol)) {
    window.addEventListener('drop', event => {
      if (!event.isTrusted || !event.dataTransfer) return
      const paths: string[] = []
      const items = event.dataTransfer.items
      for (let i = 0; i < items.length && paths.length < 128; i++) {
        const item = items[i]
        if (item.kind !== 'file' || !item.webkitGetAsEntry()?.isFile) continue
        const file = item.getAsFile()
        const path = file && webUtils.getPathForFile(file)
        if (path) paths.push(path)
      }
      if (paths.length) ipcRenderer.send('openarc-file-drop', paths)
    }, { capture: true, passive: true })
  }

  // Reveal the hidden sidebar when the pointer touches the window edge.
  let lastEdge = 0
  window.addEventListener(
    'mousemove',
    (e) => {
      if (!e.isTrusted) return
      const side = e.clientX <= 2 ? 'left' : e.clientX >= window.innerWidth - 3 ? 'right' : null
      if (!side) return
      const now = Date.now()
      if (now - lastEdge < 300) return
      lastEdge = now
      ipcRenderer.send('tab-edge', side)
    },
    { passive: true, capture: true }
  )

  reportEditing()
  provideDocumentPip()
  provideWebShare()
  provideWebProtocols()
  providePasskeys()
  provideTranslate()
  provideTopDrag()
  provideSharedQuotes()
  provideLinkModifiers()
}

// Extension pages get their Chrome object from extension-compat.
if (/^(https?|file):$/.test(location.protocol)) {
  try {
    contextBridge.executeInMainWorld({ func: installChromeObject, args: [true] })
  } catch (err) {
    console.error(err)
  }
  provideAutofill(process.isMainFrame && location.protocol === 'https:' ? tabInit() : undefined)
}
