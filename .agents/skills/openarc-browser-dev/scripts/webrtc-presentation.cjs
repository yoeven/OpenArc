// Two real WebRTC peers and a generated source tab. A synthetic monitor choice is checked at the
// Electron callback and replaced with the source tab before Chromium can start any native capture.
function endpoint(caller) {
  const call = window.call = {}
  const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
  const loopback = c => c?.protocol === 'udp' && c.address === '127.0.0.1'
  const host = c => loopback(c) && c.type === 'host'
  peer.onicecandidate = ({ candidate }) => {
    if (host(candidate)) call.candidate = candidate.toJSON()
  }
  call.describe = async offer => {
    if (offer) await peer.setRemoteDescription(offer)
    const description = offer ? await peer.createAnswer() : await peer.createOffer()
    await peer.setLocalDescription(description)
    // Renegotiation can include the candidates gathered on other interfaces. Keep the original route.
    const sdp = description.sdp.replace(/^a=(?:(?:candidate|remote-candidates):[^\r\n]*|end-of-candidates)\r?\n/gm, '')
    if (/^a=(?:candidate|remote-candidates):/m.test(sdp)) throw Error('Unexpected candidate in signaling')
    return { type: description.type, sdp }
  }
  call.connect = async (candidate, answer) => {
    if (answer) await peer.setRemoteDescription(answer)
    if (!candidate) return
    if (!host(new RTCIceCandidate(candidate))) throw Error('Refusing non-loopback ICE')
    await peer.addIceCandidate(candidate)
  }
  call.ready = () => {
    const pair = peer.getSenders()[0]?.transport?.iceTransport.getSelectedCandidatePair()
    return peer.connectionState === 'connected' && peer.signalingState === 'stable' && loopback(pair?.local) && host(pair?.remote)
  }

  const context = new AudioContext({ sinkId: { type: 'none' } })
  const tone = context.createOscillator()
  tone.frequency.value = caller ? 330 : 550
  const destination = context.createMediaStreamDestination()
  const gain = context.createGain()
  gain.gain.value = 0.1
  tone.connect(gain).connect(destination)
  tone.start()
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 180
  const brush = canvas.getContext('2d')
  let tick = 0
  const draw = setInterval(() => {
    brush.fillStyle = caller ? '#dc3025' : '#ecd332'
    brush.fillRect(0, 0, 320, 180)
    brush.fillStyle = '#fff'
    brush.fillRect(tick++ % 310, 0, 10, 10)
  }, 65)
  const camera = canvas.captureStream(15)
  camera.addTrack(destination.stream.getAudioTracks()[0])
  for (const track of camera.getTracks()) peer.addTrack(track, camera)
  const received = new Map()
  peer.ontrack = ({ receiver, track, streams: [stream] }) => {
    if (!stream) throw Error('Missing remote stream association')
    let media = received.get(stream.id)
    if (!media) {
      const video = document.createElement('video')
      video.muted = video.autoplay = video.playsInline = true
      video.srcObject = stream
      document.body.append(video)
      media = { video, stream }
      received.set(stream.id, media)
    }
    if (track.kind === 'audio') {
      media.sound = receiver
      media.analyser = context.createAnalyser()
      media.analyser.fftSize = 4096
      media.source = context.createMediaStreamSource(new MediaStream([track]))
      media.source.connect(media.analyser).connect(context.destination)
    } else {
      media.picture = receiver
      void media.video.play().catch(error => { media.playbackError = error.name })
    }
  }
  const pixels = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const inbound = async receiver => [...(await receiver.getStats()).values()].find(row => row.type === 'inbound-rtp' && row.kind === receiver.track.kind)
  call.sample = async id => {
    const media = received.get(id)
    if (!media?.picture || media.video.readyState < 2) return
    const { video, stream, picture, sound, analyser } = media
    const frames = await inbound(picture)
    pixels.drawImage(video, 0, 0, 1, 1)
    const sample = {
      tracks: stream.getTracks().map(t => t.kind).sort().join(),
      rgb: [...pixels.getImageData(0, 0, 1, 1).data.slice(0, 3)],
      frames: frames?.framesDecoded, video: frames?.bytesReceived, time: video.currentTime,
      paused: video.paused, width: video.videoWidth, hidden: video.ownerDocument.hidden, error: media.playbackError
    }
    if (sound) {
      const audio = await inbound(sound)
      const spectrum = new Float32Array(analyser.frequencyBinCount)
      analyser.getFloatFrequencyData(spectrum)
      sample.audio = audio?.bytesReceived
      sample.duration = audio?.totalSamplesDuration
      const peak = Math.max(...spectrum)
      if (peak > -80) sample.tone = Math.round(spectrum.indexOf(peak) * context.sampleRate / analyser.fftSize)
    }
    return sample
  }
  const detach = media => {
    media.source?.disconnect()
    media.analyser?.disconnect()
    media.video.srcObject = null
    media.video.remove()
    received.delete(media.stream.id)
  }
  call.retire = id => {
    const media = received.get(id)
    // removeTrack + offer/answer mutes a reusable receiver and removes it from the remote stream.
    if (!media || media.stream.getTracks().length || media.stream.active) return false
    if ([media.picture, media.sound].some(r => r && !r.track.muted && r.track.readyState !== 'ended')) return false
    detach(media)
    return true
  }
  let share
  let senders
  call.present = async () => {
    share = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
    senders = share.getTracks().map(track => peer.addTrack(track, share))
    return {
      id: share.id, surface: share.getVideoTracks()[0].getSettings().displaySurface,
      tracks: share.getTracks().map(t => t.kind).sort().join(), live: share.getTracks().every(t => t.readyState === 'live')
    }
  }
  call.endShare = () => {
    for (const sender of senders) peer.removeTrack(sender)
    for (const track of share.getTracks()) track.stop()
    return !share.active && camera.active && senders.every(s => !s.track)
  }
  call.listenOnly = () => {
    for (const sender of peer.getSenders()) if (sender.track) peer.removeTrack(sender)
    for (const track of camera.getTracks()) track.stop()
    return !camera.active && peer.getSenders().every(sender => !sender.track)
  }
  call.registerPanel = id => {
    const media = received.get(id)
    media.video.srcObject = null
    media.video.remove()
    navigator.mediaSession.setActionHandler('enterpictureinpicture', async () => {
      const panel = await documentPictureInPicture.requestWindow({ width: 360, height: 400 })
      panel.document.body.append('Remote participant', media.video)
      media.video.srcObject = media.stream
      panel.addEventListener('pagehide', () => document.body.append(media.video), { once: true })
      await media.video.play()
    })
  }
  call.stop = async () => {
    clearInterval(draw)
    tone.stop()
    peer.close()
    for (const track of [...camera.getTracks(), ...(share?.getTracks() ?? [])]) track.stop()
    for (const media of received.values()) {
      for (const track of media.stream.getTracks()) track.stop()
      detach(media)
    }
    await context.close()
    return !camera.active && !share?.active && !received.size && peer.connectionState === 'closed'
  }
  return context.resume().then(() => camera.id)
}

