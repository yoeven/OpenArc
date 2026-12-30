// Two local peers. No signaling service, ICE servers, microphone, speakers or camera.
module.exports = async (req) => {
  const { app, webContents, systemPreferences } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolated instance only')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const server = req('node:http').createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Local WebRTC test</title><video muted autoplay playsinline></video>')
  })
  const exercise = async () => {
    const checks = {}
    const samples = {}
    const out = new RTCPeerConnection({ iceServers: [] })
    const incoming = new RTCPeerConnection({ iceServers: [] })
    const context = new AudioContext()
    const tone = context.createOscillator()
    const sink = context.createMediaStreamDestination()
    tone.connect(sink)
    tone.start()
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 180
    const brush = canvas.getContext('2d')
    let frame = 0
    const timer = setInterval(() => {
      brush.fillStyle = 'hsl(' + frame++ * 10 + ' 90% 60%)'
      brush.fillRect(0, 0, canvas.width, canvas.height)
    }, 65)
    const stream = canvas.captureStream(15)
    const audio = sink.stream.getAudioTracks()[0]
    stream.addTrack(audio)
    const video = document.querySelector('video')
    video.muted = true
    const remote = new MediaStream()
    video.srcObject = remote
    const wait = (ms) => new Promise((done) => setTimeout(done, ms))
    const until = async (fn, timeout = 5000) => {
      const end = Date.now() + timeout
      do {
        if (await fn()) return true
        await wait(100)
      } while (Date.now() < end)
      return false
    }
    const analyser = context.createAnalyser()
    const monitor = context.createMediaStreamDestination()
    analyser.connect(monitor)
    const buffer = new Float32Array(analyser.fftSize)
    const stats = async () => {
      analyser.getFloatTimeDomainData(buffer)
      const rows = [...(await incoming.getStats()).values()].filter((r) => r.type === 'inbound-rtp')
      const mic = rows.find((r) => r.kind === 'audio')
      const cam = rows.find((r) => r.kind === 'video')
      return {
        audioBytes: mic?.bytesReceived ?? 0,
        energy: buffer.reduce((sum, value) => sum + value * value, 0) / buffer.length,
        videoBytes: cam?.bytesReceived ?? 0,
        frames: cam?.framesDecoded ?? 0,
        width: video.videoWidth,
        time: video.currentTime
      }
    }
    try {
      await context.resume()
      const data = out.createDataChannel('control')
      let reply = ''
      incoming.ondatachannel = ({ channel }) => {
        channel.onmessage = (e) => channel.send('ack ' + e.data)
      }
      data.onmessage = (e) => { reply = e.data }
      data.onopen = () => data.send('hello')
      incoming.ontrack = ({ track }) => {
        remote.addTrack(track)
        if (track.kind === 'audio') context.createMediaStreamSource(new MediaStream([track])).connect(analyser)
      }
      for (const track of stream.getTracks()) out.addTrack(track, stream)
      // Exchange the original SDP once. Relay candidates as they arrive, including
      // those gathered before the other peer has installed its remote description.
      samples.signaling = []
      const signal = async (from, to, description) => {
        const counts = { type: description.type, gathered: 0, delivered: 0 }
        samples.signaling.push(counts)
        const early = []
        let ready = false
        const deliver = async candidate => {
          try {
            await to.addIceCandidate(candidate)
            counts.delivered++
          } catch (error) {
            counts.error = error.name
          }
        }
        from.onicecandidate = ({ candidate }) => {
          if (!candidate) return
          counts.gathered++
          if (ready) void deliver(candidate)
          else early.push(candidate)
        }
        await from.setLocalDescription(description)
        await to.setRemoteDescription(description)
        ready = true
        for (const candidate of early.splice(0)) void deliver(candidate)
      }
      await signal(out, incoming, await out.createOffer())
      await signal(incoming, out, await incoming.createAnswer())
      // Keep the former two 2.5 s gathering windows and 8 s connection budget.
      checks.connected = await until(() => out.connectionState === 'connected' && incoming.connectionState === 'connected', 13000)
      if (!checks.connected) samples.ice = await Promise.all([out, incoming].map(async (pc) => ({
        state: pc.iceConnectionState,
        gathering: pc.iceGatheringState,
        mdns: pc.localDescription.sdp.includes('.local'),
        candidates: [...(await pc.getStats()).values()].filter((r) => r.type.endsWith('candidate') || r.type === 'candidate-pair').map((r) => [r.type, r.protocol, r.candidateType, r.state])
      })))
      if (checks.connected) {
        checks.playing = await until(async () => {
          const sample = await stats()
          return sample.width === 320 && sample.frames >= 3 && sample.energy > 0.001
        })
        samples.start = await stats()
        await wait(700)
        samples.later = await stats()
        checks.video = ['frames', 'videoBytes', 'time'].every((k) => samples.later[k] > samples.start[k])
        checks.audio = samples.later.audioBytes > samples.start.audioBytes && samples.later.energy > 0.001
        checks.control = reply === 'ack hello'
        audio.enabled = false
        await wait(800)
        samples.muted = await stats()
        await wait(650)
        samples.silent = await stats()
        checks.muted = samples.silent.energy < 0.0001 && samples.silent.frames > samples.muted.frames
        audio.enabled = true
        checks.unmuted = await until(async () => (await stats()).energy > samples.silent.energy + 0.001)
        samples.resumed = await stats()
      }
    } catch (e) {
      checks.completed = false
      samples.error = String(e)
    } finally {
      out.onicecandidate = incoming.onicecandidate = null
      if (samples.signaling) checks.signaling = await until(() => samples.signaling.length === 2 && samples.signaling.every(row => !row.error && row.delivered === row.gathered), 1000)
      clearInterval(timer)
      tone.stop()
      video.srcObject = null
      for (const track of [...stream.getTracks(), ...remote.getTracks(), ...monitor.stream.getTracks()]) track.stop()
      out.close()
      incoming.close()
      await context.close()
      checks.cleanup = out.connectionState === 'closed' && incoming.connectionState === 'closed' && !stream.active && !remote.active && context.state === 'closed'
    }
    return { checks, failed: Object.keys(checks).filter((name) => !checks[name]), samples }
  }
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const id = await invoke('tab.new', { url })
    const page = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
    // A new tab can already have a WebContents while its first navigation is still queued.
    const deadline = Date.now() + 10000
    while (!page.getURL() || page.isLoadingMainFrame() || page.getTitle() !== 'Local WebRTC test') {
      if (Date.now() >= deadline) throw Error('Timed out loading the local WebRTC document')
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    if (page.getURL() !== url || page.mainFrame.origin !== new URL(url).origin) throw Error('Unexpected origin')
    // The isolated local origin needs a site grant for raw ICE candidates when .local names cannot resolve.
    // Never request getUserMedia or macOS access. Clear the site grant even if the exercise throws.
    const permission = (setting) => invoke('site.setPermission', { tabId: id, permission: 'microphone', setting })
    const original = systemPreferences.getMediaAccessStatus
    // An allowed site alone no longer implies OS access. Simulate the app grant only for this local ICE test.
    try {
      if (process.platform === 'darwin') systemPreferences.getMediaAccessStatus = kind => kind === 'microphone' ? 'granted' : original.call(systemPreferences, kind)
      await permission('allow')
      return await page.executeJavaScript('(' + exercise.toString() + ')()', true)
    } finally {
      if (process.platform === 'darwin') systemPreferences.getMediaAccessStatus = original
      await permission('ask')
    }
  } finally {
    server.close()
  }
}
