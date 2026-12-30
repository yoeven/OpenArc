// Each endpoint runs in its own tab with fake devices. Only candidate-free SDP and numeric loopback candidates cross tabs.
function endpoint(role) {
  const local = role !== 'guest'
  const stage = document.querySelector('main')
  const video = stage.querySelector('video')
  const audio = stage.querySelector('#audio')
  const camera = stage.querySelector('#video')
  const leave = stage.querySelector('#leave')
  const incoming = new MediaStream()
  video.muted = true
  video.srcObject = incoming
  if (!local) stage.querySelector('footer').remove()

  let stream
  let peer
  let channel
  let context
  let monitor
  let analyser
  const call = window.call = { status: 'idle', receivedLeave: false, shortcut: 0 }
  call.capture = async () => {
    call.status = 'pending'
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 320, height: 240, frameRate: 15 },
        audio: { autoGainControl: false, echoCancellation: false, noiseSuppression: false }
      })
      if (call.status === 'ended') return stream.getTracks().forEach(track => track.stop())
      call.status = stream.getTracks().map(t => t.kind).sort().join()
    } catch (error) {
      call.status = error.name
    }
  }
  call.stop = () => {
    if (call.status === 'ended') return
    call.status = 'ended'
    peer?.close()
    for (const track of [...(stream?.getTracks() ?? []), ...incoming.getTracks(), ...(monitor?.stream.getTracks() ?? [])]) track.stop()
    void context?.close()
    video.srcObject = null
    stage.querySelector('footer')?.remove()
    if (local) {
      navigator.mediaSession.setActionHandler('enterpictureinpicture', null)
      documentPictureInPicture.window?.close()
    }
  }
  call.ended = () => call.status === 'ended' && !stream.active && !incoming.active && peer.connectionState === 'closed' && !video.srcObject &&
    context.state === 'closed' && !monitor.stream.active
  const attach = data => {
    channel = data
    data.onmessage = event => { call.receivedLeave = event.data === 'leave' }
    data.onclose = call.stop
  }
  const loopback = candidate => candidate?.protocol === 'udp' && candidate.address === '127.0.0.1'
  const host = candidate => loopback(candidate) && candidate.type === 'host'
  const pair = () => peer?.getSenders()[0]?.transport?.iceTransport.getSelectedCandidatePair()
  const route = candidate => candidate && ({
    type: candidate.type, protocol: candidate.protocol, loopback: loopback(candidate)
  })
  call.summary = () => ({
    status: call.status, recording: !!stream?.active, receivedLeave: call.receivedLeave,
    candidate: !!call.candidate, gathering: peer?.iceGatheringState, channel: channel?.readyState,
    connection: peer?.connectionState, local: route(pair()?.local), remote: route(pair()?.remote)
  })
  call.begin = async offer => {
    // Keep the muted audio track attached so Chromium decodes it, and sample it through a silent sink.
    context = new AudioContext({ sinkId: { type: 'none' } })
    await context.resume()
    monitor = context.createMediaStreamDestination()
    analyser = context.createAnalyser()
    analyser.fftSize = waveform.length
    analyser.connect(monitor)
    peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
    peer.ontrack = ({ track }) => {
      incoming.addTrack(track)
      if (track.kind === 'audio') context.createMediaStreamSource(new MediaStream([track])).connect(analyser)
    }
    peer.onicecandidate = ({ candidate }) => {
      if (host(candidate)) call.candidate = candidate.toJSON()
    }
    for (const track of stream.getTracks()) peer.addTrack(track, stream)
    if (local) attach(peer.createDataChannel('signaling'))
    else {
      peer.ondatachannel = ({ channel }) => attach(channel)
      await peer.setRemoteDescription(offer)
    }
    const description = local ? await peer.createOffer() : await peer.createAnswer()
    if (/^a=candidate:/m.test(description.sdp)) throw Error('Unexpected candidates in initial SDP')
    await peer.setLocalDescription(description)
    return { type: description.type, sdp: description.sdp }
  }
  call.connect = async (candidate, answer) => {
    if (answer) await peer.setRemoteDescription(answer)
    if (!host(new RTCIceCandidate(candidate))) throw Error('Refusing non-loopback ICE')
    await peer.addIceCandidate(candidate)
  }
  // The UDP forwarder's return address can make the local endpoint peer-reflexive.
  call.ready = () => peer.connectionState === 'connected' && channel?.readyState === 'open' && loopback(pair()?.local) && host(pair()?.remote)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 8
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const waveform = new Float32Array(32768)
  call.sample = async () => {
    const rows = [...(await peer.getStats()).values()].filter(r => r.type === 'inbound-rtp')
    const mic = rows.find(r => r.kind === 'audio')
    const cam = rows.find(r => r.kind === 'video')
    if (!mic || !cam || !video.videoWidth || video.readyState < 2) return null
    ctx.drawImage(video, 0, 0, 8, 8)
    const pixels = ctx.getImageData(0, 0, 8, 8).data
    analyser.getFloatTimeDomainData(waveform)
    return {
      audio: mic.bytesReceived, duration: mic.totalSamplesDuration, audioClock: context.currentTime, windowSeconds: waveform.length / context.sampleRate,
      decoded: waveform.reduce((sum, value) => sum + value * value, 0) / waveform.length,
      video: cam.bytesReceived, frames: cam.framesDecoded, time: video.currentTime,
      brightness: Math.max(...pixels.filter((_, i) => i % 4 !== 3))
    }
  }
  if (!local) return
  for (const [button, label] of [[audio, 'microphone'], [camera, 'camera']]) {
    button.onclick = () => {
      const track = stream.getTracks().find(t => t.kind === button.id)
      track.enabled = !track.enabled
      button.setAttribute('aria-label', 'Turn ' + (track.enabled ? 'off ' : 'on ') + label)
      button.setAttribute('aria-pressed', String(!track.enabled))
    }
  }
  leave.onclick = () => {
    channel.send('leave')
    channel.close()
  }
  if (role === 'document') {
    navigator.mediaSession.setActionHandler('enterpictureinpicture', async details => {
      call.reason = details.enterPictureInPictureReason
      const child = await documentPictureInPicture.requestWindow({ width: 360, height: 450 })
      child.document.head.append(document.querySelector('style').cloneNode(true))
      child.document.body.append(stage)
      child.addEventListener('pagehide', () => document.body.append(stage), { once: true })
    })
  } else {
    document.addEventListener('keydown', event => {
      if (event.shiftKey && event.code === 'KeyM') call.shortcut++
    })
  }
}