async function generateSlide() {
  const context = new AudioContext()
  const source = context.createOscillator()
  const gain = context.createGain()
  gain.gain.value = 0.02
  source.frequency.value = 880
  source.connect(gain).connect(context.destination)
  source.start()
  source.stop(context.currentTime + 60)
  window.closeSignal = () => context.close()
  await context.resume()
}

module.exports = async (req, dir) => {
  const assert = req('node:assert/strict')
  const { app, BaseWindow, desktopCapturer, nativeImage, session, systemPreferences, webContents } = req('electron')
  const flag = name => app.commandLine.hasSwitch(name)
  if (app.isPackaged || process.platform !== 'darwin' || process.env.OA_TEST_WINDOW !== 'desktop' ||
      !['oa-isolated-test', 'use-mock-keychain', 'user-data-dir', 'allow-loopback-in-peer-connection', 'disable-background-networking'].every(flag) ||
      flag('use-fake-ui-for-media-stream') || flag('use-fake-device-for-media-stream') || globalThis.__systemAccess?.screenRequests !== 0 ||
      app.commandLine.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1' ||
      app.commandLine.getSwitchValue('host-resolver-rules') !== 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1') throw Error('Requires loopback-only isolated launcher without fake capture')
  const view = key => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + key))
  const shell = view('shell')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  globalThis.__testWindowVisibility(win)
  const attached = () => win.contentView.children.some(v => v.webContents === view('overlay') && v.getVisible())
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  assert.equal(Object.keys((await state()).tabs).length, 0)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    const end = Date.now() + 10000
    do {
      const value = await read()
      if (value) return value
      await wait(60)
    } while (Date.now() < end)
    throw Error('Timeout waiting for ' + label)
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; media-src blob:" })
    response.end(request.url === '/source'
      ? '<!doctype html><title>Presentation source</title><style>html{background:#20cf44}div{width:10px;height:10px;background:white;animation:move 1s linear infinite}@keyframes move{to{transform:translateX(100px)}}</style><div></div>'
      : '<!doctype html><title>Local peer</title><style>video{width:45%;display:inline-block}</style><body>')
  })
  const proto = Object.getPrototypeOf(session.defaultSession)
  const register = proto.setDisplayMediaRequestHandler
  const originalSources = desktopCapturer.getSources
  const originalStatus = systemPreferences.getMediaAccessStatus
  const status = kind => ['screen', 'microphone'].includes(kind) ? 'granted' : 'denied'
  const enumerate = async ({ types }) => types.includes('screen') ? [{
    id: 'screen:101:0', name: 'Generated screen', thumbnail: nativeImage.createFromBitmap(Buffer.alloc(160 * 90 * 4, 115), { width: 160, height: 90 })
  }] : []
  const guarded = new WeakSet()
  const checks = {}
  const samples = {}
  const forwarded = [0, 0]
  const choices = []
  let relay, source, guest, caller, expected, permission, panel
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    const open = async role => {
      const url = origin + '/' + role
      const id = await invoke('tab.new', { url })
      const wc = await until(role, async () => {
        const wcId = (await state()).tabs[id]?.webContentsId
        const wc = wcId && webContents.fromId(wcId)
        return wc && wc.getURL() === url && wc.mainFrame.origin === origin && !wc.isLoading() && wc
      })
      assert.ok(wc.isAudioMuted(), 'All fixture tabs must be muted')
      return { id, wc, url, run: js => wc.executeJavaScript(js, true) }
    }
    desktopCapturer.getSources = enumerate
    systemPreferences.getMediaAccessStatus = status
    proto.setDisplayMediaRequestHandler = function (handler, ...args) {
      if (!handler) return register.call(this, handler, ...args)
      guarded.add(this)
      return register.call(this, (request, callback) => {
        if (panel && !panel.isDestroyed() && request.frame === panel.mainFrame && request.frame.origin === origin) {
          return handler(request, result => {
            checks.panelDeclined = result === null
            callback(null)
          })
        }
        const choice = expected
        if (!choice || !caller || !source || request.frame !== caller.wc.mainFrame ||
            request.frame.origin !== origin || !request.audioRequested || !request.videoRequested) return callback(null)
        expected = null
        return handler(request, result => {
          const frame = source.wc.mainFrame
          const selected = choice.monitor ? result?.video?.id === 'screen:101:0' : result?.video === frame
          const audio = choice.audio ? result?.audio === (choice.monitor ? 'loopback' : frame) : result && !('audio' in result)
          if (!selected || !audio || source.wc.getURL() !== source.url || frame.origin !== origin ||
              !source.wc.isAudioMuted() || request.frame !== caller.wc.mainFrame) return callback(null)
          choices.push(choice.name)
          // Never return native identifiers or loopback audio to Electron. Only the fixture tab is eligible.
          callback(choice.audio ? { video: frame, audio: frame, enableLocalEcho: true } : { video: frame })
        })
      }, ...args)
    }
    const profileId = await invoke('profile.new', { name: 'Local presentation' })
    await invoke('space.new', { name: 'Local presentation', profileId })
    source = await open('source')
    guest = await open('guest')
    caller = await open('caller')
    assert.ok(guarded.has(caller.wc.session) && caller.wc.session === source.wc.session && caller.wc.session === guest.wc.session)
    assert.ok(desktopCapturer.getSources === enumerate && systemPreferences.getMediaAccessStatus === status)
    caller.wc.debugger.attach('1.3')
    await caller.wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Permit numeric host candidates for the local origin. Neither peer calls getUserMedia.
    permission = setting => invoke('site.setPermission', { tabId: caller.id, permission: 'microphone', setting })
    await permission('allow')
    const [callerId, guestId] = await Promise.all([caller, guest].map(tab => tab.run('(' + endpoint.toString() + ')(' + (tab === caller) + ')')))
    const both = js => Promise.all([caller.run(js), guest.run(js)])
    const negotiate = async () => {
      const offer = await caller.run('call.describe()')
      const answer = await guest.run('call.describe(' + JSON.stringify(offer) + ')')
      if (relay) await caller.run('call.connect(null,' + JSON.stringify(answer) + ')')
      else {
        const candidates = await until('numeric local ICE', async () => {
          const pair = await both('call.candidate')
          return pair.every(Boolean) && pair
        })
        relay = await require('./webrtc-relay.cjs')(req, candidates, forwarded)
        await Promise.all([
          caller.run('call.connect(' + JSON.stringify(candidates[1]) + ',' + JSON.stringify(answer) + ')'),
          guest.run('call.connect(' + JSON.stringify(candidates[0]) + ')')
        ])
      }
      await until('stable loopback transports', async () => (await both('call.ready()')).every(Boolean))
    }
    const sample = async (key, tab, id, color, tone, before) => until(key, async () => {
      const value = samples[key] = await tab.run('call.sample(' + JSON.stringify(id) + ')')
      if (!value || !color(...value.rgb) || !(value.frames > (before?.frames ?? 0)) ||
          !(value.video > (before?.video ?? 0)) || !(value.time > (before?.time ?? 0))) return
      if (tone) {
        if (value.tracks !== 'audio,video' || !(value.audio > (before?.audio ?? 0)) || !(value.duration > (before?.duration ?? 0)) ||
            !(Math.abs(value.tone - tone) < 60)) return
      } else if (value.tracks !== 'video' || value.audio !== undefined) throw Error('Unexpected remote presentation audio')
      return value
    })
    const activate = tab => invoke('tab.activate', { tabId: tab.id })
    let local, remote
    const participants = async label => {
      // A hidden receiver can decode RTP without advancing its muted video element.
      await activate(guest)
      local = await sample(label + 'Caller', guest, callerId, (r, g, b) => r > 150 && g < 100 && b < 100, 330, local)
      await activate(caller)
      remote = await sample(label + 'Guest', caller, guestId, (r, g, b) => r > 150 && g > 150 && b < 100, 550, remote)
    }
    await invoke('settings.update', { autoPip: false })
    await negotiate()
    await participants('before')
    checks.bidirectional = true
    await source.run('(' + generateSlide.toString() + ')()')
    const ui = js => view('overlay').executeJavaScript(js)
    const button = name => `[...document.querySelectorAll('.share-dialog:not([inert]) button')].find(b => b.textContent.trim() === ${JSON.stringify(name)} || b.title === ${JSON.stringify(name)})`
    const toggle = 'document.querySelector(".share-dialog:not([inert]) input[type=checkbox]")'
    const click = async name => {
      const selector = name === 'audio' ? toggle : button(name)
      await until(name + ' button', () => attached() && ui(selector + '?.disabled === false'))
      await ui(`(() => {
        const control = ${selector}
        control.focus()
        control.click()
      })()`)
    }
    const blocker = async tab => (await invoke('browser.tabMemory')).tabs.find(t => t.url === tab.url)?.sleepBlocker
    for (const choice of [
      { name: 'tab', monitor: false, audio: true },
      { name: 'screen', monitor: true, audio: true },
      { name: 'silentScreen', monitor: true, audio: false }
    ]) {
      const { name, monitor, audio } = choice
      await source.run('document.documentElement.style.background = "#20cf44"')
      assert.ok(guarded.has(caller.wc.session) && desktopCapturer.getSources === enumerate && systemPreferences.getMediaAccessStatus === status)
      expected = choice
      const pending = caller.run('call.present().catch(e => ({ error: e.name, message: e.message }))')
      await until('new tab picker', () => attached() && ui('!!document.querySelector(".share-dialog:not([inert]) .share-panel[data-type=tab]")'))
      if (monitor) await click('Entire Screen')
      await click(monitor ? 'Generated screen' : 'Presentation source')
      await until('audio control', () => ui(toggle + '?.disabled === false'))
      assert.equal(await ui(toggle + '.checked'), !monitor)
      if (audio !== !monitor) await click('audio')
      await click(audio ? 'Share with Audio' : 'Share')
      const stream = await pending
      assert.ok(!stream.error, JSON.stringify(stream))
      await until('dismissed share picker', () => !attached())
      assert.equal(choices.at(-1), name)
      assert.equal(stream.surface, 'browser', 'Only a generated tab may reach Chromium')
      assert.equal(stream.live, true)
      assert.equal(stream.tracks, audio ? 'audio,video' : 'video')
      await negotiate()
      await activate(guest)
      await until('active presenter', async () => source.wc.isBeingCaptured() && await blocker(caller) === 'screen sharing')
      const tone = audio ? 880 : null
      const green = await sample(name + 'Green', guest, stream.id, (r, g, b) => r < 95 && g > 150 && b < 125, tone)
      await source.run('document.documentElement.style.background = "#1848dc"')
      await sample(name + 'Blue', guest, stream.id, (r, g, b) => r < 95 && g < 125 && b > 150, tone, green)
      await participants(name + 'During')
      await activate(guest)
      assert.equal(await caller.run('call.endShare()'), true)
      await negotiate()
      await until('removed presentation on receiving peer', () => guest.run('call.retire(' + JSON.stringify(stream.id) + ')'))
      await until('source released', async () => !source.wc.isBeingCaptured() && await blocker(caller) !== 'screen sharing')
      await participants(name + 'After')
      checks[name] = true
    }
    assert.equal(await guest.run('call.listenOnly()'), true)
    await negotiate()
    await until('guest stops publishing', () => caller.run('call.retire(' + JSON.stringify(guestId) + ')'))
    await until('background remote media protected', async () => await blocker(guest) === 'WebRTC media')
    checks.receiveOnly = !(await state()).tabs[guest.id].recording
    await activate(guest)
    await sample('listenOnly', guest, callerId, (r, g, b) => r > 150 && g < 100 && b < 100, 330, local)
    await until('former sender retired', async () => await blocker(caller) !== 'WebRTC media')
    await guest.run('call.registerPanel(' + JSON.stringify(callerId) + ')')
    await until('no local playback', async () => {
      const tab = (await state()).tabs[guest.id]
      return !tab.audible && !tab.media?.playing
    })
    await invoke('settings.update', { autoPip: true })
    await activate(caller)
    panel = await until('receive-only site document', async () => {
      const child = webContents.getAllWebContents().find(wc => wc.getURL().startsWith('blob:' + origin + '/'))
      return child && await child.executeJavaScript('document.querySelector("video")?.readyState >= 2') && child
    })
    assert.ok(guarded.has(panel.session) && panel.isAudioMuted())
    await sample('inPanel', guest, callerId, (r, g, b) => r > 150 && g < 100 && b < 100, 330)
    panel.debugger.attach('1.3')
    await panel.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const declined = panel.executeJavaScript(`navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
      .then(stream => { stream.getTracks().forEach(track => track.stop()); return 'unexpected capture' }, error => error.name)`, true)
    await click('Cancel')
    assert.equal(await declined, 'NotAllowedError')
    panel.debugger.detach()
    await guest.run('documentPictureInPicture.window.close()')
    await until('panel closed', () => panel.isDestroyed())
    assert.ok([source, guest, caller].every(tab => tab.wc.isAudioMuted()))
    assert.equal(globalThis.__systemAccess.screenRequests, 0)
    checks.hangup = (await both('call.stop()')).every(Boolean)
    checks.released = await until('remote media blocker released', async () => await blocker(guest) !== 'WebRTC media')
    checks.loopback = forwarded.every(count => count > 0)
    return { synthetic: true, capture: 'generated tab', checks, failed: Object.keys(checks).filter(key => !checks[key]), choices, samples, forwarded }
  } catch (error) {
    const picker = await view('overlay')?.executeJavaScript('document.querySelector(".share-dialog")?.innerText').catch(() => null)
    req('node:fs').writeFileSync(dir + '/diagnostics.json', JSON.stringify({ checks, samples, choices, forwarded, picker }, null, 2))
    throw error
  } finally {
    relay?.close()
    if (panel && !panel.isDestroyed() && panel.debugger.isAttached()) panel.debugger.detach()
    for (const tab of [source, caller, guest]) {
      if (tab && !tab.wc.isDestroyed()) await tab.run(tab === source ? 'window.closeSignal?.()' : 'window.call?.stop()').catch(() => {})
    }
    if (caller?.wc.debugger.isAttached()) caller.wc.debugger.detach()
    if (permission) await permission('ask').catch(() => {})
    proto.setDisplayMediaRequestHandler = register
    desktopCapturer.getSources = originalSources
    systemPreferences.getMediaAccessStatus = originalStatus
    server.close()
    server.closeAllConnections()
  }
}
