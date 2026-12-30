// Serve the same page to reference browsers with node web-platform.cjs. No calls to request permissions.
async function inspectPlatform() {
  const probes = {
    navigation: 'navigation NavigationHistoryEntry history.pushState URLPattern scheduler.postTask document.startViewTransition document.prerendering navigator.windowControlsOverlay',
    interaction: 'alert prompt confirm print open find matchMedia PointerEvent TouchEvent DragEvent InputEvent EditContext CustomElementRegistry HTMLDialogElement HTMLInputElement.prototype.showPicker HTMLElement.prototype.showPopover PopStateEvent',
    storage: 'indexedDB localStorage sessionStorage cookieStore caches navigator.storage.getDirectory navigator.storage.persist navigator.locks navigator.serviceWorker document.requestStorageAccess document.hasStorageAccess FileSystemHandle showOpenFilePicker showDirectoryPicker showSaveFilePicker',
    networking: 'fetch EventSource WebSocket WebTransport URL.createObjectURL CompressionStream DecompressionStream BroadcastChannel MessageChannel navigator.sendBeacon navigator.connection navigator.onLine navigator.registerProtocolHandler',
    compute: 'WebAssembly WebAssembly.Suspending SharedArrayBuffer Atomics.waitAsync Worker SharedWorker Worklet OffscreenCanvas WebGL2RenderingContext navigator.gpu AudioWorkletNode ImageDecoder VideoDecoder VideoEncoder AudioDecoder AudioEncoder',
    privacy: 'isSecureContext crypto.subtle navigator.credentials PublicKeyCredential IdentityCredential navigator.permissions PermissionsPolicy document.featurePolicy navigator.userAgentData',
    permissions: 'Notification PushManager ServiceWorkerRegistration.prototype.showNotification ServiceWorkerRegistration.prototype.getNotifications SyncManager PeriodicSyncManager BackgroundFetchManager navigator.clipboard.read navigator.clipboard.write ClipboardItem navigator.geolocation navigator.wakeLock IdleDetector getScreenDetails queryLocalFonts EyeDropper navigator.share navigator.canShare navigator.keyboard.lock',
    devices: 'navigator.mediaDevices.getUserMedia navigator.mediaDevices.getDisplayMedia navigator.mediaDevices.selectAudioOutput navigator.serial navigator.usb navigator.hid navigator.bluetooth navigator.requestMIDIAccess navigator.getGamepads navigator.xr navigator.presentation navigator.contacts AbsoluteOrientationSensor Accelerometer Gyroscope Magnetometer NDEFReader',
    media: 'RTCPeerConnection RTCDataChannel MediaStreamTrack ScreenDetailed CaptureController CropTarget RestrictionTarget MediaRecorder MediaSource MediaStreamTrackProcessor navigator.mediaSession navigator.requestMediaKeySystemAccess documentPictureInPicture HTMLVideoElement.prototype.requestPictureInPicture Element.prototype.requestFullscreen Element.prototype.requestPointerLock HTMLMediaElement.prototype.setSinkId SpeechRecognition webkitSpeechRecognition speechSynthesis',
    commerce: 'PaymentRequest PaymentResponse PaymentManager DigitalCredential LaunchQueue navigator.getInstalledRelatedApps BeforeInstallPromptEvent'
  }
  const exposed = {}
  for (const [group, paths] of Object.entries(probes)) {
    exposed[group] = {}
    for (const path of paths.split(' ')) {
      try {
        exposed[group][path] = path.split('.').reduce((value, key) => value?.[key], window) != null
      } catch (error) {
        exposed[group][path] = error.name
      }
    }
  }
  const statuses = {}
  const names = 'geolocation notifications camera microphone persistent-storage midi clipboard-read clipboard-write background-sync background-fetch periodic-background-sync screen-wake-lock idle-detection local-fonts window-management display-capture storage-access top-level-storage-access captured-surface-control local-network loopback-network local-network-access speaker-selection keyboard-lock pointer-lock accelerometer gyroscope magnetometer payment-handler system-wake-lock nfc web-app-installation'.split(' ')
  const descriptors = names.map(name => ({ name })).concat([{ name: 'push', userVisibleOnly: true }, { name: 'midi', sysex: true }, { name: 'camera', panTiltZoom: true }, { name: 'fullscreen', allowWithoutGesture: true }])
  await Promise.all(descriptors.map(async descriptor => {
    const key = descriptor.sysex ? 'midi-sysex' : descriptor.panTiltZoom ? 'camera-ptz' : descriptor.name
    let timer
    try {
      statuses[key] = await Promise.race([
        navigator.permissions.query(descriptor).then(result => result.state),
        new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 3500) })
      ])
    } catch (error) {
      statuses[key] = error.name
    } finally {
      clearTimeout(timer)
    }
  }))
  return {
    chromium: navigator.userAgentData?.brands.find(entry => entry.brand === 'Chromium')?.version,
    exposed,
    statuses: Object.fromEntries(Object.entries(statuses).sort()),
    allowed: document.featurePolicy?.allowedFeatures().sort(),
    firstPartyStorage: await document.hasStorageAccess(),
    secure: isSecureContext, privateBridgeExposed: !!(window.openarc || window.require || window.process?.versions?.electron)
  }
}

