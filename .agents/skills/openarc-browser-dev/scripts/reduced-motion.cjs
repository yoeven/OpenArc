// Change the renderer preference through CDP. No OS setting, physical device or clipboard access.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, clipboard, screen, systemPreferences } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !app.commandLine.hasSwitch('use-mock-keychain') || !process.env.OA_TEST_WINDOW) throw Error('Requires isolated development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes(name))
  const shell = view('view=shell')
  const overlay = view('view=overlay')
  const throttling = overlay.getBackgroundThrottling()
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires empty test profile')
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 160; i++) {
      const result = await test()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const attached = new Set()
  const emulate = async (wc, reduce) => {
    if (!attached.has(wc)) {
      wc.debugger.attach('1.3')
      attached.add(wc)
    }
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] })
    await wait(70)
  }
  const checks = {}
  const samples = {}
  const server = req('node:http').createServer((request, res) => {
    if (request.url !== '/download') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Motion fixture</title>')
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="motion.txt"' })
    const timer = setInterval(() => res.write(Buffer.alloc(4096)), 40)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const origin = 'http://127.0.0.1:' + server.address().port
  const { writeText } = clipboard
  const noop = () => {}
  const display = screen.on('display-added', noop)
  display.off('display-added', noop)
  const cursor = display.getCursorScreenPoint
  const animation = systemPreferences.getAnimationSettings
  try {
    clipboard.writeText = () => {}
    overlay.setBackgroundThrottling(false)
    await emulate(shell, false)
    await emulate(overlay, false)
    const first = await invoke('tab.new', { url: origin + '/1' })
    const tabId = await invoke('tab.new', { url: origin + '/2' })
    const hud = await until(() => view('hud=toast'), 'toast view')
    const copy = () => shell.executeJavaScript(`document.querySelector('button[title="Copy Link"]').click()`)
    await emulate(hud, false)
    await copy()
    samples.toastReadyMs = await require('./wait-for-toast.cjs')(hud, 500)
    await copy()
    const card = () => hud.executeJavaScript(`[document.querySelectorAll('[role=status]').length, document.getAnimations().length]`)
    // A passive HUD can receive the media query event several frames after CDP acknowledges it.
    // Hold the running repeat mid-flight so it cannot finish before the preference arrives.
    samples.normalToast = await until(() => hud.executeJavaScript(`(() => {
      const cards = document.querySelectorAll('[role=status]')
      const animations = document.getAnimations()
      const animation = animations.find(a => a.effect.target === cards[0] && a.playState === 'running')
      if (!animation) return
      animation.pause()
      animation.currentTime = animation.effect.getTiming().duration / 2
      const start = performance.now()
      const probe = window.toastProbe = { animation, card: cards[0] }
      animation.finished.then(() => probe.outcome = 'finished', error => probe.outcome = error.name)
      matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', event => {
        if (event.matches) probe.changeMs = Math.round(performance.now() - start)
      }, { once: true })
      return [cards.length, animations.length]
    })()`), 'running toast repeat')
    await emulate(hud, true)
    samples.cancellation = await until(() => hud.executeJavaScript(`(() => {
      const { animation, card, outcome, changeMs } = window.toastProbe
      if (!outcome || changeMs === undefined) return
      delete window.toastProbe
      return { outcome, changeMs, state: animation.playState, sameCard: card === document.querySelector('[role=status]') }
    })()`), 'toast motion preference change')
    const { outcome, state, sameCard } = samples.cancellation
    checks.cancelledRepeat = outcome === 'AbortError' && state === 'idle' && sameCard
    samples.reducedToast = await card()
    checks.toast = samples.normalToast.join() === '1,1' && samples.reducedToast.join() === '1,0'
    await hud.executeJavaScript(`window.scales = 0
      window.monitor = setInterval(() => {
        if (document.getAnimations().length) window.scales++
      }, 20)`)
    const indicators = () => shell.executeJavaScript(`['oa-spin', 'oa-page-loading', 'oa-rec-dot', 'oa-pip-mark', 'oa-pip-track', 'oa-pip-chat', 'transition-transform', 'transition-all', 'oa-space-mark', 'oa-icon-btn', 'oa-row', 'transition-opacity', 'transition-colors', 'oa-pip-layer', 'oa-pip-tile'].map(name => {
      const el = document.createElement('div')
      el.className = name
      document.body.append(el)
      const s = getComputedStyle(el)
      const sample = [s.animationName, s.transitionDuration, s.opacity]
      el.remove()
      return sample
    })`)
    samples.moving = await indicators()
    await emulate(shell, true)
    samples.still = await indicators()
    checks.normalIndicators = samples.moving.slice(0, 3).every(([animation]) => animation !== 'none') && samples.moving.slice(3).every(([, transition]) => transition !== '0s')
    checks.stillIndicators = samples.still.every(([animation, transition, opacity]) => animation === 'none' && transition === '0s' && Number(opacity) > 0)
    const heights = id => shell.executeJavaScript(`new Promise(done => {
      const node = document.querySelector('[data-tab-row="${id}"]').parentElement
      const frames = []
      function measure() {
        frames.push(node.getBoundingClientRect().height)
        if (node.isConnected && frames.length < 150) requestAnimationFrame(measure)
        else done([...new Set(frames)])
      }
      measure()
      void window.openarc.invoke('tab.archive', {tabId: ${JSON.stringify(id)}})
    })`)
    samples.removed = await heights(first)
    checks.archive = samples.removed.join() === '41,0'
    const second = await invoke('tab.new', { url: origin + '/3' })
    await wait(260)
    await emulate(shell, false)
    samples.reenabled = await heights(second)
    checks.archiveRestored = samples.reenabled.some(n => n > 0 && n < 41)
    await emulate(shell, true)
    const openCard = async compact => {
      await overlay.executeJavaScript(`(() => {
        window.cardFrames = []
        const observer = new MutationObserver(() => {
          const card = document.querySelector('input[role=combobox]')?.closest('[data-scroll-behind]')?.firstElementChild
          if (!card) return
          observer.disconnect()
          const start = performance.now()
          function sample() {
            const style = getComputedStyle(card)
            window.cardFrames.push([Number(style.opacity), new DOMMatrix(style.transform === 'none' ? undefined : style.transform).a])
            if (performance.now() - start < 200) requestAnimationFrame(sample)
          }
          sample()
        })
        observer.observe(document.body, { childList: true, subtree: true })
      })()`)
      const options = compact ? { mode: 'current', tabId, query: origin + '/2', anchor: { x: 8, y: 10, width: 222, height: 40 } } : { mode: 'new' }
      await invoke('overlay.open', { kind: 'commandBar', ...options })
      await wait(330)
      const frames = await overlay.executeJavaScript('window.cardFrames')
      await invoke('overlay.close')
      await wait(200)
      return frames
    }
    await emulate(overlay, true)
    samples.stillCards = [await openCard(false), await openCard(true)]
    checks.stillCards = samples.stillCards.every(frames => frames.length && frames.every(([opacity, scale]) => opacity === 1 && scale === 1))
    // Cards with a pointer grow out of it and shrink back, unless motion is reduced.
    const popovers = async () => {
      const seen = {}
      for (const [kind, extra] of [['siteControls', {}], ['toolbarExtensions', {}], ['spaceEditor', { spaceId: (await invoke('state.get')).spaces[0].id, mode: 'theme' }]]) {
        const sample = `new Promise(done => {
          const frames = []
          const start = performance.now()
          let pivot
          function measure() {
            const card = document.querySelector('[role=dialog]') ?? document.querySelector('button, input')?.closest('div[style*="transform-origin"]')
            if (card) {
              const style = getComputedStyle(card)
              const r = card.getBoundingClientRect()
              const scale = r.width / card.offsetWidth
              const [x, y] = style.transformOrigin.split(' ').map(parseFloat)
              const at = [r.x + x * scale, r.y + y * scale]
              pivot ??= at
              frames.push([Number(style.opacity), scale, Math.hypot(at[0] - pivot[0], at[1] - pivot[1]), !!card.closest('[inert]')])
            }
            if (performance.now() - start < 420) requestAnimationFrame(measure)
            else done(frames)
          }
          measure()
        })`
        const both = async action => (await Promise.all([overlay.executeJavaScript(sample), action()]))[0]
        const open = await both(() => invoke('overlay.open', { kind, tabId, anchor: { x: 200, y: 200, width: 24, height: 24 }, ...extra }))
        const close = await both(() => invoke('overlay.close'))
        seen[kind] = { open, close }
      }
      return seen
    }
    samples.stillPopovers = await popovers()
    checks.stillPopovers = Object.values(samples.stillPopovers).every(({ open, close }) => open.length && [...open, ...close].every(([opacity, scale]) => opacity === 1 && Math.abs(scale - 1) < 0.001) && close.length < 4)
    await emulate(overlay, false)
    samples.instantCards = [await openCard(false), await openCard(true)]
    checks.instantCards = samples.instantCards.every(frames => frames.length && frames.every(([opacity, scale]) => opacity === 1 && scale === 1))
    samples.movingPopovers = await popovers()
    checks.movingPopovers = Object.values(samples.movingPopovers).every(({ open, close }) => {
      const scales = open.map(([, scale]) => scale)
      const leaving = close.filter(([, scale]) => scale < 0.99)
      return scales[0] < 0.3 && open[0][0] < 0.4 && Math.max(...scales) > 1.005 && Math.max(...scales) < 1.025 && Math.abs(scales.at(-1) - 1) < 0.003 && open.at(-1)[0] === 1 &&
        leaving.length > 2 && leaving.at(-1)[1] < 0.3 && leaving.every(([opacity, scale, , inert], i) => inert && Math.abs(opacity - scale) < 0.05 && (!i || scale <= leaving[i - 1][1])) &&
        [...open, ...close].every(([, , moved]) => moved < 1)
    })
    const requests = []
    overlay.ipc.handle('action', (_, action, payload) => { requests.push([action, payload]) })
    await invoke('overlay.open', { kind: 'deviceChooser', tabId, chooser: { requestId: 'motion-fixture', kind: 'bluetooth', origin, devices: [] } })
    await wait(320)
    const picker = () => overlay.executeJavaScript(`[document.querySelector('[role=status]')?.innerText, document.querySelector('.oa-spin')?.getAnimations().length, document.activeElement.innerText]`)
    samples.searching = await picker()
    await emulate(overlay, true)
    samples.frozen = await picker()
    checks.picker = samples.searching[1] === 1 && samples.frozen[1] === 0 && samples.frozen[0] === 'Searching for devices…' && samples.frozen[2] === 'Cancel'
    if (dir) req('node:fs').writeFileSync(dir + '/picker.png', await require('./capture-view.cjs')(overlay))
    for (const type of ['rawKeyDown', 'keyUp']) await overlay.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await wait(100)
    overlay.ipc.removeHandler('action')
    checks.keyboard = requests.filter(([name, value]) => name === 'overlay.dismissRequest' && value.requestId === 'motion-fixture').length === 1
    await invoke('overlay.close')
    await invoke('settings.update', { downloadPath: app.getPath('userData'), askWhereToSave: false })
    const page = webContents.fromId((await invoke('state.get')).tabs[tabId].webContentsId)
    page.downloadURL(origin + '/download')
    const download = () => shell.executeJavaScript(`(() => {
      const bar = document.querySelector('[role=progressbar][aria-label="motion.txt"]')
      if (!bar) return
      const s = getComputedStyle(bar.firstElementChild)
      return [s.animationName, s.maskImage, bar.hasAttribute('aria-valuenow'), s.transitionProperty]
    })()`)
    samples.stillDownload = await until(download, 'indeterminate download')
    if (dir) req('node:fs').writeFileSync(dir + '/download.png', await require('./capture-view.cjs')(shell))
    await emulate(shell, false)
    samples.normalDownload = await download()
    checks.download = samples.stillDownload[0] === 'none' && samples.stillDownload[1] !== 'none' && !samples.stillDownload[2] && samples.stillDownload[3] === 'none' && samples.normalDownload[0] === 'oa-transfer'
    const id = (await invoke('state.get')).downloads[0].id
    await invoke('download.pause', { id })
    await emulate(shell, true)
    samples.paused = await download()
    checks.paused = samples.paused[0] === 'none' && samples.paused[1] !== 'none' && !samples.paused[2]
    await invoke('download.cancel', { id })
    await until(async () => (await card())[0] === 0, 'toast expiry')
    samples.exitMotion = await hud.executeJavaScript('clearInterval(window.monitor), window.scales')
    checks.expired = samples.exitMotion === 0 && (await card()).join() === '0,0'
    await copy()
    await until(async () => (await card())[0], 'reduced toast')
    checks.repeat = (await card()).join() === '1,0'
    await emulate(hud, false)
    await copy()
    await until(async () => (await card())[1], 'restored toast animation')
    checks.restore = (await card()).join() === '1,1'
    await invoke('tab.activate', { tabId })
    await wait(180)
    await page.executeJavaScript('location.assign("/4")', true)
    await until(() => page.navigationHistory.canGoBack(), 'back history')
    const swipe = await until(() => view('hud=swipe'), 'swipe view')
    await emulate(swipe, false)
    const arrow = async progress => {
      swipe.send('swipe', { side: 'left', progress })
      await wait(150)
      return swipe.executeJavaScript(`(() => {
        const el = document.querySelector('span:has(svg)')
        return el && [el.style.transform, getComputedStyle(el).transitionDuration, el.style.width]
      })()`)
    }
    samples.normalArrow = await arrow(0.6)
    await emulate(swipe, true)
    samples.reducedArrow = await arrow(1)
    checks.swipe = !!samples.normalArrow?.[0] && samples.normalArrow[1] === '0.14s' && samples.reducedArrow?.join() === ',0s,80px'
    swipe.send('swipe', null)
    await invoke('sidebar.toggle')
    await wait(320)
    const bounds = win.getContentBounds()
    display.getCursorScreenPoint = () => ({ x: bounds.x + 80, y: bounds.y + 130 })
    await invoke('overlay.open', { kind: 'sidebar' })
    await require('./capture-view.cjs')(overlay)
    const reveal = () => overlay.executeJavaScript(`(() => {
      const panel = document.querySelector('[data-sidebar]')?.closest('[aria-hidden]')
      return panel && [panel.ariaHidden, panel.inert, getComputedStyle(panel).transitionDuration, panel.getBoundingClientRect().x]
    })()`)
    await until(async () => (await reveal())?.[3] >= 0, 'sidebar reveal')
    samples.reducedSidebar = await reveal()
    checks.hover = samples.reducedSidebar.join() === 'false,false,0s,5'
    await invoke('overlay.close')
    await wait(240)
    samples.closedSidebar = await reveal()
    checks.hidden = samples.closedSidebar?.[0] === 'true' && samples.closedSidebar[1]
    // The closed sidebar is invisible at once, but its native view takes clicks until it leaves the window.
    const attachedOverlay = () => win.contentView.children.some(v => v.webContents === overlay)
    const release = async reduce => {
      systemPreferences.getAnimationSettings = () => ({ ...animation.call(systemPreferences), prefersReducedMotion: reduce })
      await invoke('overlay.open', { kind: 'sidebar' })
      await until(attachedOverlay, 'hover sidebar')
      await wait(300)
      const start = performance.now()
      const closed = invoke('overlay.close')
      while (attachedOverlay() && performance.now() - start < 2000) await wait(4)
      await closed
      return Math.round(performance.now() - start)
    }
    samples.release = { reduced: await release(true), moving: await release(false) }
    checks.releasesClicks = samples.release.reduced < 120 && samples.release.moving >= 145
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    display.getCursorScreenPoint = cursor
    systemPreferences.getAnimationSettings = animation
    clipboard.writeText = writeText
    if (!overlay.isDestroyed()) {
      overlay.ipc.removeHandler('action')
      overlay.setBackgroundThrottling(throttling)
    }
    for (const wc of attached) if (!wc.isDestroyed()) wc.debugger.detach()
    server.closeAllConnections()
    server.close()
  }
}
