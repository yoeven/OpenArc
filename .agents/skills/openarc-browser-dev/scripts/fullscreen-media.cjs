// Chromium owns document fullscreen. Only the explicit visible launcher can change macOS Spaces.
function player() {
  const canvas = document.createElement('canvas')
  canvas.width = 480
  canvas.height = 270
  const context = canvas.getContext('2d')
  const video = document.querySelector('video')
  video.srcObject = canvas.captureStream(15)
  let frame = 0
  setInterval(() => {
    context.fillStyle = '#123655'
    context.fillRect(0, 0, 480, 270)
    context.fillStyle = '#5ce5cc'
    context.fillRect(frame++ * 6 % 480, 0, 16, 270)
    context.fillStyle = 'white'
    context.font = 'bold 24px system-ui'
    context.fillText('OpenArc video', 36, 145)
  }, 66)
  const events = []
  const requests = []
  document.addEventListener('fullscreenchange', () => events.push(document.fullscreenElement?.id ?? null))
  function enter(element, event) {
    const request = { id: element.id, trusted: event.isTrusted, active: navigator.userActivation.isActive }
    requests.push(request)
    element.requestFullscreen().then(() => { request.ok = true }, error => { request.error = error.name })
  }
  video.onclick = event => enter(video, event)
  document.querySelector('button').onclick = event => enter(document.querySelector('main'), event)
  const frames = () => {
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality()
    return totalVideoFrames - droppedVideoFrames
  }
  window.sample = () => ({
    events, requests, owner: document.fullscreenElement?.id ?? null,
    muted: video.muted && video.srcObject.getAudioTracks().length === 0,
    playing: !video.paused && video.videoWidth === canvas.width && video.readyState >= 2,
    frames: frames(),
    fillsViewport: video.clientWidth === innerWidth && video.clientHeight === innerHeight
  })
}