module.exports = async (req, dir, mode) => {
  const assert = req('node:assert/strict')
  const { app, webContents, BaseWindow, systemPreferences: os } = req('electron')
  const flags = ['oa-isolated-test', 'use-mock-keychain', 'user-data-dir', 'use-fake-device-for-media-stream', 'allow-loopback-in-peer-connection']
  if (app.isPackaged || process.platform !== 'darwin' || process.env.OA_TEST_WINDOW !== 'desktop' || !flags.every(key => app.commandLine.hasSwitch(key)) ||
      app.commandLine.hasSwitch('use-fake-ui-for-media-stream') || app.commandLine.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' ||
      app.commandLine.getSwitchValue('host-resolver-rules') !== 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1') throw Error('Requires loopback-only isolated development launcher and fake devices')
  const find = view => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + view))
  const shell = find('shell')
  const owner = wc => BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc && v.getVisible()))
  const win = owner(shell)
  globalThis.__testWindowVisibility(win)
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  assert.equal(Object.keys((await state()).tabs).length, 0, 'Requires an empty profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read, limit = 6000) => {
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Timed out waiting for ' + label)), limit) })
    try {
      while (true) {
        const value = await Promise.race([timeout, read()])
        if (value) return value
        await wait(60)
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const tab = id => until('tab creation', async () => {
    const wcId = (await state()).tabs[id].webContentsId
    return wcId && webContents.fromId(wcId)
  })
  const blank = await invoke('tab.new', { url: 'openarc://history' })
  const session = (await tab(blank)).session
  const origin = mode === 'fallback' ? 'https://meet.google.com' : 'https://conference.example.test'
  const html = `<!doctype html><title>Local conference</title>
  <style>
    body{margin:0;background:#10232c;color:white;font:16px system-ui;text-align:center}
    video{display:block;margin:10px auto;width:min(95%,480px);max-height:65vh;border-radius:14px}
    footer{display:flex;gap:8px;justify-content:center}button{font:600 14px system-ui;color:white;background:#2e5562;border:0;border-radius:22px;width:76px;height:44px}
    #leave,button[aria-pressed=true]{background:#ba392d}
  </style>
  <main><p>Local conference</p><video muted autoplay playsinline></video>
  <footer><button id="audio" aria-label="Turn off microphone">Mic</button><button id="video" aria-label="Turn off camera">Cam</button><button id="leave" aria-label="Leave call">End</button></footer></main>`
  const pages = []
  const open = async role => {
    const url = origin + '/openarc-' + role
    const id = await invoke('tab.new', { url, background: role === 'guest' })
    const wc = await tab(id)
    pages.push(wc)
    const ready = role === 'guest' ? until : require('./wait-for-startup.cjs')
    await ready(role, () => wc.getURL() === url && wc.getTitle() === 'Local conference' && !wc.isLoadingMainFrame())
    assert.equal(wc.session, session)
    assert.equal(wc.mainFrame.origin, origin)
    await wc.executeJavaScript('(' + endpoint.toString() + ')(' + JSON.stringify(role) + ')')
    return { id, wc, run: js => wc.executeJavaScript(js), capture: () => wc.executeJavaScript('void call.capture()', true) }
  }
  const prompt = async (text, action) => {
    const overlay = find('overlay')
    await until(text + ' prompt', () => owner(overlay) === win && overlay.executeJavaScript('document.body.innerText.toLowerCase().includes(' + JSON.stringify(text) + ')'))
    const selector = action === 'Allow' ? '[aria-labelledby="site-request"]:not([inert]) button:enabled' : 'button:enabled'
    const click = () => owner(overlay) === win && overlay.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.innerText.trim() === ${JSON.stringify(action)})
      if (!button || !button.checkVisibility()) return false
      button.click()
      return true
    })()`)
    if (action === 'Allow') await until(text + ' approval enabled', click)
    else {
      await wait(280)
      assert.ok(await click(), action)
    }
  }
  const press = async (wc, label) => {
    const point = await until(label + ' hit target', () => wc.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll('button')].find(b => [b.getAttribute('aria-label'), b.textContent].includes(${JSON.stringify(label)}))
      if (!button) return
      const { left, top, width, height } = button.getBoundingClientRect()
      const x = Math.round(left + width / 2), y = Math.round(top + height / 2)
      if (document.elementFromPoint(x,y)?.closest('button') === button) return { x, y }
    })()`))
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
  }
  const checks = {}
  const samples = {}
  const forwarded = [0, 0]
  let relay
  const original = { getMediaAccessStatus: os.getMediaAccessStatus, askForMediaAccess: os.askForMediaAccess }
  let microphone = 'denied'
  const status = kind => kind === 'microphone' ? microphone : kind === 'camera' ? 'granted' : 'denied'
  const ask = async () => false
  session.protocol.handle('https', request => [origin + '/openarc-' + mode, origin + '/openarc-guest'].includes(request.url)
    ? new Response(html, { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; media-src blob:" } })
    : new Response('', { status: 404 }))
  try {
    os.getMediaAccessStatus = status
    os.askForMediaAccess = ask
    assert.ok(os.getMediaAccessStatus === status && os.askForMediaAccess === ask)
    const caller = await open(mode)
    const permissions = () => caller.run('Promise.all(["camera","microphone"].map(async name => (await navigator.permissions.query({name})).state))')
    const recording = async id => (await state()).tabs[id].recording === 'camera'
    assert.deepEqual(await permissions(), ['prompt', 'prompt'])
    await caller.capture()
    await prompt('access your camera, microphone', 'Allow')
    await prompt('retry', 'Cancel')
    await until('cancelled microphone access', () => caller.run('call.status === "NotAllowedError"'))
    assert.deepEqual(await permissions(), ['granted', 'denied'])
    checks.cancelledWithoutCapture = !await recording(caller.id) && !await caller.run('call.summary().recording')
    // The detached overlay can suspend the animation with its old Retry button still in the DOM.
    await until('dismissed recovery', () => !owner(find('overlay')))
    await caller.capture()
    await until('microphone recovery', () => owner(find('overlay')) === win && find('overlay').executeJavaScript('document.body.innerText.includes("Retry") && document.body.innerText.toLowerCase().includes("microphone")'))
    assert.equal(await caller.run('call.status'), 'pending')
    microphone = 'granted'
    await prompt('retry', 'Retry')
    await until('caller media after Retry', () => caller.run('call.status === "audio,video"'))
    assert.deepEqual(await permissions(), ['granted', 'granted'])
    checks.recovered = await until('caller recording', () => recording(caller.id))

    const guest = await open('guest')
    assert.notEqual(caller.wc, guest.wc)
    const both = js => Promise.all([caller.run(js), guest.run(js)])
    await guest.capture()
    await until('guest media', () => guest.run('call.status === "audio,video"'))
    checks.guestRecording = await until('guest recording', () => recording(guest.id))
    const offer = await caller.run('call.begin()')
    const answer = await guest.run('call.begin(' + JSON.stringify(offer) + ')')
    const candidates = await until('numeric loopback candidates', async () => {
      const pair = await both('call.candidate')
      return pair.every(Boolean) && pair
    })
    relay = await require('./webrtc-relay.cjs')(req, candidates, forwarded)
    await Promise.all([
      caller.run('call.connect(' + JSON.stringify(candidates[1]) + ',' + JSON.stringify(answer) + ')'),
      guest.run('call.connect(' + JSON.stringify(candidates[0]) + ')')
    ])
    checks.connected = await until('two connected loopback transports', async () => (await both('call.ready()')).every(Boolean), 12000)
    await until('first call frame in the original tab', async () => {
      samples.before = await caller.run('call.sample()')
      return samples.before?.time > 0 && samples.before.brightness > 40
    })

    const activate = target => invoke('tab.activate', { tabId: target.id })
    const child = () => webContents.getAllWebContents().find(w => w.getURL().startsWith('blob:' + origin + '/'))
    const popOut = async () => {
      await activate(guest)
      const view = await until(mode + ' conference panel', async () => {
        const content = mode === 'document' ? child() : caller.wc
        const chrome = find('pip')
        if (!chrome || !content || !owner(chrome)?.isVisible() || owner(chrome) !== owner(content) || owner(guest.wc) !== win) return
        const ready = mode === 'document' ? 'document.querySelector("#leave") && matchMedia("(display-mode: picture-in-picture)").matches' : '!!document.querySelector("#leave[data-oa-meet-panel]")'
        return await content.executeJavaScript(ready) && content
      })
      await wait(500)
      if (mode === 'document') assert.equal(await caller.run('call.reason'), 'contentoccluded')
      else assert.ok(!child() && await caller.run('call.shortcut > 0'))
      return view
    }
    const sample = async name => {
      const pair = await until(name + ' inbound media', async () => {
        const values = await both('call.sample()')
        return values.every(Boolean) && values
      })
      samples[name] = { callerReceives: pair[0], guestReceives: pair[1] }
      return pair
    }
    const videoMoves = (a, b) => b.video > a.video && b.frames > a.frames && b.time > a.time && b.brightness > 40
    // Require an entire new analyser window before attributing sound to the latest control action.
    const freshAudio = (a, b) => b.audioClock - a.audioClock >= b.windowSeconds && b.duration > a.duration
    const audible = (a, b) => freshAudio(a, b) && b.audio > a.audio && b.decoded > 0.00001
    const flowing = async name => {
      const start = await sample(name + 'Start')
      return until(name + ' bidirectional audio and video', async () => {
        const next = await sample(name)
        return next.every((end, i) => videoMoves(start[i], end) && audible(start[i], end))
      })
    }
    const view = await popOut()
    checks.twoWayMedia = await flowing('inPanel')
    req('node:fs').writeFileSync(dir + '/panel.png', (await view.capturePage()).toPNG())
    await press(view, 'Turn off microphone')
    const before = await sample('mutedStart')
    const quiet = await until('guest microphone silence', async () => {
      const next = await sample('quiet')
      return freshAudio(before[1], next[1]) && next[1].decoded < 0.00001 && next
    })
    // The fake microphone beeps intermittently. Check silence through the next second of decoded audio.
    const after = await until('sustained silence while the other side can still talk', async () => {
      const next = await sample('mutedEnd')
      assert.ok(next[1].decoded < 0.00001, 'Speech received while muted')
      return next[1].duration > quiet[1].duration + 1 && audible(quiet[0], next[0]) && next
    })
    checks.muted = freshAudio(quiet[1], after[1]) && after[1].decoded < 0.00001
    checks.muteIsolation = videoMoves(before[0], after[0]) && videoMoves(before[1], after[1]) && audible(before[0], after[0])
    await press(view, 'Turn on microphone')
    checks.unmuted = await flowing('resumed')
    await press(view, 'Turn off camera')
    const off = await until('guest receives a black frame', async () => {
      const next = await sample('cameraOff')
      return next[1].brightness < 16 && next
    })
    checks.cameraOff = await until('audio continues with camera disabled', async () => {
      const next = await sample('audioOnly')
      return next[1].brightness < 16 && audible(off[1], next[1]) && videoMoves(off[0], next[0])
    })
    await press(view, 'Turn on camera')
    checks.cameraResumed = await flowing('cameraOn')

    await press(find('pip'), 'Close')
    await until('closed panel and controls returned to the original page', () =>
      !find('pip') && !child() && caller.run('!!document.querySelector("main #leave") && !document.querySelector("[data-oa-meet-panel]")'))
    assert.ok(owner(guest.wc) === win && !caller.wc.isDestroyed())
    const closed = await until('guest frame after closing panel', () => guest.run('call.sample()'))
    samples.closed = { guestReceives: closed }
    checks.closeKeepsCall = await until('guest still receiving after closing panel', async () => {
      const next = await guest.run('call.sample()')
      samples.continued = { guestReceives: next }
      return next && videoMoves(closed, next) && audible(closed, next) && (await both('call.ready()')).every(Boolean)
    })
    await activate(caller)
    await until('visible caller', () => owner(caller.wc) === win)
    assert.ok(!find('pip'))
    const reopened = await popOut()
    checks.reopened = await flowing('reopened')
    await press(reopened, 'Leave call')
    checks.leave = await until('remote departure and both endpoints stopped', async () =>
      (await both('call.ended()')).every(Boolean) && guest.run('call.receivedLeave'))
    checks.released = await until('no call panel or recording indicators', async () =>
      !find('pip') && !child() && !await recording(caller.id) && !await recording(guest.id))
    await activate(caller)
    await until('original call tab restored after Leave', () => owner(caller.wc) === win)
    await activate(guest)
    await wait(1200)
    checks.stayedClosed = !find('pip') && !child()
    checks.loopback = forwarded.every(count => count > 0)
    return { mode, synthetic: true, checks, failed: Object.keys(checks).filter(key => !checks[key]), samples, forwarded }
  } catch (error) {
    const endpoints = await Promise.all(pages.map(wc => wc.isDestroyed() ? null : wc.executeJavaScript('window.call?.summary()').catch(() => null)))
    req('node:fs').writeFileSync(dir + '/diagnostics.json', JSON.stringify({ mode, endpoints, checks, samples, forwarded }, null, 2))
    throw error
  } finally {
    relay?.close()
    for (const wc of pages) {
      if (!wc.isDestroyed()) await wc.executeJavaScript('window.call?.stop()').catch(() => {})
    }
    Object.assign(os, original)
    session.protocol.unhandle('https')
  }
}
