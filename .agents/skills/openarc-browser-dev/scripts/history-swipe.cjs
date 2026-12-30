const waitForStartup = require('./wait-for-startup.cjs')

// Use Chromium input events so the preload receives trusted wheel events in both origins.
module.exports = async req => {
  const { app, webContents, ipcMain, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const view = target => win.contentView.children.find(v => v.webContents === target && v.getVisible())
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = await act('state.get')
  if (Object.keys(state.windows).length !== 1 || Object.keys(state.tabs).length) throw Error('Start with one blank window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const serve = async html => {
    const server = req('node:http').createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end(html)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return server
  }
  const origin = server => 'http://127.0.0.1:' + server.address().port
  const carousel = `<!doctype html><title>History swipe</title>
    <style>body{margin:0}#rail{width:200px;height:80px;overflow-x:auto}#rail div{width:280px;height:40px;background:teal}</style>
    <div id="rail"><div></div></div>
    <canvas width="60" height="80" style="position:absolute;left:208px;top:0"></canvas>
    <section style="position:absolute;left:294px;top:0;width:52px;height:80px;overflow-y:auto"><div style="height:5000px">List</div></section>
    <script>
      const rail = document.getElementById('rail')
      rail.scrollLeft = 80
      window.orbits = 0
      document.querySelector('canvas').addEventListener('wheel', e => {
        e.preventDefault()
        if (e.isTrusted && e.defaultPrevented) window.orbits++
      }, { passive: false })
      window.trusted = 0
      window.travel = 0
      window.addEventListener('wheel', e => {
        if (!e.isTrusted) return
        window.trusted++
        window.travel += e.deltaX
      }, {passive:true})
    </script>`
  const child = await serve(carousel)
  const server = await serve(carousel + '<iframe style="display:block;border:0;width:350px;height:130px" src="' + origin(child) + '/frame"></iframe>')
  const checks = {}
  const samples = {}
  let wc
  try {
    const id = await act('tab.new', { url: origin(server) + '/page' })
    wc = await until(async () => webContents.fromId((await act('state.get')).tabs[id]?.webContentsId ?? -1), 'page')
    wc.setBackgroundThrottling(false)
    const run = code => wc.executeJavaScript(code)
    await waitForStartup('/page', () => wc.getURL() === origin(server) + '/page' && wc.getTitle() === 'History swipe')
    const frame = await until(() => wc.mainFrame.frames.find(f => f.url === origin(child) + '/frame'), 'cross-origin frame')
    await until(() => run('document.readyState === "complete" && document.visibilityState === "visible"'), 'visible page')
    // Without user activation Chromium can skip the original entry during Back.
    await wc.executeJavaScript("history.pushState(null, '', '#second')", true)
    await until(() => wc.navigationHistory.canGoBack(), 'usable back entry')
    const arrow = await until(() => webContents.getAllWebContents().find(w => w.getURL().includes('hud=swipe')), 'prewarmed swipe indicator')
    checks.detachedPrewarm = !win.contentView.children.some(v => v.webContents === arrow)
    const second = () => wc.getURL().endsWith('#second')
    wc.debugger.attach('1.3')
    await require('./capture-view.cjs')(wc)
    let drags = 0
    const count = event => { if (event.sender === wc) drags++ }
    ipcMain.on('window-drag-move', count)
    try {
      const mouse = (type, x, buttons) => wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y: 8, button: 'left', buttons, clickCount: 1 })
      for (const x of [232, 300]) {
        await mouse('mousePressed', x, 1)
        await mouse('mouseMoved', x + 10, 1)
        await mouse('mouseReleased', x + 10, 0)
        await wait(100)
        if (x === 232) checks.canvasDrag = drags === 0
        else checks.windowDrag = drags > 0
      }
    } finally {
      ipcMain.off('window-drag-move', count)
    }
    const wheel = async (x, y, deltaX, deltaY = 0, source = wc, modifiers = 0) => {
      const send = data => source.debugger.sendCommand('Input.dispatchMouseEvent', { x, y, ...data })
      await send({ type: 'mouseMoved' })
      await send({ type: 'mouseWheel', deltaX, deltaY, modifiers })
    }
    const regions = [['page', 24, wc], ['frame', 104, frame]]
    for (const [name, y, target] of regions) {
      const read = code => target.executeJavaScript(code)
      await until(() => read('document.getElementById("rail").scrollLeft === 80'), name + ' scrollable rail')
      // A single compositor tick can use all the remaining rail width before
      // the passive listener runs. There is no follow-up wheel to cancel Back.
      await wheel(60, y, -340)
      await until(() => read('document.getElementById("rail").scrollLeft === 0'), name + ' single tick')
      await wait(450)
      checks[name + 'SingleTick'] = second()
      if (!second()) {
        wc.navigationHistory.goForward()
        await until(second, 'recover after unintended Back')
      }
      await read('document.getElementById("rail").scrollLeft = 80')
      await wait(350)
      const start = await read('window.trusted')
      await wheel(60, y, -100)
      await until(() => read('document.getElementById("rail").scrollLeft === 0'), name + ' rail edge')
      await wheel(60, y, -340)
      await wait(450)
      checks[name + 'Carousel'] = second() && await read('window.trusted') >= start + 2
      await read('document.getElementById("rail").style.overscrollBehaviorX = "contain"')
      await wheel(60, y, -340)
      await wait(450)
      checks[name + 'Contain'] = second() && await read('window.trusted') >= start + 3
      await wheel(232, y, -340)
      await wait(450)
      checks[name + 'Canvas'] = second() && await read('window.orbits === 1')
      await wheel(280, y, -70)
      await wait(450)
      checks[name + 'Short'] = second()
      await wheel(280, y, -340)
      await wait(450)
      checks[name + 'Back'] = wc.getURL() === origin(server) + '/page'
      await wheel(280, y, 340)
      await wait(450)
      checks[name + 'Forward'] = second()
    }
    // Keep the same touch through initial horizontal jitter, a vertical list scroll
    // and a sideways tail. Test the native page and the actual topmost popup view.
    for (const source of [wc, overlay]) {
      if (source === overlay) {
        await act('overlay.open', { kind: 'siteControls', tabId: id, anchor: { x: 20, y: 54, width: 24, height: 28 } })
        await until(() => view(overlay) && overlay.executeJavaScript('!!document.querySelector("[data-scroll-behind]")'), 'site controls')
        overlay.setBackgroundThrottling(false)
        overlay.debugger.attach('1.3')
        await wait(300)
      }
      const offset = source === overlay ? view(wc).getBounds() : { x: 0, y: 0 }
      for (const [name, y, target] of regions) {
        const prefix = name + (source === overlay ? 'Popup' : '')
        const read = code => target.executeJavaScript(code)
        const position = () => read('({ x: window.travel, top: document.querySelector("section").scrollTop })')
        const move = (xDelta, yDelta, modifiers) => wheel(318 + offset.x, y + offset.y, xDelta, yDelta, source, modifiers)
        const gesture = async ticks => {
          wc.send('swipe-phase', 'begin')
          for (const [dx, dy] of ticks) {
            await move(dx, dy)
            await wait(45)
          }
          wc.send('swipe-phase', 'end')
          await wait(350)
        }
        for (const [label, ticks] of [
          ['VerticalDrift', [[-6, 0], ...Array(6).fill([-45, 120])]],
          ['VerticalTurn', [[0, 240], [0, 180], [-140, 0], [-140, 0]]]
        ]) {
          const start = await position()
          await gesture(ticks)
          const end = await position()
          const result = samples[prefix + label] = { dx: end.x - start.x, scrolled: end.top - start.top, stayed: second() }
          checks[prefix + label] = result.stayed && result.dx <= -260 && result.scrolled > 0 && (source !== overlay || !!view(overlay))
          if (!second()) {
            wc.navigationHistory.goForward()
            await until(second, 'recover after ' + prefix + label)
          }
        }
        if (source === overlay) {
          const start = await read('window.trusted')
          await move(-340, 64, 2)
          await wait(350)
          checks[prefix + 'ControlWheel'] = second() && !!view(overlay) && await read('window.trusted') === start
        } else {
          await gesture([[0, 1], [-150, 8], [-130, 15]])
          checks[prefix + 'HorizontalDrift'] = wc.getURL() === origin(server) + '/page'
          if (!second()) {
            wc.navigationHistory.goForward()
            await until(second, 'restore after ' + prefix + ' horizontal swipe')
          }
        }
      }
    }
    await act('overlay.close')
    await until(() => !view(overlay), 'closed site controls')
    // Simulate native phase boundaries while the actual wheel still goes through Chromium.
    wc.send('swipe-phase', 'begin')
    await wheel(280, 24, -340)
    await wait(350)
    checks.hold = second()
    checks.arrowVisible = !!view(arrow)
    wc.send('swipe-phase', 'cancel')
    await wait(350)
    checks.cancel = second()
    checks.arrowDismissed = !view(arrow)
    wc.send('swipe-phase', 'begin')
    await wheel(280, 24, -340)
    wc.send('swipe-phase', 'end')
    await wait(450)
    checks.lift = wc.getURL() === origin(server) + '/page'
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (overlay && !overlay.isDestroyed() && overlay.debugger.isAttached()) overlay.debugger.detach()
    if (wc && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    server.close()
    child.close()
  }
}
