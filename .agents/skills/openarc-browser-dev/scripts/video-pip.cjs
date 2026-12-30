// Serve the silent clip generated in testing.md from a fresh private output directory.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Isolated instance only')
  const assert = req('node:assert/strict')
  const fs = req('fs')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents === shell))
  globalThis.__testWindowVisibility(win)
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const inv = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const page = async (id) => webContents.fromId((await inv('state.get')).tabs[id].webContentsId)
  await inv('settings.update', { onboarded: true, warnBeforeQuit: false, autoPip: true })
  const blank = await inv('tab.new', { url: 'openarc://history' })
  const data = fs.readFileSync(dir + '/clip.mp4')
  const html = '<title>Quiet video</title><video id="v" autoplay muted playsinline src="/movie.mp4"></video>'
  const server = req('node:http').createServer((r, res) => {
    if (r.url === '/never') return
    if (r.url !== '/movie.mp4') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      if (r.url === '/embed') res.end('<title>Embedded player</title><iframe allow="picture-in-picture" src="/player" width=480 height=270></iframe>')
      else res.end(r.url === '/player' ? html.replace('autoplay', 'preload="auto"') : html)
      return
    }
    const [a, b] = (r.headers.range || 'bytes=0-').slice(6).split('-')
    const first = Number(a),
      last = Number(b || data.length - 1)
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': last - first + 1, 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + first + '-' + last + '/' + data.length })
    res.end(data.subarray(first, last + 1))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const id = await inv('tab.new', { url: 'http://127.0.0.1:' + server.address().port + '/' })
    const wc = await page(id)
    const state = () => wc.executeJavaScript('[!!document.pictureInPictureElement,v.paused,v.currentTime,v.videoWidth,v.duration]')
    const step = async (tabId) => {
      await inv('tab.activate', { tabId })
      await wait(600)
    }
    const result = {}
    for (let i = 0; i < 150 && (!wc.getURL() || wc.isLoadingMainFrame()); i++) await wait(100)
    assert.ok(wc.getURL().startsWith('http://127.0.0.1:') && !wc.isLoadingMainFrame(), 'Video page did not finish loading')
    await wc.executeJavaScript(`window.events = []
      for (const name of ['play','pause','enterpictureinpicture','leavepictureinpicture','waiting','playing']) v.addEventListener(name, () => events.push([name, Math.round(performance.now())]))`)
    await wait(1000)
    await wc.executeJavaScript('v.play()', true)
    await wait(250)
    result.start = await state()
    await step(blank)
    result.muted = await state()
    await step(id)
    let overlay
    const show = async () => {
      await inv('tab.media', { tabId: id, command: 'pip' })
      for (let i = 0; i < 60; i++) {
        const controls = webContents.getAllWebContents().find(w => w.getURL().includes('view=pip') && !w.isLoading())
        if (controls && (await state())[0] && BaseWindow.getAllWindows().some(w => w.isVisible() && w.contentView.children.some(v => v.webContents === controls))) {
          overlay = controls
          return
        }
        await wait(50)
      }
      throw Error('Video did not enter picture in picture')
    }
    await show()
    result.open = await state()
    assert.ok(overlay, 'Missing video panel')
    const cmd = async (command, value) => {
      await overlay.executeJavaScript('window.openarc.invoke("pip.command",' + JSON.stringify({ command, value }) + ')')
      await wait(350)
    }
    await cmd('toggle')
    result.paused = await state()
    await cmd('seekTo', 22)
    result.seek = await state()
    await cmd('toggle')
    result.resume = await state()
    // Press again before the last release's display timer has run, then hold still.
    overlay.debugger.attach('1.3')
    try {
      overlay.send('pipHover', true)
      const at = await overlay.executeJavaScript('(() => { const r = document.querySelector(".oa-pip-scrub").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()')
      const mouse = (type) => overlay.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
      const scrubbing = () => overlay.executeJavaScript('!!document.querySelector(".oa-pip-scrubbing")')
      await mouse('mousePressed')
      await mouse('mouseReleased')
      await mouse('mousePressed')
      await wait(450)
      assert.equal(await scrubbing(), true, 'A held scrub was cleared by the previous release')
      await mouse('mouseReleased')
      await wait(450)
      assert.equal(await scrubbing(), false)
    } finally {
      overlay.debugger.detach()
      overlay.send('pipHover', false)
    }
    await cmd('minimize')
    result.min = await state()
    await show()
    await cmd('close')
    result.close = await state()
    await show()
    await cmd('backToTab')
    result.back = await state()
    result.events = await wc.executeJavaScript('events')
    fs.writeFileSync(dir + '/video-state.json', JSON.stringify(result))
    assert.equal(result.start[1], false)
    assert.equal(result.muted[0], false)
    assert.equal(result.open[0], true)
    assert.deepEqual(result.paused.slice(0, 2), [true, true])
    assert.ok(Math.abs(result.seek[2] - 22) < 0.2)
    assert.deepEqual(result.resume.slice(0, 2), [true, false])
    assert.ok(result.resume[2] > result.seek[2])
    assert.deepEqual(result.min.slice(0, 2), [false, false])
    assert.deepEqual(result.close.slice(0, 2), [false, true])
    assert.equal(result.back[0], false)
    // When the site opens its own PiP from a component, the document sees the outer host.
    await wc.executeJavaScript(`(async () => {
      const host = document.body.appendChild(document.createElement('section'))
      const inner = host.attachShadow({mode: 'open'}).appendChild(document.createElement('section'))
      const player = inner.attachShadow({mode: 'open'}).appendChild(v.cloneNode())
      window.shadowPlayer = player
      window.shadowHost = host
      player.muted = true
      await player.play()
    })().catch(error => { throw Error('Shadow playback: ' + error) })`, true)
    result.shadowHost = await wc.executeJavaScript(`shadowPlayer.requestPictureInPicture().then(() => document.pictureInPictureElement === shadowHost).catch(error => { throw Error('Shadow PiP: ' + error) })`, true)
    assert.equal(result.shadowHost, true)
    const adopted = async () => (await overlay.executeJavaScript('window.openarc.invoke("pip.state")'))?.tabId === id
    for (let i = 0; i < 60 && !await adopted(); i++) await wait(50)
    assert.ok(await adopted(), 'Missing OpenArc controls over the shadow player')
    await cmd('toggle')
    assert.equal(await wc.executeJavaScript('shadowPlayer.paused'), true)
    await cmd('seekTo', 12)
    assert.ok(Math.abs(await wc.executeJavaScript('shadowPlayer.currentTime') - 12) < 0.2)
    await cmd('toggle')
    assert.equal(await wc.executeJavaScript('shadowPlayer.paused'), false)
    await cmd('close')
    assert.equal(await wc.executeJavaScript('shadowPlayer.paused && !document.pictureInPictureElement'), true)
    await wc.executeJavaScript('shadowHost.remove()')
    // Embedded players don't report their own pop-out. One that never played is only looked for on the idle watch.
    const embedId = await inv('tab.new', { url: 'http://127.0.0.1:' + server.address().port + '/embed' })
    const embed = await page(embedId)
    let player
    for (let i = 0; i < 100 && !player; i++) {
      await wait(50)
      player = embed.mainFrame.frames.find(f => f.url.endsWith('/player'))
      if (!await player?.executeJavaScript('v.readyState > 1').catch(() => false)) player = undefined
    }
    assert.ok(player, 'Embedded player did not load')
    await wait(1200)
    result.embedded = {}
    for (const kind of ['paused', 'playing']) {
      if (kind === 'playing') {
        await player.executeJavaScript('v.play()', true)
        await wait(1200)
      }
      await player.executeJavaScript('v.requestPictureInPicture().then(() => true)', true)
      const start = performance.now()
      const mine = async () => (await overlay.executeJavaScript('window.openarc.invoke("pip.state")'))?.tabId === embedId
      while (!await mine() && performance.now() - start < 4000) await wait(20)
      result.embedded[kind] = Math.round(performance.now() - start)
      assert.ok(await mine(), 'Missing OpenArc controls over the ' + kind + ' embedded player')
      await cmd('close')
      assert.equal(await player.executeJavaScript('!!document.pictureInPictureElement'), false)
      await wait(400)
    }
    assert.ok(result.embedded.playing < 1500 && result.embedded.paused < 3000, 'Slow adoption ' + JSON.stringify(result.embedded))
    await inv('tab.close', { tabId: embedId })
    await inv('tab.activate', { tabId: id })
    await wait(600)
    // The controls name the site. A video its opener wrote into a window that is still waiting belongs to none.
    const known = (await inv('state.get')).tabs
    await wc.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', '<button id=ask style="position:fixed;inset:0 auto auto 0;width:80px;height:40px">Ask</button>'); ask.onclick = () => { window.child = open('http://localhost:${server.address().port}/never') }; 0`)
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 20, y: 20, button: 'left', clickCount: 1 })
    let waiting
    for (let i = 0; i < 100 && !waiting; i++) {
      await wait(50)
      waiting = Object.values((await inv('state.get')).tabs).find(tab => !known[tab.id])
    }
    assert.ok(waiting?.uncommitted, 'Missing window that waits for its site')
    await wc.executeJavaScript(`child.document.write('<video id=v muted playsinline src="${new URL(wc.getURL()).origin}/movie.mp4"></video>'); 0`)
    // Frame access works before a page commits. WebContents.executeJavaScript would wait for a load.
    await (await page(waiting.id)).mainFrame.executeJavaScript('v.play().then(() => v.requestPictureInPicture()).then(() => true)', true)
    const floating = () => overlay.executeJavaScript('window.openarc.invoke("pip.state")')
    for (let i = 0; i < 80 && (await floating())?.tabId !== waiting.id; i++) await wait(50)
    result.waiting = await floating()
    assert.equal(result.waiting?.tabId, waiting.id, 'Missing OpenArc controls over the written player')
    assert.equal(result.waiting.host, '')
    await cmd('close')
    await inv('tab.close', { tabId: waiting.id })
    await wc.executeJavaScript('ask.remove()')
    await inv('tab.activate', { tabId: id })
    await wait(600)
    // An unresponsive player cannot keep the decoder awake or strand every later attempt until navigation.
    await wc.executeJavaScript('v.requestPictureInPicture = () => new Promise(resolve => { window.settleOld = resolve }); true')
    const before = wc.listenerCount('destroyed')
    await inv('tab.media', { tabId: id, command: 'pip' })
    assert.equal(wc.getBackgroundThrottling(), false)
    for (let i = 0; i < 100 && !wc.getBackgroundThrottling(); i++) await wait(50)
    assert.equal(wc.getBackgroundThrottling(), true, 'Pending PiP held the decoding exemption')
    assert.equal(wc.listenerCount('destroyed'), before)
    await wc.executeJavaScript('delete v.requestPictureInPicture')
    await show()
    await wc.executeJavaScript('window.settleOld()')
    await wait(550)
    assert.equal((await state())[0], true, 'A late result interrupted the new PiP session')
    assert.equal(wc.getBackgroundThrottling(), false)
    await cmd('backToTab')
    assert.equal((await state())[0], false)
    await wc.executeJavaScript('v.play()', true)
    await show()
    const failed = overlay
    failed.emit('render-process-gone', {}, { reason: 'crashed' })
    for (let i = 0; i < 60 && (!failed.isDestroyed() || (await state())[0]); i++) await wait(50)
    assert.ok(failed.isDestroyed() && wc.getBackgroundThrottling(), 'Dead controls retained the decoding exemption')
    assert.deepEqual((await state()).slice(0, 2), [false, false], 'Losing the controls should return playback to the page')
    await show()
    assert.ok(overlay !== failed && await adopted(), 'Video controls were not recreated')
    await cmd('backToTab')
    assert.equal((await state())[0], false)
    await wc.executeJavaScript('v.pause()')
    // The peer can load an independent copy of the paused Today row. Return to
    // the detached original, even while the peer is the focused window.
    const startup = require('./wait-for-startup.cjs')
    const attached = (owner, page) => owner.contentView.children.some(v => v.webContents === page && v.getVisible())
    await inv('command.run', { id: 'window.new' })
    const peer = await startup('second browser window', () => BaseWindow.getAllWindows().find(w =>
      w !== win && w.isVisible() && w.contentView.children.some(v => v.webContents?.getURL().includes('view=shell') && !v.webContents.isLoading())))
    globalThis.__testWindowVisibility(peer)
    try {
      const otherShell = peer.contentView.children.find(v => v.webContents?.getURL().includes('view=shell')).webContents
      const other = (...args) => otherShell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
      await other('overlay.close')
      await startup('paused Today row', async () => !(await inv('state.get')).tabs[id].media?.playing)
      await other('tab.activate', { tabId: id })
      const copy = await startup('independent video document', () => webContents.getAllWebContents().find(page =>
        page !== wc && page.getURL() === wc.getURL() && !page.isLoading() && attached(peer, page)))
      await copy.executeJavaScript('v.pause()')
      assert.ok(attached(win, wc))
      win.emit('focus')
      await show()
      await step(blank)
      assert.ok(!attached(win, wc) && attached(peer, copy))
      peer.emit('focus')
      await cmd('backToTab')
      assert.equal((await state())[0], false)
      assert.ok(attached(win, wc) && attached(peer, copy), 'Back to Tab must restore the source document and leave the peer untouched')
      assert.equal((await inv('state.get')).windows[win.id].focusedTabId, id)
    } finally {
      if (!peer.isDestroyed()) peer.close()
      win.emit('focus')
    }
    // Navigation should release the exemption immediately, without waiting for the deadline.
    await wc.executeJavaScript('v.requestPictureInPicture = () => new Promise(() => {}); true')
    await inv('tab.media', { tabId: id, command: 'pip' })
    assert.equal(wc.getBackgroundThrottling(), false)
    wc.once('did-start-navigation', () => { result.reset = wc.getBackgroundThrottling() })
    await wc.loadURL('about:blank')
    assert.equal(result.reset, true)
    await wc.loadURL('http://127.0.0.1:' + server.address().port + '/')
    await wc.executeJavaScript('v.play()', true)
    await show()
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    assert.ok(wc.getBackgroundThrottling(), 'A crashed video kept the decoder exemption')
    assert.equal(await overlay.executeJavaScript('window.openarc.invoke("pip.state")'), null)
    assert.ok(!BaseWindow.getAllWindows().some(w => w.isVisible() && w.contentView.children.some(v => v.webContents === overlay)))
    // A synthetic crash leaves the real Chromium media element running.
    await wc.executeJavaScript('document.pictureInPictureElement && document.exitPictureInPicture()')
    return { ...result, checks: { mediaLifecycle: true, sharedWindowReturn: true, nestedShadowPlayer: true, embeddedPlayer: true, stalledRequestRecovered: true, navigationCleanup: true, simulatedControlsCrash: true, simulatedVideoCrash: true }, failed: [] }
  } finally {
    server.close()
  }
}
