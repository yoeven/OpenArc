// Trusted wheel events with simulated native touch, momentum and window focus boundaries.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const run = code => shell.executeJavaScript(code)
  const act = (...args) => run('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const start = await act('state.get')
  if (!win || Object.keys(start.windows).length !== 1 || Object.keys(start.tabs).length || start.spaces.length !== 1) throw Error('Start with one empty main window')
  win.setSize(1280, 560)
  await act('settings.update', { sidebarPosition: 'left', searchSuggestions: false })
  const first = start.spaces[0].id
  const profileId = await act('profile.new', { name: 'Side' })
  const second = await act('space.new', { name: 'Two', icon: '★', profileId })
  for (let i = 0; i < 14; i++) await act('tab.new', { url: 'about:blank', background: true })
  const third = await act('space.new', { name: 'Three', icon: '★' })
  const order = [first, second, third]
  const phase = name => shell.send('sidebarPhase', name)
  const list = `document.querySelector('[data-space-page="${second}"] > .oa-scroll')`
  const active = async () => (await act('state.get')).windows[win.id].activeSpaceId
  const checks = {}
  const samples = {}
  const inspect = async (stage, expected) => {
    await wait(500)
    const id = await active()
    const sample = await run(`(() => {
      const s = document.querySelector('[data-sidebar]')
      const page = document.querySelector('[data-space-page="${id}"]')
      return {
        x: page && page.getBoundingClientRect().left - s.getBoundingClientRect().left,
        hit: document.elementFromPoint(80, 270)?.closest('[data-space-page]') === page,
        top: ${list}.scrollTop
      }
    })()`)
    samples[stage] = { index: order.indexOf(id), ...sample }
    checks[stage] = id === expected && sample.hit && Math.abs(sample.x) < 1
  }
  const beginMiddle = async () => {
    phase('cancel')
    if (await active() !== second) {
      await act('space.activate', { spaceId: second })
      await wait(450)
    }
    await run(list + '.scrollTop = 0')
    phase('begin')
  }
  const wheel = async (deltaX, deltaY = 0) => {
    await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 80, y: 270, deltaX, deltaY })
    await wait(60)
  }
  try {
    shell.debugger.attach('1.3')
    shell.setBackgroundThrottling(false)
    await wait(450)
    await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 80, y: 270 })
    await beginMiddle()
    await wheel(10)
    phase('cancel')
    await wheel(34)
    await inspect('cancelTail', second)

    await beginMiddle()
    await wheel(11)
    await wheel(-10)
    phase('end')
    await inspect('shortReversal', second)

    await beginMiddle()
    await wheel(41)
    phase('end')
    phase('begin')
    await wheel(-39)
    phase('end')
    await inspect('quickReverse', second)

    await beginMiddle()
    await wheel(-48)
    phase('begin')
    await wheel(55)
    phase('end')
    phase('momentum-begin')
    await wait(330)
    await wheel(49)
    phase('momentum-end')
    await inspect('duplicateBeginAndMomentum', first)

    await beginMiddle()
    await wheel(-42)
    shell.send('windowFocus', false)
    await wheel(45)
    shell.send('windowFocus', true)
    phase('end')
    await inspect('blurTail', first)

    // A popup can take the end of a gesture while a late phase is still
    // queued for the main window. Suppress its tail, then accept mouse input.
    for (const late of ['momentum-begin', 'begin']) {
      await beginMiddle()
      await wheel(-42)
      shell.send('windowFocus', false)
      phase(late)
      if (late === 'begin') await wheel(0, 45)
      shell.send('windowFocus', true)
      await wheel(45)
      await inspect(late + 'AfterBlurTail', first)
      await wheel(45)
      await inspect(late + 'AfterBlurRecovery', second)
    }

    await beginMiddle()
    await wheel(-42)
    await wait(1150)
    await wheel(45)
    await inspect('heldTouch', first)
    phase('begin')
    await wheel(45)
    phase('end')
    await inspect('missingTouchEnd', second)

    await beginMiddle()
    await wheel(-10)
    await wait(400)
    phase('begin')
    await wheel(-10)
    phase('end')
    await inspect('missingPartialEnd', second)

    await beginMiddle()
    await wheel(-42)
    phase('end')
    phase('momentum-begin')
    for (let i = 0; i < 3; i++) {
      await wait(380)
      await wheel(45)
    }
    await inspect('longMomentum', first)
    await wait(650)
    await wheel(45)
    await inspect('missingMomentumEnd', second)

    await beginMiddle()
    await wheel(1, 51)
    await wheel(-45, 95)
    phase('end')
    await inspect('vertical', second)
    checks.scrolled = samples.vertical.top > 80

    await beginMiddle()
    await wheel(6)
    await wheel(12, 140)
    phase('end')
    await inspect('verticalAfterJitter', second)
    checks.jitterScrolled = samples.verticalAfterJitter.top > 80
    if (dir) req('node:fs').writeFileSync(dir + '/vertical.png', await require('./capture-view.cjs')(shell))

    await beginMiddle()
    await wheel(-10)
    phase('end')
    phase('momentum-begin')
    await wheel(-44)
    phase('begin')
    await wheel(39)
    phase('end')
    await inspect('touchBreaksMomentum', third)

    await beginMiddle()
    phase('end')
    await wait(350)
    await wheel(54)
    await wheel(-56)
    await inspect('mouseBurst', third)
    await wheel(-56)
    await inspect('mouseNext', second)
  } finally {
    phase('cancel')
    shell.send('windowFocus', true)
    if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
  }
  return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
}
