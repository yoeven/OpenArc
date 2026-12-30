import { contextBridge } from 'electron'

// Chromium does not expose its MediaController to Electron. Remember successful site registrations in the frame that owns them.
export function provideMediaPlayback(): void {
  if (!navigator.mediaSession || location.protocol === 'openarc:' || location.protocol === 'chrome-extension:') return
  try {
    contextBridge.executeInMainWorld({ func: installPlaybackActions })
  } catch {
    // Restricted documents can still use the regular HTML media controls.
  }
}

function installPlaybackActions(): void {
  const session = navigator.mediaSession
  const set = session.setActionHandler
  const actions = new Map<MediaSessionAction, MediaSessionActionHandler>()
  session.setActionHandler = function (this: MediaSession, name: MediaSessionAction, handler: MediaSessionActionHandler | null) {
    set.call(this, name, handler)
    if (this !== session || !['play', 'pause', 'nexttrack', 'previoustrack'].includes(name)) return
    if (handler) actions.set(name, handler)
    else actions.delete(name)
  }
  // These events never cross into the browser process. The site can only invoke its own actions.
  window.addEventListener('openarc-media-action', event => {
    const { action, check } = (event as CustomEvent).detail ?? {}
    const handler = actions.get(action)
    if (!handler) return
    event.preventDefault()
    if (!check) handler({ action })
  })
}
