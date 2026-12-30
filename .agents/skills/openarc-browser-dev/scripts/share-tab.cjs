// Real Chromium display streams between loopback tabs, including Peek and a second window. No desktop sources, devices or network peers.
module.exports = async (req, dir) => {
  const { app, BaseWindow, desktopCapturer, systemPreferences, webContents } = req('electron')
  const flag = key => app.commandLine.hasSwitch(key)
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !flag('user-data-dir') || flag('use-fake-ui-for-media-stream') || flag('use-fake-device-for-media-stream')) throw Error('Requires an isolated development process without fake capture')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const overlay = view('overlay')
  const call = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const invoke = (...args) => call(shell, ...args)
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Requires a blank profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 150; i++) {
      const result = await read()
      if (result) return result
      await wait(50)
    }
    throw Error('Timeout waiting for ' + label)
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" })
    const title = { '/other': 'Other profile', '/little': 'Little window', '/private': 'Private page', '/preview': 'Peek presenter', '/shared': 'Shared presenter' }[request.url] ?? 'Local presenter'
    response.end(request.url === '/source'
      ? '<!doctype html><title>Local green slide</title><style>html{background:#20cf44}</style>'
      : '<!doctype html><title>' + title + '</title><video muted autoplay></video>')
  })
  const checks = {}
  const samples = {}
  const originalSources = desktopCapturer.getSources
  const originalStatus = systemPreferences.getMediaAccessStatus
  const noSources = async () => []
  const status = kind => kind === 'screen' ? 'granted' : originalStatus.call(systemPreferences, kind)
  let page
  try {
    desktopCapturer.getSources = noSources
    systemPreferences.getMediaAccessStatus = status
    if (desktopCapturer.getSources !== noSources || systemPreferences.getMediaAccessStatus !== status) throw Error('Desktop source isolation unavailable')
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    const load = async (path, title, sender = shell) => {
      const url = base + path
      const id = await call(sender, 'tab.new', { url })
      return until(async () => {
        const tab = (await call(sender, 'state.get')).tabs[id]
        const wc = tab?.webContentsId && webContents.fromId(tab.webContentsId)
        return wc && wc.getURL() === url && !wc.isLoading() && wc.getTitle() === title && wc
      }, path)
    }
    const slide = await load('/source', 'Local green slide')
    const blocker = async () => (await invoke('browser.tabMemory')).tabs.find(t => t.url === base + '/source')?.sleepBlocker
    page = await load('/presenter', 'Local presenter')
    page.debugger.attach('1.3')
    await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const capture = async (audio, hold) => {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio })
      const video = document.querySelector('video')
      const result = {}
      let context
      try {
        const track = stream.getVideoTracks()[0]
        result.surface = track.getSettings().displaySurface
        result.audio = stream.getAudioTracks().map(t => t.readyState)
        if (result.surface !== 'browser') return result
        const sound = stream.getAudioTracks()[0]
        const initialFrames = sound?.stats.deliveredFrames
        let analyser, samples
        if (sound) {
          context = new AudioContext({ sinkId: { type: 'none' } })
          analyser = context.createAnalyser()
          context.createMediaStreamSource(stream).connect(analyser).connect(context.destination)
          samples = new Float32Array(analyser.fftSize)
          await context.resume()
        }
        video.srcObject = stream
        const ctx = document.createElement('canvas').getContext('2d')
        const start = performance.now()
        while (performance.now() - start < 5000) {
          if (sound) {
            result.frames = sound.stats.deliveredFrames - initialFrames
            analyser.getFloatTimeDomainData(samples)
            result.signal = samples.some(sample => Math.abs(sample) > 0.001)
          }
          if (video.readyState >= 2 && video.videoWidth > 0) {
            ctx.drawImage(video, 0, 0, 1, 1)
            const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
            if (g > 150 && r < 90 && b < 120) result.slide = true
            if (result.slide && (!sound || (result.frames > 0 && result.signal))) {
              if (hold) await new Promise(resolve => {
                const timer = setTimeout(resolve, 7500)
                window.releaseSlide = () => {
                  clearTimeout(timer)
                  resolve()
                }
              })
              break
            }
          }
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        return result
      } finally {
        for (const track of stream.getTracks()) track.stop()
        video.srcObject = null
        await context?.close()
        result.stopped = !stream.active
      }
    }
    const source = 'document.querySelector(\'.share-dialog:not([inert]) button[title="Local green slide"]\')'
    const toggle = 'document.querySelector(\'.share-dialog:not([inert]) input[type="checkbox"]\')'
    const exercise = async (name, audio, allow, cancel = false, picker = overlay) => {
      const ui = js => picker.executeJavaScript(js)
      const ownerId = Number(new URL(picker.getURL()).searchParams.get('windowId'))
      const owner = BaseWindow.getAllWindows().find(win => win.id === ownerId)
      const attached = () => owner.contentView.children.some(v => v.webContents === picker && v.getVisible())
      const settled = page.executeJavaScript('(' + capture.toString() + ')(' + audio + ',' + (name === 'silent') + ').catch(e => ({error:e.name, message:e.message}))', true)
      await until(() => attached() && ui('!!document.querySelector(".share-dialog:not([inert]) .share-panel[data-type=tab]")'), name + ' tab chooser')
      if (name === 'peek' || name === 'second') {
        const titles = await ui('Array.from(document.querySelectorAll(".share-dialog:not([inert]) .share-sources button"), b => b.title).sort()')
        samples[name + 'Sources'] = titles
        checks[name + 'Scope'] = titles.join('|') === 'Local green slide|Local presenter'
        if (!checks[name + 'Scope']) cancel = true
      } else await until(() => ui('!!' + source), 'tab chooser')
      if (!cancel) {
        await ui(source + '.click()')
        await wait(100)
        checks[name + 'Toggle'] = await ui(audio ? toggle + '?.checked === true' : '!' + toggle)
        if (audio && !allow) await ui(toggle + '.click()')
        if (dir && name === 'silent') req('node:fs').writeFileSync(dir + '/share-tab.png', await require('./capture-view.cjs')(overlay))
      }
      const label = cancel ? '/^Cancel$/' : '/^Share( with Audio)?$/i'
      await ui(`[...document.querySelectorAll('.share-dialog:not([inert]) button')].find(b => !b.disabled && ${label}.test(b.textContent.trim())).click()`)
      if (name === 'silent') {
        await until(() => page.executeJavaScript('!!window.releaseSlide'), 'active green slide')
        try {
          checks.activeSource = slide.isBeingCaptured() && await blocker() === 'screen sharing'
          checks.keptAlive = await invoke('browser.unloadTab', {}) === 0 && !slide.isDestroyed() && slide.isBeingCaptured()
        } finally {
          await page.executeJavaScript('window.releaseSlide()')
        }
      }
      const result = await Promise.race([settled, wait(9500).then(() => ({ timeout: true }))])
      if (name === 'silent') checks.releasedSource = await until(async () => !slide.isBeingCaptured() && await blocker() === null, 'release after stop')
      samples[name] = result
      // A detached overlay can suspend the DOM exit animation. Peek keeps the same native overlay attached.
      await until(() => name === 'peek' ? ui('!document.querySelector(".share-dialog:not([inert])")') : !attached(), name + ' chooser dismissal')
      if (cancel) {
        checks[name] = result.error === 'NotAllowedError' && !result.surface
        return
      }
      checks[name + 'Slide'] = result.surface === 'browser' && result.slide === true
      checks[name + 'Audio'] = allow ? result.audio?.length === 1 && result.audio[0] === 'live' : result.audio?.length === 0
      checks[name + 'Stopped'] = result.stopped === true
    }
    await exercise('silent', true, false)
    const winId = Number(new URL(shell.getURL()).searchParams.get('windowId'))
    const { activeSpaceId, focusedTabId } = (await state()).windows[winId]
    for (const permission of ['camera', 'microphone']) await invoke('site.setPermission', { tabId: focusedTabId, permission, setting: 'block' })
    const permissions = () => page.executeJavaScript(`Promise.all(['camera', 'microphone', 'display-capture'].map(async name => (await navigator.permissions.query({ name })).state))`)
    samples.beforeShare = await permissions()
    checks.independentPermissions = samples.beforeShare.join() === 'denied,denied,prompt'
    await exercise('videoOnly', false, false)
    // Chromium keeps routing a muted tab's audio to the capture stream. Never play the test signal locally.
    if (!slide.isAudioMuted() || !page.isAudioMuted()) throw Error('Requires muted fixture tabs')
    await slide.executeJavaScript(`(async () => {
      const context = new AudioContext()
      window.closeSignal = () => context.close()
      const source = context.createOscillator()
      const gain = context.createGain()
      gain.gain.value = 0.02
      source.connect(gain).connect(context.destination)
      source.start()
      source.stop(context.currentTime + 15)
      await context.resume()
    })()`, true)
    try {
      await exercise('withAudio', true, true)
      checks.withAudioSignal = samples.withAudio.frames > 0 && samples.withAudio.signal === true
      checks.stillMuted = slide.isAudioMuted() && page.isAudioMuted()
    } finally {
      await slide.executeJavaScript('window.closeSignal()')
    }
    await exercise('cancel', true, false, true)
    samples.afterShare = await permissions()
    checks.noPersistentGrant = samples.afterShare.join() === 'denied,denied,prompt'

    const parent = page
    parent.debugger.detach()
    const profileId = await invoke('profile.new', { name: 'Other presenter' })
    await invoke('space.new', { name: 'Other presenter', profileId })
    const other = await load('/other', 'Other profile')
    await invoke('space.activate', { spaceId: activeSpaceId })
    await invoke('tab.activate', { tabId: focusedTabId })
    await invoke('app.openLittleArc', { url: base + '/little' })
    const little = await until(() => webContents.getAllWebContents().find(w => w.getURL() === base + '/little' && !w.isLoading()), 'Little OpenArc page')
    await invoke('app.newWindow', { incognito: true })
    const privateShell = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()), 'Incognito window')
    const privatePage = await load('/private', 'Private page', privateShell)
    checks.scopeFixtures = other.session !== parent.session && little.session === parent.session && !privatePage.session.isPersistent()
    await invoke('peek.open', { url: base + '/preview' })
    const previewId = (await state()).windows[winId].peekTabId
    page = await until(async () => {
      const wc = webContents.fromId((await state()).tabs[previewId]?.webContentsId ?? -1)
      return wc && wc.getTitle() === 'Peek presenter' && !wc.isLoading() && wc
    }, 'Peek presenter')
    page.setBackgroundThrottling(false)
    page.debugger.attach('1.3')
    await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await exercise('peek', false, false)
    checks.peekReturned = (await state()).windows[winId].peekTabId === previewId && !parent.isDestroyed() && page.session === parent.session
    page.debugger.detach()
    await invoke('peek.close')
    checks.parentRestored = await until(async () => {
      const win = (await state()).windows[winId]
      return !win.peekTabId && win.focusedTabId === focusedTabId && !parent.isDestroyed()
    }, 'presenter after closing Peek')

    // A fresh Today page can be selected independently even if the previous presenter still has recent audio.
    const firstPresenter = await load('/shared', 'Shared presenter')
    const rowId = (await state()).windows[winId].focusedTabId
    const existing = new Set(webContents.getAllWebContents())
    await invoke('command.run', { id: 'window.new' })
    const secondView = kind => until(() => webContents.getAllWebContents().find(w =>
      !existing.has(w) && URL.parse(w.getURL())?.searchParams.get('view') === kind && !w.isLoading()), 'second ' + kind)
    const secondShell = await secondView('shell')
    const secondOverlay = await secondView('overlay')
    await call(secondShell, 'overlay.close')
    await call(secondShell, 'tab.activate', { tabId: rowId })
    page = await until(async () => {
      const tab = (await call(secondShell, 'state.get')).tabs[rowId]
      const peer = tab?.webContentsId && webContents.fromId(tab.webContentsId)
      return peer && peer !== firstPresenter && peer.getURL() === base + '/shared' && !peer.isLoading() && peer
    }, 'independent presenter document')
    page.setBackgroundThrottling(false)
    page.debugger.attach('1.3')
    await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await exercise('second', false, false, false, secondOverlay)
    const original = await state()
    checks.originalIntact = !firstPresenter.isDestroyed() && original.windows[winId].focusedTabId === rowId && original.tabs[rowId].webContentsId === firstPresenter.id
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    desktopCapturer.getSources = originalSources
    systemPreferences.getMediaAccessStatus = originalStatus
    server.close()
    server.closeAllConnections()
  }
}
