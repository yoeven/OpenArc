module.exports = async (req, dir, mode = 'background') => {
  const assert = req('node:assert/strict')
  const { app, webContents, BaseWindow, ipcMain } = req('electron')
  const visible = mode === 'visible'
  if (app.isPackaged || (visible ? process.platform !== 'darwin' || process.env.OA_TEST_WINDOW : mode !== 'background' || process.env.OA_TEST_WINDOW !== 'desktop') ||
      visible !== app.commandLine.hasSwitch('oa-visible-test') ||
      !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires the matching isolated launcher')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents === shell))
  if (visible) assert.ok(win.isFocused())
  else globalThis.__testWindowVisibility(win)
  const inv = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (label, read, limit = 5000) => {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timed out waiting for ' + label)), limit)
    })
    try {
      while (true) {
        const value = await Promise.race([timeout, read()])
        if (value) return value
        await Promise.race([timeout, wait(40)])
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const page = async (id) => webContents.fromId((await inv('state.get')).tabs[id].webContentsId)
  await inv('settings.update', { onboarded: true, warnBeforeQuit: false, autoPip: true })
  const blank = await inv('tab.new', { url: 'openarc://history' })
  const ses = (await page(blank)).session
  const html = `<!doctype html><title>Document test</title><body>
  <script>
  window.events=[]
  navigator.mediaSession.setActionHandler('enterpictureinpicture',async()=>{
    const w=await documentPictureInPicture.requestWindow({width:340,height:360})
    if (window.leaveEmpty) {
      window.leaveEmpty = false
      return
    }
    w.document.body.innerHTML='<style>body{background:#303030;color:white}@media(display-mode:picture-in-picture){body{background:#326436}}</style><button>Expand</button>'
    w.document.querySelector('button').onclick=()=>w.resizeBy(60,40)
    w.addEventListener('pagehide',()=>events.push('hide'))
    events.push('opened')
  })
  </script>`
  ses.protocol.handle('https', () => new Response(html, { headers: { 'Content-Type': 'text/html' } }))
  try {
    const id = await inv('tab.new', { url: 'https://pip.example.test/a/index.html' })
    const wc = await page(id)
    await until('document opener', () => wc.getTitle() === 'Document test' && !wc.isLoadingMainFrame())
    const panel = () => BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents?.getURL().includes('view=pip')))
    const child = () => webContents.getAllWebContents().find((w) => w.getURL().startsWith('blob:https://pip.example.test/'))
    const activate = (tabId) => inv('tab.activate', { tabId })
    const opened = async reason => {
      await until('rendered document panel after ' + reason, async () => {
        const p = panel()
        const c = child()
        return c && p?.isVisible() && p.contentView.children.some(v => v.webContents === c) &&
          c.executeJavaScript('!!document.querySelector("button")')
      })
      // Bounds must be sampled after the 430 ms entry animation.
      await wait(500)
    }
    const closed = async (reason, observe = 350) => {
      await until(reason, () => !panel() && !child())
      // A covered opener can trigger a new automatic panel on the next visibility poll.
      await wait(observe)
      assert.ok(!panel() && !child(), reason)
    }
    ipcMain.emit('tab-live-state', { sender: wc, senderFrame: wc.mainFrame }, { capturing: true, camera: true, microphone: true, sharing: false, device: false, pip: false, formEdited: false })
    await activate(blank)
    await opened('initial tab switch')
    const c = child(),
      p = panel(),
      result = { bounds: p.getBounds() }
    const state = () =>
      c.executeJavaScript('[innerWidth,innerHeight,outerWidth,outerHeight,matchMedia("(display-mode: picture-in-picture)").matches,getComputedStyle(document.body).backgroundColor,document.baseURI]')
    result.state = await state()
    assert.deepEqual(result.state, [332, 293, 340, 360, true, 'rgb(50, 100, 54)', 'https://pip.example.test/a/index.html'])
    assert.equal(c.session, wc.session)
    assert.ok(await c.executeJavaScript('!window.openarc && !window.require && !window.process'))
    assert.equal(await wc.executeJavaScript('matchMedia("(display-mode:picture-in-picture)").matches'), false)
    await c.executeJavaScript('window.moveBy(30,20)')
    await c.executeJavaScript('window.resizeTo(550,600)')
    await wait(200)
    result.untrusted = p.getBounds()
    for (const type of ['mouseDown', 'mouseUp']) c.sendInputEvent({ type, x: 23, y: 16, button: 'left', clickCount: 1 })
    await until('resize after click', async () => p.getContentSize()[0] !== result.bounds.width && (await state())[0] !== result.state[0])
    result.resized = p.getBounds()
    result.newState = await state()
    assert.deepEqual(result.untrusted, result.bounds)
    assert.deepEqual(result.resized, { ...result.bounds, width: 400, height: 400 })
    assert.deepEqual(result.newState.slice(0, 4), [392, 333, 400, 400])
    req('fs').writeFileSync(dir + '/resized.png', (await c.capturePage()).toPNG())
    await c.executeJavaScript('window.resizeBy(70,50)')
    await wait(150)
    assert.deepEqual(p.getBounds(), result.resized, 'Resize can only consume the click once')
    if (app.commandLine.hasSwitch('use-fake-device-for-media-stream')) {
      assert.ok(!app.commandLine.hasSwitch('use-fake-ui-for-media-stream'))
      const overlay = webContents.getAllWebContents().find((w) => w.getURL().includes('view=overlay'))
      await c.executeJavaScript(`void navigator.mediaDevices.getUserMedia({audio:true,video:true}).then(stream=>{
        stream.getTracks().forEach(t=>t.stop())
        window.mediaReply = 'unexpected grant'
      }, error=>{window.mediaReply = error.name})`, true)
      result.prompt = await until('child media prompt in opener window', async () => {
        const body = await overlay.executeJavaScript('document.body.innerText')
        return body.includes('access your camera, microphone?') && body.includes('pip.example.test')
      })
      assert.equal(result.prompt, true, 'Child did not prompt in its opener window')
      await overlay.executeJavaScript('document.querySelector("[role=dialog] button").click()')
      result.mediaReply = await until('child media decision', () => c.executeJavaScript('window.mediaReply'))
      assert.equal(result.mediaReply, 'NotAllowedError')
    }
    await activate(id)
    await wait(950)
    result.touched = panel() === p && child() === c
    if (child()) await wc.executeJavaScript('documentPictureInPicture.window?.close()')
    await closed('explicit document closure')
    result.end = await wc.executeJavaScript('[events,documentPictureInPicture.window===null]')
    assert.equal(result.touched, true)
    assert.deepEqual(result.end, [['opened', 'hide'], true])
    await inv('settings.update', { autoPip: false })
    await activate(blank)
    await wait(950)
    assert.ok(!panel())
    await activate(id)
    await until('original tab visible', () => win.contentView.children.some(v => v.webContents === wc && v.getVisible()))
    await inv('settings.update', { autoPip: true })
    await activate(blank)
    await opened('re-enabling automatic pop-outs')
    assert.deepEqual(panel()?.getContentSize(), [400, 400])
    await activate(id)
    await closed('Untouched automatic panel did not close on return', 950)
    const interrupted = []
    if (visible) {
      assert.ok(win.isFocused(), 'Test lost focus')
      assert.equal(globalThis.__nativeOccluded(win), false)
      const b = win.getBounds()
      const { join } = req('node:path')
      const { realpathSync } = req('node:fs')
      assert.equal(realpathSync(join(dir, 'profile')), realpathSync(app.getPath('userData')))
      const cover = req('node:child_process').spawn(join(dir, 'cover-window'), [process.pid, b.x, b.y, b.width, b.height].map(String), { stdio: 'ignore' })
      try {
        await req('node:events').once(cover, 'spawn')
        await until('macOS to report a covered opener', () => globalThis.__nativeOccluded(win))
        await opened('native occlusion')
        assert.ok(globalThis.__nativeOccluded(win), 'Opener became visible before PiP was ready')
        assert.ok(win.isFocused(), 'Focus changed during native occlusion')
      } finally {
        if (cover.pid && cover.exitCode === null && !cover.signalCode) cover.kill()
      }
      await until('macOS to report an uncovered opener', () => !globalThis.__nativeOccluded(win))
      await closed('Panel reopened after revealing the active window', 950)
    } else {
      // An empty document has committed and resolved requestWindow but can never pass the paint check.
      const interrupt = async action => {
        await wc.executeJavaScript('window.leaveEmpty = true')
        await activate(blank)
        await until('empty document commit', () => child() && panel() && wc.executeJavaScript('!window.leaveEmpty && !!documentPictureInPicture.window'))
        const pending = child()
        const hidden = panel()
        assert.ok(pending && hidden && !hidden.isVisible())
        const ipc = pending.mainFrame.ipc
        ipc.emit('document-pip-painted', { sender: pending, senderFrame: wc.mainFrame })
        assert.ok(!hidden.isVisible(), 'A message from another document revealed an empty panel')
        if (action === 'close') await wc.executeJavaScript('documentPictureInPicture.window.close()')
        else if (action === 'crash') pending.emit('render-process-gone', {}, { reason: 'crashed' })
        else await activate(id)
        await closed('interrupt by ' + action)
        if (action !== 'return') await activate(id)
        assert.ok(pending.isDestroyed() && hidden.isDestroyed())
        assert.equal(ipc.listenerCount('document-pip-painted'), 0)
        interrupted.push(new WeakRef(pending))
      }
      await interrupt('return')
      await interrupt('close')
      await interrupt('crash')
      for (const loss of ['guest', 'controls']) {
        await activate(blank)
        await opened('before simulated ' + loss + ' crash')
        const floating = panel()
        const guest = child()
        const controls = floating.contentView.children.find(v => v.webContents?.getURL().includes('view=pip')).webContents
        const target = loss === 'guest' ? guest : controls
        target.emit('render-process-gone', {}, { reason: 'crashed' })
        await closed('Panel survived ' + loss + ' crash')
        assert.ok(floating.isDestroyed() && guest.isDestroyed() && controls.isDestroyed())
        assert.ok(!wc.isDestroyed() && wc.getBackgroundThrottling(), 'The opener must survive with normal throttling')
        await activate(id)
        await until('released document window', () => wc.executeJavaScript('documentPictureInPicture.window === null'))
      }
      const attached = owner => owner.contentView.children.some(v => v.webContents === wc && v.getVisible())
      const events = () => wc.executeJavaScript('window.events.length')
      const before = await events()
      await inv('command.run', { id: 'window.new' })
      const peer = await until('second browser window', () => BaseWindow.getAllWindows().find(w =>
        w !== win && w.isVisible() && w.contentView.children.some(v => v.webContents?.getURL().includes('view=shell'))))
      const visibility = globalThis.__testWindowVisibility(peer)
      const otherShell = peer.contentView.children.find(v => v.webContents?.getURL().includes('view=shell')).webContents
      const other = (...args) => otherShell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
      try {
        await until('second shell', () => otherShell.executeJavaScript('!!window.openarc'))
        await other('overlay.close')
        await other('tab.activate', { tabId: id })
        await until('shared call handed to second window', () => attached(peer) && !attached(win))
        win.emit('blur')
        peer.emit('focus')
        await wait(950)
        assert.ok(!panel() && !child(), 'A blurred window showing a still opened PiP over a visible call')
        assert.equal(await events(), before, 'A transient panel opened during handoff')
        visibility.covered = true
        await opened('covering the window with the live call')
        win.emit('focus')
        await until('call reclaimed by original window', () => attached(win) && !attached(peer))
        await closed('Panel did not close after the original window reclaimed the call', 950)
        const resumed = await events()
        await other('tab.activate', { tabId: blank })
        await wait(950)
        assert.ok(!panel() && !child() && attached(win), 'Switching away from a still popped out the live call')
        assert.equal(await events(), resumed)
      } finally {
        if (!peer.isDestroyed()) peer.close()
      }
    }
    await activate(blank)
    await opened('final tab switch')
    assert.ok(panel())
    await wc.loadURL('https://pip.example.test/next')
    await closed('Panel survived opener navigation', 400)
    if (interrupted.length) {
      const inspector = new (req('node:inspector').Session)()
      inspector.connect()
      try {
        await until('interrupted popup WebContents to be collected', async () => {
          await new Promise((resolve, reject) => inspector.post('HeapProfiler.collectGarbage', error => error ? reject(error) : resolve()))
          return interrupted.every(ref => !ref.deref())
        }, 3000)
        result.releasedEmptyDocuments = interrupted.length
      } finally {
        inspector.disconnect()
      }
    }
    return { ...result, checks: { automaticPanel: true, ...(visible ? { nativeOcclusion: true } : { sharedWindowHandoff: true, simulatedDocumentCrashes: true }) }, failed: [] }
  } finally {
    ses.protocol.unhandle('https')
  }
}