module.exports = async (req, dir, mode = 'background') => {
  const { act, calls, cleanup, finish, html, native, realFocus, until, view, visible, webContents, win } = await require('./fullscreen-window.cjs')(req, mode)
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<!doctype html><title>Fullscreen media</title>
      <style>body{padding:32px}video{display:block}button{margin-top:20px;padding:12px}</style>
      <main id="stage"><video id="movie" autoplay playsinline muted></video><button>Expand player</button></main>
      <script>(${player})()</script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const checks = {}
  const samples = {}
  try {
    await act('settings.update', { autoPip: false, developerModeOnLocalhost: false })
    const other = await act('tab.new', { url: 'about:blank' })
    const blank = await until(async () => webContents.fromId((await act('state.get')).tabs[other]?.webContentsId ?? -1), 'blank tab')
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const id = await act('tab.new', { url })
    const wc = await require('./wait-for-startup.cjs')('media tab', () => webContents.getAllWebContents().find(w => w.getURL() === url && view(w) && !w.isLoading()))
    wc.setAudioMuted(true)
    wc.on('enter-html-full-screen', () => html.push('enter'))
    wc.on('leave-html-full-screen', () => html.push('leave'))
    const read = expression => wc.executeJavaScript(expression)
    const bounds = () => view(wc)?.getBounds()
    const sample = async () => ({ ...await read('sample()'), bounds: bounds() })
    const same = req('node:util').isDeepStrictEqual
    const full = () => {
      const { width, height } = win.getContentBounds()
      return same(bounds(), { x: 0, y: 0, width, height })
    }
    const capture = async name => req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(wc))
    const click = async selector => {
      if (visible && !realFocus()) throw Error('Visible test lost focus')
      const { x, y } = await read(`(() => {
        const r = document.querySelector('${selector}').getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)
      const previous = await sample()
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 })
      await until(async () => {
        const state = await sample()
        const request = state.requests[previous.requests.length]
        if (request?.error) throw Error('Fullscreen request failed ' + JSON.stringify(request))
        return request?.ok && native() && full() && state.owner === request.id && state.events.length > previous.events.length && state.events.at(-1) === request.id
      }, 'fullscreen ' + selector)
    }
    const escape = () => {
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Escape' })
    }
    await until(async () => (await sample()).playing, 'playing canvas video')
    const before = bounds()
    samples.before = await sample()
    checks.inline = !full() && samples.before.muted && !samples.before.owner && wc.isAudioMuted()
    samples.denial = await read('document.body.requestFullscreen().then(() => "allowed", error => error.name)')
    checks.deniedWithoutGesture = samples.denial === 'TypeError' && !html.length && !calls.length && !await read('!!document.fullscreenElement')
    await click('video')
    await until(async () => {
      const state = await sample()
      return state.fillsViewport && state.frames > samples.before.frames
    }, 'fullscreen playback')
    samples.video = await sample()
    checks.videoFullscreen = samples.video.owner === 'movie' && samples.video.playing && samples.video.muted && same(html, ['enter']) && same(calls, [true])
    await capture('fullscreen')
    escape()
    await until(async () => !native() && same(before, bounds()) && (await sample()).events.at(-1) === null, 'Escape and inline bounds')
    samples.escaped = await sample()
    checks.escape = same(samples.escaped.events, ['movie', null]) && same(html, ['enter', 'leave']) && same(calls, [true, false])
    await click('video')
    await act('tab.activate', { tabId: other })
    await until(() => view(blank) && !view(wc) && !native(), 'switch to blank')
    await until(async () => !await read('!!document.fullscreenElement'), 'hidden fullscreen document exit')
    checks.switched = !await blank.executeJavaScript('!!document.fullscreenElement') && same(html, ['enter', 'leave', 'enter', 'leave'])
    await act('tab.activate', { tabId: id })
    await until(async () => {
      const state = await sample()
      return same(bounds(), before) && state.frames > samples.escaped.frames && state.events.at(-1) === null
    }, 'restored inline playback')
    samples.restored = await sample()
    checks.restored = !native() && !samples.restored.owner && samples.restored.playing && !samples.restored.fillsViewport && same(calls, [true, false, true, false])
    await capture('restored')
    await click('button')
    await click('video')
    samples.stacked = await sample()
    checks.stacked = same(samples.stacked.events.slice(-2), ['stage', 'movie']) && samples.stacked.owner === 'movie' && calls.length === 5
    escape()
    await until(async () => !native() && same(before, bounds()) && (await sample()).events.length > samples.stacked.events.length, 'stacked Escape')
    samples.afterStack = await sample()
    checks.stackCleared = samples.afterStack.owner === null && same(calls.slice(4), [true, false]) && same(html.slice(4), ['enter', 'leave'])
    // A site can pop just its video and keep the player fullscreen. A browser tab switch must clear both.
    await click('button')
    await click('video')
    await read('document.exitFullscreen()')
    await until(async () => (await sample()).events.at(-1) === 'stage', 'site returned to parent player')
    samples.parent = await sample()
    checks.sitePopsOneLayer = samples.parent.owner === 'stage' && native() && full() && same(calls.slice(6), [true]) && same(html.slice(6), ['enter'])
    await read('document.exitFullscreen()')
    await until(async () => !native() && same(before, bounds()) && (await sample()).events.at(-1) === null, 'site exited fullscreen')
    checks.siteExit = same(calls.slice(6), [true, false]) && same(html.slice(6), ['enter', 'leave'])
    await click('button')
    await click('video')
    await act('tab.activate', { tabId: other })
    await until(() => view(blank) && !view(wc) && !native(), 'switch from stacked fullscreen')
    await until(async () => (await sample()).owner !== 'movie', 'hidden stacked video exit')
    await act('tab.activate', { tabId: id })
    checks.stackedSwitch = await until(async () => {
      const state = await sample()
      return same(before, bounds()) && !state.owner && state.events.at(-1) === null && same(calls.slice(8), [true, false]) && same(html.slice(8), ['enter', 'leave'])
    })
    samples.afterSwitch = await sample()
    checks.userActivation = samples.afterSwitch.requests.length === 8 && samples.afterSwitch.requests.every(r => r.active && r.trusted && r.ok)
    return { ...finish(checks, 10), samples }
  } finally {
    server.close()
    cleanup()
  }
}

module.exports.player = player
