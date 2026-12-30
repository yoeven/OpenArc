// Disposable macOS development process with --use-fake-device-for-media-stream. Never use real capture hardware.
module.exports = async (req, dir) => {
  const { app, BaseWindow, systemPreferences: os, webContents } = req('electron')
  const flag = (key) => app.commandLine.hasSwitch(key)
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !flag('user-data-dir') || !flag('use-fake-device-for-media-stream') || flag('use-fake-ui-for-media-stream')) {
    throw Error('Requires isolated Electron with fake devices and real permission UI')
  }
  const find = (name) => webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=' + name))
  const shell = find('shell')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Requires fresh profile')
  const wait = (ms) => new Promise((done) => setTimeout(done, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await read()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const server = req('node:http').createServer((_q, r) => {
    r.writeHead(200, { 'Content-Type': 'text/html' })
    r.end('<!doctype html><title>Camera and microphone</title><p>Simulated media test</p>')
  })
  const original = { getMediaAccessStatus: os.getMediaAccessStatus, askForMediaAccess: os.askForMediaAccess }
  const checks = {}
  const observations = {}
  let page
  let resolveAccess
  const access = { camera: 'granted', microphone: 'granted' }
  try {
    const status = (kind) => access[kind] ?? 'granted'
    const ask = () => new Promise((done) => { resolveAccess = done })
    os.getMediaAccessStatus = status
    os.askForMediaAccess = ask
    if (os.getMediaAccessStatus !== status || os.askForMediaAccess !== ask) throw Error('Cannot isolate macOS permission prompts')
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    const origin = 'http://127.0.0.1:' + server.address().port
    const tabId = await invoke('tab.new', { url: origin + '/' })
    page = await until(async () => webContents.fromId((await state()).tabs[tabId].webContentsId), 'page')
    await until(() => page.getURL().startsWith(origin) && !page.isLoading(), 'page load')
    const run = (js) => page.executeJavaScript(js, true)
    const set = (permission, setting) => invoke('site.setPermission', { tabId, permission, setting })
    const read = () => run('window.perms.map(p=>p.state).join(",")')
    const start = (audio = true, video = true) => run(`(() => {
      window.answer = null
      window.mediaRequest = navigator.mediaDevices.getUserMedia({video:${video},audio:${JSON.stringify(audio)}}).then(s => {
        window.stream = s
        window.answer = s.getTracks().map(t => t.kind).sort().join(',')
      }, e => { window.answer = e.name })
    })()`)
    const answer = () => until(() => run('window.answer'), 'media response')
    const stop = () => run('window.stream?.getTracks().forEach(t => t.stop())')
    const recording = async () => (await state()).tabs[tabId].recording === 'camera'
    const overlay = find('overlay')
    const overlayAttached = () => BaseWindow.getAllWindows().some(win => win.contentView.children.some(view => view.webContents === overlay))
    const allowReady = () => until(() => overlayAttached() && overlay.executeJavaScript(
      `[...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].some(b => b.innerText.trim() === 'Allow')`
    ), 'enabled media approval')
    const click = async (button) => {
      const clicked = await overlay.executeJavaScript(`(() => {
        const label = ${JSON.stringify(button)}
        const buttons = document.querySelectorAll(label === 'Allow' ? '[aria-labelledby="site-request"]:not([inert]) button' : 'button')
        const el = Array.from(buttons).find(b => b.title === label || b.innerText.trim() === label)
        if (!el || el.disabled) return false
        el.click()
        return true
      })()`)
      if (!clicked) throw Error('Missing ' + button)
      await wait(280)
    }
    const prompt = async (name, button, marker = 'Not Now', kind = '') => {
      await until(async () => {
        if (!overlayAttached()) return false
        const text = await overlay.executeJavaScript('document.body.innerText')
        return text.includes(marker) && text.toLowerCase().includes(kind)
      }, name)
      if (button === 'Allow') await allowReady()
      else await wait(320)
      const body = await overlay.executeJavaScript('document.body.innerText')
      if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await require('./capture-view.cjs')(overlay))
      if (button === 'Dismiss') await overlay.executeJavaScript('document.elementFromPoint(innerWidth - 10, innerHeight - 10).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))')
      else if (button) await click(button)
      return body
    }
    await run('Promise.all(["camera","microphone"].map(name => navigator.permissions.query({name}))).then(list => {window.perms = list})')
    checks.initial = await read() === 'prompt,prompt'
    await start()
    const both = await prompt('both', 'Dismiss')
    checks.both = both.includes('access your camera, microphone?')
    checks.dismiss = await answer() === 'NotAllowedError' && await read() === 'prompt,prompt'
    await start(false)
    const camera = await prompt('camera', 'Allow')
    checks.camera = camera.includes('access your camera') && !camera.includes('access your microphone')
    checks.cameraGrant = await answer() === 'video' && await read() === 'granted,prompt'
    await stop()
    await start()
    const mic = await prompt('microphone', 'Not Now')
    checks.remaining = mic.includes('access your microphone') && !mic.includes('access your camera')
    checks.denied = await answer() === 'NotAllowedError' && await read() === 'granted,denied'
    await start()
    checks.blocked = await answer() === 'NotAllowedError'
    await set('microphone', 'ask')
    await start()
    await prompt('allow', null, 'Not Now', 'microphone')
    await allowReady()
    const reply = globalThis.__mediaReplies?.get(page)
    if (reply?.calls !== 0) throw Error('Expected an unanswered native media request before Allow')
    const started = performance.now()
    const elapsed = () => Math.round(performance.now() - started)
    let timer
    try {
      if (!overlayAttached()) throw Error('Microphone prompt detached before Allow')
      await click('Allow')
      checks.captureConsent = await until(async () => !overlayAttached() && await read() === 'granted,granted', 'microphone grant and prompt dismissal')
      observations.consentObservedMs = elapsed()
      checks.captureReply = await until(() => reply.returned !== undefined, 'native permission reply') && reply.calls === 1 && reply.allowed === true
      observations.nativeReplyMs = Math.round(reply.returned - started)
      // Only the first successful microphone acquisition needs a separate device startup deadline.
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Timed out starting simulated camera and microphone')), 12000)
      })
      const result = await Promise.race([run('window.mediaRequest.then(() => window.answer)'), timeout])
      observations.captureObservedMs = elapsed()
      checks.capture = result === 'audio,video' && await read() === 'granted,granted' && await run('stream.getTracks().every(t => t.readyState === "live")')
      if (!checks.capture) throw Error('Expected live simulated camera and microphone tracks')
    } catch (error) {
      const media = await run(`({
        answer: window.answer, permissions: window.perms.map(p => p.state), visibility: document.visibilityState,
        lastTracks: window.stream?.getTracks().map(t => t.kind + ':' + t.readyState)
      })`).catch(() => null)
      throw Error(error.message + ' ' + JSON.stringify({ ...observations, elapsedMs: elapsed(), replies: reply.calls, allowed: reply.allowed, overlayAttached: overlayAttached(), media }))
    } finally {
      clearTimeout(timer)
    }
    await until(recording, 'camera and microphone recording dot')
    const selected = await run(`navigator.mediaDevices.enumerateDevices().then(devices => {
      const mic = devices.find(d => d.kind === 'audioinput' && d.label === 'Fake Audio Input 1')
      return mic?.deviceId
    })`)
    if (!selected) throw Error('Expected a second simulated microphone')
    checks.defaultMic = await run('stream.getAudioTracks()[0].label === "Fake Default Audio Input"')
    checks.reacquire = await run(`(async () => {
      let ended = 0
      for (const track of stream.getTracks()) {
        track.onended = () => ended++
        track.stop()
      }
      window.stream = await navigator.mediaDevices.getUserMedia({ video: true })
      return !ended && stream.getVideoTracks()[0].readyState === 'live'
    })()`) && await until(async () => !await recording(), 'camera-only reacquisition')
    await stop()
    await start({ deviceId: { exact: 'missing-simulated-input' } }, false)
    checks.missingMic = await answer() === 'OverconstrainedError' && !overlayAttached() && await read() === 'granted,granted'
    await start({ deviceId: { exact: selected } })
    checks.selectedMic = await answer() === 'audio,video' && await run(`stream.getAudioTracks()[0].getSettings().deviceId === ${JSON.stringify(selected)}`)
    await until(recording, 'camera and microphone restarted')
    await run(`(() => {
      window.clones = [...stream.clone().getTracks(), stream.getVideoTracks()[0].clone()]
      window.ended = []
      window.revokeOrder = []
      const tracks = [...stream.getTracks(), ...clones]
      for (const [index, kind] of ['video', 'audio'].entries()) {
        const related = tracks.filter(track => track.kind === kind)
        for (const track of related) track.onended = () => {
          ended.push(kind)
          revokeOrder.push(kind + ':' + perms[index].state)
        }
        perms[index].addEventListener('change', () => revokeOrder.push(kind + ':' + (related.every(t => t.readyState === 'ended') ? 'stopped' : 'live')), { once: true })
      }
    })()`)
    page.send('permission-states', 'https://different.invalid', { camera: 'denied', microphone: 'denied' })
    await wait(100)
    checks.otherOrigin = await run('[...stream.getTracks(), ...clones].every(t => t.readyState === "live")')
    await set('camera', 'block')
    await wait(500)
    observations.afterRevoke = await run('window.stream.getTracks().map(t=>t.kind+":"+t.readyState).sort()')
    checks.revoke = await read() === 'denied,granted'
    checks.stopCamera = observations.afterRevoke.join() === 'audio:live,video:ended'
    checks.stopClones = await run('clones.every(t => t.readyState === (t.kind === "video" ? "ended" : "live")) && ended.join() === "video,video,video"')
    await set('microphone', 'ask')
    await wait(200)
    checks.resetMicrophone = await run('[...stream.getTracks(), ...clones].every(t => t.readyState === "ended") && ended.filter(k => k === "audio").length === 2')
    observations.revokeOrder = await run('revokeOrder')
    checks.revokeOrder = observations.revokeOrder.join() === 'video:denied,video:denied,video:denied,video:stopped,audio:prompt,audio:prompt,audio:stopped'
    await stop()
    await set('camera', 'ask')
    await until(async () => await read() === 'prompt,prompt', 'default media choices')
    await run(`new Promise(resolve => {
      window.callFrame = document.createElement('iframe')
      callFrame.allow = 'camera; microphone'
      callFrame.src = '/embedded'
      callFrame.onload = () => resolve(true)
      document.body.append(callFrame)
    })`)
    const child = page.mainFrame.frames.find(frame => frame.url === origin + '/embedded')
    checks.embeddedInitial = await child.executeJavaScript(`(async () => {
      window.held = await Promise.all(['camera', 'microphone'].map(name => navigator.permissions.query({ name })))
      window.observers = { changes: [[], []], once: [], removed: 0, identity: true, revoked: [] }
      for (const [index, status] of held.entries()) {
        const listen = function (event) {
          observers.identity &&= this === status && event.target === status && event.currentTarget === status
          observers.changes[index].push(this.state)
          if (this.state !== 'granted' && window.stream) {
            const track = index ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0]
            observers.revoked.push(track.kind + ':' + track.readyState)
          }
        }
        const removed = () => observers.removed++
        status.addEventListener('change', removed)
        status.removeEventListener('change', removed)
        status.addEventListener('change', listen)
        status.addEventListener('change', listen)
        status.addEventListener('change', () => observers.once.push(index), { once: true })
        status.dispatchEvent = () => { throw Error('The browser must dispatch its own event') }
      }
      return held.every(status => status instanceof PermissionStatus && status.state === 'prompt')
    })()`)
    const waitForChild = expected => until(() => child.executeJavaScript('held.map(p => p.state).join() === ' + JSON.stringify(expected)), 'embedded ' + expected)
    await set('camera', 'allow')
    await set('microphone', 'allow')
    await waitForChild('granted,granted')
    const embeddedCall = () => child.executeJavaScript(`navigator.mediaDevices.getUserMedia({ video: true, audio: true }).then(stream => {
      window.stream = stream
      return stream.getTracks().length === 2
    })`)
    checks.embedded = await embeddedCall() && await until(recording, 'embedded call indicator')
    await set('camera', 'block')
    checks.embeddedRevoke = await until(() => child.executeJavaScript('stream.getVideoTracks()[0].readyState === "ended" && stream.getAudioTracks()[0].readyState === "live"'), 'child camera revocation') &&
      await until(async () => !await recording(), 'child camera stopped')
    await waitForChild('denied,granted')
    await set('camera', 'ask')
    await set('microphone', 'ask')
    await waitForChild('prompt,prompt')
    const listeners = observations.embedded = await child.executeJavaScript('observers')
    checks.embeddedChanges = listeners.changes[0].join() === 'granted,denied,prompt' && listeners.changes[1].join() === 'granted,prompt'
    checks.embeddedListeners = listeners.identity && !listeners.removed && listeners.once.join() === '0,1'
    checks.embeddedRevoked = listeners.revoked.join() === 'video:ended,video:ended,audio:ended'
    await set('camera', 'allow')
    await set('microphone', 'allow')
    await waitForChild('granted,granted')
    await embeddedCall()
    await until(recording, 'restarted embedded call')
    await run('callFrame.remove()')
    checks.embeddedDetach = await until(async () => !await recording(), 'detached call indicator')
    await set('camera', 'ask')
    if (process.platform === 'darwin') {
      access.camera = 'not-determined'
      await start(false)
      await prompt('race', 'Allow')
      await until(() => !!resolveAccess, 'simulated macOS prompt')
      await set('camera', 'ask')
      access.camera = 'granted'
      resolveAccess(true)
      checks.resetWhileWaiting = await answer() === 'NotAllowedError' && await read() === 'prompt,granted'

      const recovery = async (name, kind, restricted = false) => {
        const text = await prompt(name, null, 'Retry', kind)
        const actions = await overlay.executeJavaScript('[...document.querySelectorAll("button:enabled")].map(b => b.innerText.trim())')
        checks[name] = text.toLowerCase().includes(kind) && actions.includes('Retry') && actions.includes('Cancel')
          && actions.includes('Open System Settings') === !restricted && actions.includes('Restart OpenArc') === !restricted
          && !actions.includes('Allow') && await run('window.answer === null')
      }
      resolveAccess = undefined
      access.camera = 'not-determined'
      await start(false)
      await prompt('firstCamera', 'Allow')
      await until(() => !!resolveAccess, 'camera authorization request')
      access.camera = 'denied'
      resolveAccess(false)
      await recovery('cameraDenied', 'camera')
      await click('Retry')
      await recovery('cameraStillDenied', 'camera')
      access.camera = 'granted'
      await click('Retry')
      checks.cameraRecovered = await answer() === 'video' && await read() === 'granted,granted'
      await stop()

      access.microphone = 'denied'
      await start(true, false)
      await recovery('micDenied', 'microphone')
      await click('Cancel')
      checks.cancelRecovery = await answer() === 'NotAllowedError' && await read() === 'granted,denied'
      await start()
      await recovery('combinedMicDenied', 'microphone')
      access.microphone = 'granted'
      await click('Retry')
      checks.combinedRecovered = await answer() === 'audio,video' && await read() === 'granted,granted'
      await stop()

      access.camera = 'restricted'
      await start(false)
      await recovery('cameraRestricted', 'camera', true)
      await click('Cancel')
      checks.restrictedCancel = await answer() === 'NotAllowedError'
      access.camera = 'denied'
      await start(false)
      await recovery('cameraBeforeRevoke', 'camera')
      await set('camera', 'block')
      access.camera = 'granted'
      if (await run('window.answer === null')) await click('Retry')
      checks.revokedDuringRecovery = await answer() === 'NotAllowedError' && await read() === 'denied,granted'

      access.microphone = 'denied'
      await start(true, false)
      await recovery('micBeforeNavigation', 'microphone')
      await page.loadURL(origin + '/next')
      checks.dismissOnNavigation = await until(() => overlay.executeJavaScript('!document.body.innerText.includes("Retry")'), 'recovery dismissal')
    }
    return { checks, observations, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    resolveAccess?.(false)
    if (page && !page.isDestroyed()) await page.executeJavaScript('window.stream?.getTracks().forEach(t => t.stop())').catch(() => {})
    Object.assign(os, original)
    server.close()
  }
}