function fixture(http) {
  return http.createServer((request, response) => {
    if (request.url === '/tiny') return response.writeHead(200, { 'Content-Type': 'text/plain' }).end('abc')
    if (request.url === '/worker.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript' })
      return response.end(`
        self.addEventListener('message', event => event.waitUntil((async () => {
          const native = 'backgroundFetch' in self.registration
          const body = native ? null : await fetch('/tiny').then(response => response.text())
          event.ports[0].postMessage({ native, body, sync: 'sync' in self.registration })
        })()))
      `)
    }
    if (request.url !== '/' && request.url !== '/parent') return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; worker-src 'self'" })
    response.end(`<!doctype html><meta charset="utf-8"><title>OpenArc platform</title><pre>Checking API exposure and permission queries…</pre>
      <script>window.inventory = (${inspectPlatform})().then(result => {
        document.querySelector('pre').textContent = JSON.stringify(result, null, 2)
        document.title = 'OpenArc platform results'
        return result
      })</script>`)
  })
}

if (require.main === module) {
  const server = fixture(require('node:http'))
  server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/'))
}

module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const server = fixture(req('node:http'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const id = await invoke('tab.new', { url })
    let page
    for (let i = 0; i < 150; i++) {
      const wcId = (await invoke('state.get')).tabs[id]?.webContentsId
      const candidate = wcId && webContents.fromId(wcId)
      if (candidate && candidate.getURL() === url && !candidate.isLoadingMainFrame()) {
        page = candidate
        break
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (!page) throw Error('Platform inventory page did not load')
    const inventory = await page.executeJavaScript('window.inventory')
    if (!inventory?.exposed || !inventory.statuses) throw Error('Missing platform inventory')
    const exposed = Object.assign({}, ...Object.values(inventory.exposed))
    const worker = await page.executeJavaScript(`(async () => {
      const reg = await navigator.serviceWorker.register('/worker.js')
      const channel = new MessageChannel()
      let timer
      try {
        const result = await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Feature detection in worker timed out')), 10000)
          channel.port1.onmessage = event => resolve(event.data)
          navigator.serviceWorker.ready.then(ready => ready.active.postMessage('check', [channel.port2])).catch(reject)
        })
        return { ...result, page: 'backgroundFetch' in reg }
      } finally {
        clearTimeout(timer)
        channel.port1.close()
        await reg.unregister()
      }
    })()`)
    const checks = {
      backgroundFallback: !worker.page && !worker.native && worker.body === 'abc',
      signInFallback: await page.executeJavaScript(`!('IdentityCredential' in window) && typeof navigator.credentials?.get === 'function' && 'PublicKeyCredential' in window`),
      unrelatedSyncExposed: worker.sync,
      secure: inventory.secure,
      isolated: !inventory.privateBridgeExposed,
      settled: !Object.values(inventory.statuses).includes('timeout'),
      getters: Object.values(exposed).every(value => typeof value === 'boolean'),
      displayPickerRequired: inventory.statuses['display-capture'] === 'prompt',
      firstPartyData: !inventory.firstPartyStorage || inventory.statuses['storage-access'] === 'granted',
      visiblePush: inventory.statuses.push === inventory.statuses.notifications,
      freshConsent: ['camera', 'microphone', 'geolocation', 'notifications', 'clipboard-read'].every(name => inventory.statuses[name] === 'prompt'),
      required: ['alert', 'prompt', 'confirm', 'open', 'print', 'indexedDB', 'navigator.serviceWorker', 'WebAssembly', 'Worker', 'WebGL2RenderingContext', 'WebSocket', 'navigator.mediaDevices.getDisplayMedia', 'RTCPeerConnection', 'navigator.credentials', 'Notification'].every(api => exposed[api] === true)
    }
    return { checks, inventory, worker, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
