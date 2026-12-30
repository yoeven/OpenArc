import { contextBridge, ipcRenderer } from 'electron'
import { reportFrameActivation, reportUserGestures } from './gesture'
import { provideEmbeddedStorage } from './embeddedStorage'
import './storageProbe'

// Chromium suppresses simple dialogs in cross-origin frames and sandboxed frames without allow-modals.
function canPrompt(): boolean {
  try {
    let frame: Window = window
    while (frame !== frame.top) {
      const element = frame.frameElement
      if (!element) return false
      const sandbox = element.getAttribute('sandbox')
      if (sandbox !== null && !sandbox.toLowerCase().split(/\s+/).includes('allow-modals')) return false
      frame = frame.parent
    }
    return true
  } catch {
    return false
  }
}

function requestPrompt(message: string, initial: string): string | null {
  if (!canPrompt()) return null
  return ipcRenderer.sendSync('web-prompt', message.slice(0, 10240), initial.slice(0, 10240)) ?? null
}

function installPrompt(): void {
  contextBridge.executeInMainWorld({
    func: (ask: typeof requestPrompt) => {
      // Like Chromium's prompt, a method has no constructor or prototype.
      window.prompt = {
        prompt(message = '', initial = '') {
          // Convert in the calling world so objects use their own toString and Symbols throw.
          return ask(`${message}`, `${initial}`)
        }
      }.prompt
    },
    args: [requestPrompt]
  })
}

if (/^(https?|file|about|blob):$/.test(location.protocol)) {
  if (/^(https?|file):$/.test(location.protocol)) reportUserGestures()
  reportFrameActivation()
  provideEmbeddedStorage()
  // Electron 45 restores its throwing prompt in subframes after preload, before document-start.
  if (process.isMainFrame) installPrompt()
  else process.once('document-start', installPrompt)
}
