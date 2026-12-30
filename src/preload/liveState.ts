import { contextBridge, ipcRenderer } from 'electron'
import type { PageLiveState, ScreenCaptureStart } from '@shared/types'

function screenCaptureStarted(result: ScreenCaptureStart): void {
  if (process.platform === 'darwin') ipcRenderer.send('screen-capture-start', result)
}

// A site's document PiP has its own MediaDevices prototype, but isn't a tab.
export function reportDisplayCapture(): void {
  contextBridge.executeInMainWorld({ func: installPageHooks, args: [null, false, screenCaptureStarted] })
}

/**
 * Reports camera/mic capture, screen sharing, device connections, Picture in Picture and unsubmitted form
 * edits to the main process. The page's capture hooks receive a private callback for activity flags.
 */
export function reportLiveState(): ((camera: string, microphone: string) => void) | undefined {
  const child = window.top !== window
  if (child) {
    watchDraft(() => ipcRenderer.send('tab-live-state', 'frame-draft'))
    // Only the browser can request a sample, after it checks the whole ancestor chain.
    ipcRenderer.on('openarc-check-frame-storage', async (_event, id: number, origin: string, checkQuota: boolean) => {
      let stored: boolean | null = null
      let transient = false
      let quota: boolean | undefined
      if (window.origin === origin && !(window as Window & { credentialless?: boolean }).credentialless) {
        if (checkQuota && window.isSecureContext) {
          try {
            const { usage, usageDetails } = await navigator.storage.estimate() as StorageEstimate & { usageDetails?: { caches?: number } }
            // A deleted cache can still count toward usage while a handle is live.
            if (typeof usage === 'number') quota = usage > 0 && (usageDetails?.caches !== usage || (await caches.keys()).length > 0)
          } catch {}
        }
        try { stored = localStorage.length > 0 } catch {}
        try { transient = sessionStorage.length > 0 } catch {}
      }
      try {
        ipcRenderer.send('openarc-frame-storage', id, stored, transient, quota)
      } catch {
        // A navigation may detach the frame during the quota check.
      }
    })
    if (!window.isSecureContext || !/^https?:\/\//.test(window.origin)) return
  } else if (location.protocol === 'http:' || location.protocol === 'https:') {
    watchScrollOnHide()
    const checkStorage = (): void => {
      try {
        const sampledAt = Date.now()
        ipcRenderer.send('openarc-local-storage', localStorage.length > 0, sampledAt)
      } catch {
        // Storage may be blocked for this document.
      }
    }
    ipcRenderer.on('openarc-check-local-storage', (_event, origin: string) => {
      if (location.origin === origin) checkStorage()
    })
    document.addEventListener('visibilitychange', event => {
      if (event.isTrusted && document.hidden) checkStorage()
    })
  }
  const state: PageLiveState = { capturing: false, camera: false, microphone: false, sharing: false, rtcMedia: false, device: false, pip: false, formEdited: false }
  let sent = JSON.stringify(state)
  const flush = (): void => {
    const next = JSON.stringify(state)
    if (next === sent) return
    sent = next
    ipcRenderer.send('tab-live-state', state, window.origin)
  }

  const capture = (camera: boolean, microphone: boolean, sharing: boolean, device: boolean, rtcMedia: boolean): void => {
    state.camera = camera === true
    state.microphone = microphone === true
    state.capturing = state.camera || state.microphone
    state.sharing = sharing === true
    state.rtcMedia = rtcMedia === true
    state.device = device === true
    flush()
  }
  const updateMedia = contextBridge.executeInMainWorld({ func: installPageHooks, args: [capture, window.isSecureContext, screenCaptureStarted] })
  if (child) return updateMedia

  watchDraft(() => {
    state.formEdited = true
    flush()
  })
  const onPip = (): void => {
    state.pip = !!document.pictureInPictureElement
    flush()
  }
  document.addEventListener('enterpictureinpicture', onPip, true)
  document.addEventListener('leavepictureinpicture', onPip, true)
  return updateMedia
}

// Chromium writes PageState every five seconds. A manual unload can beat that write.
function watchScrollOnHide(): void {
  let sent = false
  document.addEventListener('visibilitychange', event => {
    if (!event.isTrusted || !document.hidden) return
    const save = !location.hash && history.scrollRestoration === 'auto' && !!(scrollX || scrollY)
    if (save || sent) ipcRenderer.send('openarc-hidden-scroll', save ? scrollX : 0, save ? scrollY : 0)
    sent = save
  })
  ipcRenderer.once('openarc-restore-scroll', (_event, url: string, x: number, y: number) => {
    if (location.href !== url || location.hash || history.scrollRestoration !== 'auto' || navigator.userActivation.hasBeenActive || scrollX || scrollY) return
    window.scrollTo({ left: x, top: y, behavior: 'instant' })
  })
}

// Only the first trusted edit matters. A cancelled submit can leave the draft alive.
function watchDraft(mark: () => void): void {
  const editable = (event: Event): boolean => {
    const el = event.composedPath()[0]
    if (el instanceof HTMLInputElement) return !['button', 'submit', 'reset', 'image', 'hidden', 'search', 'range', 'color'].includes(el.type)
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true
    // A closed shadow tree exposes its host, but the text edit remains an InputEvent.
    return (el instanceof HTMLElement && el.isContentEditable) || (event instanceof InputEvent && !!event.inputType)
  }
  const onEdit = (event: Event): void => {
    if (!event.isTrusted || (event.type === 'input' && !editable(event))) return
    document.removeEventListener('input', onEdit, true)
    document.removeEventListener('focusin', onFocus, true)
    mark()
  }
  const onFocus = (event: Event): void => {
    const el = event.composedPath()[0]
    if (!el || !('editContext' in el) || !(el.editContext instanceof EventTarget)) return
    const context = el.editContext
    context.addEventListener('textupdate', onEdit, { once: true })
    document.addEventListener('focusout', () => context.removeEventListener('textupdate', onEdit), { capture: true, once: true })
  }
  document.addEventListener('input', onEdit, true)
  document.addEventListener('focusin', onFocus, true)
}

/** Runs in the page's main world; must be self-contained. */
function installPageHooks(capture: ((camera: boolean, microphone: boolean, sharing: boolean, device: boolean, rtcMedia: boolean) => void) | null, trackDevices: boolean, screenCaptureStarted: (result: ScreenCaptureStart) => void): (camera: string, microphone: string) => void {
  const tracks = { capture: new Set<MediaStreamTrack>(), share: new Set<MediaStreamTrack>() }
  const receiving = new Set<WeakRef<RTCPeerConnection>>()
  const remoteTracks = new WeakSet<MediaStreamTrack>()
  const PeerConnection = window.RTCPeerConnection
  const peer = PeerConnection?.prototype
  const getReceivers = peer?.getReceivers
  const connections = new Map<object, () => void>()
  let last = 0
  let timer: ReturnType<typeof setInterval> | null = null
  const readyState = window.MediaStreamTrack && Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'readyState')?.get
  const kind = window.MediaStreamTrack && Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'kind')?.get
  const { addEventListener, removeEventListener, dispatchEvent } = EventTarget.prototype
  const TrackEvent = Event
  const ended = (track: MediaStreamTrack): boolean => readyState?.call(track) === 'ended'
  const trackKind = (track: MediaStreamTrack): string => kind?.call(track)
  const report = (): void => {
    for (const set of [tracks.capture, tracks.share]) for (const t of set) if (ended(t)) {
      set.delete(t)
      removeEventListener.call(t, 'ended', report)
    }
    for (const ref of receiving) {
      const pc = ref.deref()
      if (pc?.connectionState !== 'connected' || !getReceivers.call(pc).some(({ track }) => remoteTracks.has(track) && !track.muted && !ended(track))) receiving.delete(ref)
    }
    const rtcMedia = receiving.size > 0
    // A stop borrowed from another realm and RTCPeerConnection.close() need not emit events.
    if (rtcMedia || tracks.capture.size || tracks.share.size) timer ??= setInterval(report, 1000)
    else if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    const camera = [...tracks.capture].some(t => trackKind(t) === 'video')
    const microphone = [...tracks.capture].some(t => trackKind(t) === 'audio')
    const sharing = tracks.share.size > 0
    const device = connections.size > 0
    const flags = Number(camera) | Number(microphone) << 1 | Number(sharing) << 2 | Number(device) << 3 | Number(rtcMedia) << 4
    if (flags === last) return
    last = flags
    capture?.(camera, microphone, sharing, device, rtcMedia)
  }
  if (capture && typeof peer?.setRemoteDescription === 'function' && typeof getReceivers === 'function') {
    const observed = new WeakSet<RTCPeerConnection>()
    // Preserve the native method's arity, legacy callbacks and promise identity for WebRTC adapters.
    peer.setRemoteDescription = new Proxy(peer.setRemoteDescription, {
      apply(describe, pc: RTCPeerConnection, args) {
        const result = Reflect.apply(describe, pc, args)
        if (!(pc instanceof PeerConnection) || observed.has(pc)) return result
        observed.add(pc)
        const ref = new WeakRef(pc)
        const update = (): void => {
          receiving.add(ref)
          report()
        }
        addEventListener.call(pc, 'connectionstatechange', update)
        addEventListener.call(pc, 'track', (event: Event) => {
          const track = (event as RTCTrackEvent).track
          if (!track) return
          if (!remoteTracks.has(track)) {
            remoteTracks.add(track)
            for (const name of ['unmute', 'mute', 'ended']) addEventListener.call(track, name, update)
          }
          update()
        })
        return result
      }
    })
  }
  const remember = (track: MediaStreamTrack, set: Set<MediaStreamTrack>): void => {
    if (ended(track) || set.has(track)) return
    set.add(track)
    addEventListener.call(track, 'ended', report)
  }
  const getTracks = window.MediaStream?.prototype.getTracks
  const watch = (stream: MediaStream, set: Set<MediaStreamTrack>): MediaStream => {
    for (const t of getTracks.call(stream)) remember(t, set)
    report()
    return stream
  }
  const stop = window.MediaStreamTrack?.prototype.stop
  let permissions: Record<string, string> = {}
  const revoked = (track: MediaStreamTrack): boolean => permissions[trackKind(track)] === 'denied' || permissions[trackKind(track)] === 'prompt'
  const md = window.MediaDevices?.prototype
  if (capture && (typeof md?.getUserMedia === 'function' || typeof md?.getDisplayMedia === 'function')) {
    // stop() never emits ended. Publish the transition before a replacement track can hide it.
    MediaStreamTrack.prototype.stop = function () {
      stop.call(this)
      if (receiving.size || tracks.capture.has(this) || tracks.share.has(this)) report()
    }
    // A clone keeps the device running even when the original track has been stopped.
    const trackClone = MediaStreamTrack.prototype.clone
    const streamClone = MediaStream.prototype.clone
    const rememberClone = (track: MediaStreamTrack, clone: MediaStreamTrack): void => {
      if (tracks.capture.has(track)) remember(clone, tracks.capture)
      if (tracks.share.has(track)) remember(clone, tracks.share)
    }
    MediaStreamTrack.prototype.clone = function () {
      const clone = trackClone.call(this)
      rememberClone(this, clone)
      return clone
    }
    MediaStream.prototype.clone = function () {
      const clone = streamClone.call(this)
      const copies = getTracks.call(clone)
      getTracks.call(this).forEach((track, i) => rememberClone(track, copies[i]))
      return clone
    }
  }
  if (capture && md?.getUserMedia) {
    const original = md.getUserMedia
    md.getUserMedia = function (this: MediaDevices, ...args: Parameters<MediaDevices['getUserMedia']>) {
      const before = permissions
      return original.apply(this, args).then((s) => {
        // Consent may change while Chromium opens the device.
        if (permissions !== before && getTracks.call(s).some(revoked)) {
          for (const track of getTracks.call(s)) stop.call(track)
          throw new DOMException('Permission denied', 'NotAllowedError')
        }
        return watch(s, tracks.capture)
      })
    }
  }
  if (md?.getDisplayMedia) {
    const original = md.getDisplayMedia
    const getSettings = window.MediaStreamTrack?.prototype.getSettings
    const removeTrack = window.MediaStream.prototype.removeTrack
    md.getDisplayMedia = function (this: MediaDevices, ...args: Parameters<MediaDevices['getDisplayMedia']>) {
      return original.apply(this, args).then((s) => {
        if (capture) watch(s, tracks.share)
        // An already-ended Core Audio track can make a call negotiate audio that will never arrive.
        try {
          const tracks = getTracks.call(s)
          const audio = tracks.find(t => trackKind(t) === 'audio')
          const video = tracks.find(t => trackKind(t) === 'video')
          const surface = video && !ended(video) && getSettings.call(video).displaySurface
          if (surface === 'monitor' && (!audio || ended(audio))) {
            if (audio) removeTrack.call(s, audio)
            // Only main knows whether the user actually selected system audio for this screen.
            screenCaptureStarted('audio-unavailable')
          } else if (surface === 'monitor' || surface === 'window') {
            screenCaptureStarted('started')
          }
        } catch {
          // Reporting a failed audio track must never interrupt video.
        }
        return s
      }, (error: unknown) => {
        // Electron maps the picker's null reply to INVALID_DISPLAY_CAPTURE_CONSTRAINTS.
        if (error instanceof DOMException && error.name === 'AbortError' && error.message === 'Invalid capture constraints') {
          throw new DOMException('Permission denied', 'NotAllowedError')
        }
        if (error instanceof DOMException && (error.name === 'NotReadableError' ||
          (error.name === 'NotAllowedError' && error.message === 'Permission denied by system') ||
          (error.name === 'AbortError' && error.message === 'Timeout starting video source'))) {
          try { screenCaptureStarted('failed') } catch {}
        }
        throw error
      })
    }
  }
  // A chooser result is a permission. A previously permitted device can open with no chooser at all.
  type Device = EventTarget & { device?: EventTarget }
  const w = window as unknown as Record<string, { prototype: Record<string, (this: Device, ...args: unknown[]) => unknown> } | undefined>
  const release = (device: Device): void => {
    const detach = connections.get(device)
    if (!detach) return
    connections.delete(device)
    detach()
    report()
  }
  if (trackDevices) for (const api of ['USBDevice', 'HIDDevice', 'SerialPort', 'BluetoothRemoteGATTServer']) {
    const proto = w[api]?.prototype
    const bluetooth = api === 'BluetoothRemoteGATTServer'
    const service = api === 'USBDevice' ? 'usb' : api === 'HIDDevice' ? 'hid' : null
    const method = bluetooth ? 'connect' : 'open'
    const open = proto?.[method]
    if (!proto || !open) continue
    proto[method] = function (...args) {
      const pending = open.apply(this, args) as Promise<unknown>
      return pending.then(result => {
        if (connections.has(this)) return result
        let source: EventTarget | undefined
        const event = bluetooth ? 'gattserverdisconnected' : 'disconnect'
        const disconnected = (e: Event & { device?: Device }): void => {
          if (!service || e.device === this) release(this)
        }
        try {
          source = service ? (navigator as unknown as Record<string, EventTarget>)[service] : bluetooth ? this.device : this
          if (source) addEventListener.call(source, event, disconnected)
        } catch {
          // A page can replace its navigator properties. Preserve the open result and track explicit close.
          source = undefined
        }
        connections.set(this, () => { if (source) removeEventListener.call(source, event, disconnected) })
        report()
        return result
      })
    }
    for (const name of bluetooth ? ['disconnect'] : ['close', 'forget']) {
      const close = proto[name]
      if (!close) continue
      proto[name] = function (...args) {
        const result = close.apply(this, args)
        if (name === 'disconnect') {
          release(this)
          return result
        }
        return (result as Promise<unknown>).then(value => {
          release(this)
          return value
        })
      }
    }
  }
  return (camera, microphone) => {
    permissions = { video: camera, audio: microphone }
    if (!tracks.capture.size) return
    // Stop every clone before any site's ended handler can use a still-live sibling.
    const stopping = [...tracks.capture].filter(track => !ended(track) && revoked(track))
    for (const track of stopping) stop.call(track)
    report()
    for (const track of stopping) dispatchEvent.call(track, new TrackEvent('ended'))
  }
}
