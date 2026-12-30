// Run via main-eval in an isolated desktop instance. Clipboard writes never leave the fixture.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, clipboard, screen } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const find = (part) => webContents.getAllWebContents().find((wc) => wc.getURL().includes(part))
  const shell = find('view=shell')
  const overlay = find('view=overlay')
  const win = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const delay = (ms) => new Promise((done) => setTimeout(done, ms))
  const shot = async (wc, name) => {
    wc.debugger.attach()
    try {
      const frame = await wc.debugger.sendCommand('Page.captureScreenshot')
      req('node:fs').writeFileSync(dir + '/' + name + '.png', frame.data, 'base64')
    } finally {
      wc.debugger.detach()
    }
  }
  if (Object.keys((await state()).tabs).length) throw Error('must start blank')
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/slow') return setTimeout(() => response.end('Delayed preview'), 1200)
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Motion fixture</title><style>body {background:' + (request.url === '/' ? 'white' : '#11aaff') + '}</style>')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = 'http://127.0.0.1:' + server.address().port
  const { writeText } = clipboard
  const checks = {}
  try {
    let copied = ''
    clipboard.writeText = (v) => { copied = v }
    const tabId = await act('tab.new', { url: base + '/' })
    await delay(1900)
    const hud = find('hud=toast')
    const copy = () => shell.executeJavaScript(`document.querySelector('button[title="Copy Link"]').click()`)
    await copy()
    const toastReadyMs = await require('./wait-for-toast.cjs')(hud, 550)
    await shot(hud, 'copied')
    const start = () => hud.executeJavaScript(`(() => {
      const frames = []
      let frameId, motion
      function measure(t) {
        const cards = document.querySelectorAll('[role=status]')
        const r = cards[0]?.getBoundingClientRect()
        const animations = document.getAnimations()
        motion ??= animations[0]
        return { t, cards: cards.length, buttons: document.querySelectorAll('button').length, width: r?.width,
          center: r && r.x + r.width / 2, top: r?.top, animations: animations.length, elapsed: animations[0]?.currentTime }
      }
      const initial = measure(performance.now())
      function sample(t) {
        frames.push(measure(t))
        frameId = requestAnimationFrame(sample)
      }
      frameId = requestAnimationFrame(sample)
      window.stopSampling = (probe) => {
        cancelAnimationFrame(frameId)
        delete window.stopSampling
        const end = measure(performance.now())
        const curve = []
        // Background frames can skip the trough. Seek the same finished animation
        // synchronously, after observing live playback and before the next click.
        if (probe && motion?.playState === 'finished') {
          const duration = motion.effect.getTiming().duration
          try {
            for (const { computedOffset } of motion.effect.getKeyframes()) {
              const t = computedOffset * duration
              motion.currentTime = t
              curve.push(measure(t))
            }
          } finally {
            motion.finish()
          }
        }
        return { frames, initial, end, curve }
      }
    })()`)
    const stop = (probe = false) => hud.executeJavaScript('stopSampling(' + probe + ')')
    await start()
    await copy()
    await delay(520)
    const { frames: repeat, initial, end, curve } = await stop(true)
    const width = initial.width
    const reduced = await hud.executeJavaScript("matchMedia('(prefers-reduced-motion: reduce)').matches")
    const widths = (reduced ? repeat : curve).map(f => f.width / width)
    const low = Math.min(...widths)
    const high = Math.max(...widths)
    const lowMs = curve[widths.indexOf(low)]?.t
    const highMs = curve[widths.indexOf(high)]?.t
    const live = repeat.map(f => f.width / width)
    const liveLow = Math.min(...live)
    const liveHigh = Math.max(...live)
    const repeatMaxGapMs = Math.max(...[...repeat, end].map((f, i) => f.t - (repeat[i - 1] ?? initial).t))
    // Arc's settled 391 px card contracted to 191 px and peaked at 408 px.
    checks.curve = reduced ? !curve.length && low === 1 && high === 1 :
      Math.abs(low * 391 - 191) < 1 && Math.abs(high * 391 - 408) < 1 && lowMs < highMs && curve.at(-1).t === 450
    const onCurve = (frame) => {
      const time = frame.elapsed
      if (time == null || time <= 0) return frame.width === width
      const next = curve.findIndex(f => f.t >= time)
      if (next <= 0) return false
      const a = curve[next - 1]
      const b = curve[next]
      const expected = a.width + (b.width - a.width) * (time - a.t) / (b.t - a.t)
      return Math.abs(frame.width - expected) < 0.5
    }
    checks.playback = reduced ? repeat.every(f => !f.animations) :
      repeat.some(f => f.animations && f.width !== width) && repeat.every(onCurve)
    await start()
    for (let i = 0; i < 12; i++) {
      await copy()
      await delay(i < 6 ? 150 : 45)
    }
    await delay(550)
    const { frames: burst, initial: beforeBurst, end: afterBurst } = await stop()
    const samples = [initial, ...repeat, end, ...curve, beforeBurst, ...burst, afterBurst]
    checks.copy = copied === base + '/'
    checks.single = samples.every(f => f.cards === 1 && f.buttons === 1 && f.animations <= (reduced ? 0 : 1))
    checks.anchor = samples.every(f => Math.abs(f.center - initial.center) < 0.5 && Math.abs(f.top - initial.top) < 0.5)
    checks.settled = [initial, end, beforeBurst, burst.at(-1), afterBurst].every(f => f?.width === width && f.animations === 0)
    await act('command.run', { id: 'zoom.in' })
    await delay(500)
    checks.replace = await hud.executeJavaScript('document.body.innerText.includes("110%") && !document.querySelector("button")')
    await copy()
    await delay(550)
    checks.share = await hud.executeJavaScript('document.querySelectorAll("button").length === 1')
    const expires = Date.now() + 4800
    const toastView = win.contentView.children.find(v => v.webContents === hud)
    const fullWidth = toastView.getBounds().width
    const resizeToast = async (id, targetWidth) => {
      const doc = (await state()).tabs[id].webContentsId
      const page = win.contentView.children.find(v => v.webContents?.id === doc)
      const old = page.getBounds().width
      win.setContentSize(targetWidth, win.getContentBounds().height)
      for (let i = 0; i < 50; i++) {
        await delay(20)
        const p = page.getBounds()
        const b = toastView.getBounds()
        if (p.width === old || b.y !== p.y || b.width !== Math.min(fullWidth, p.width) || Math.abs(b.x + b.width - p.x - p.width) > 1) continue
        if (await hud.executeJavaScript(`(() => {
          const card = document.querySelector('[role=status]')?.getBoundingClientRect()
          const share = document.querySelector('button[aria-label="Share"]')
          const r = share?.getBoundingClientRect()
          return innerWidth === ${b.width} && card?.top === 8 && innerWidth - card.right === 8 &&
            !!r && share.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        })()`)) return true
      }
      return false
    }
    const originalWidth = win.getContentBounds().width
    await hud.executeJavaScript(`(() => {
      const card = document.querySelector('[role=status]')
      let repeats = 0
      const off = window.openarc.on('toast', () => { repeats++ })
      window.checkResize = () => {
        off()
        delete window.checkResize
        return !repeats && card === document.querySelector('[role=status]')
      }
    })()`)
    checks.toastResize = await resizeToast(tabId, originalWidth > 840 ? 720 : 1000)
    checks.toastRestore = await resizeToast(tabId, originalWidth)
    checks.toastNoReplay = await hud.executeJavaScript('window.checkResize()')
    await delay(Math.max(0, expires - Date.now()))
    checks.expired = await hud.executeJavaScript('!document.body.innerText && !document.getAnimations().length')
    const open = (path) => act('peek.open', { url: base + path })
    const peekId = async () => (await state()).windows[win.id].peekTabId
    const view = async () => {
      const id = await peekId()
      const wc = (await state()).tabs[id]?.webContentsId
      return win.contentView.children.find((v) => wc && v.webContents?.id === wc)
    }
    const aligned = async () => {
      const bounds = (await view())?.getBounds()
      const { width, height } = win.getContentBounds()
      return bounds && bounds.y === 12 && bounds.height === height - 24 && Math.abs(bounds.width - width * 0.8) <= 1 && Math.abs(bounds.x - width * 0.1) <= 1
    }
    // A covered test window can leave the document timeline frozen until a
    // screenshot. Request real compositor frames without changing playback speed.
    const paintPeek = async ms => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        try {
          await overlay.capturePage({ x: 0, y: 0, width: 8, height: 8 })
        } catch (error) {
          if (error.message !== 'UnknownVizError') throw error
          await require('./capture-view.cjs')(overlay)
        }
        await delay(16)
      }
    }
    await open('/slow')
    await paintPeek(430)
    checks.slow = await aligned() && (await view()).webContents.isLoading()
    await act('peek.close')
    await delay(360)
    checks.slowClose = !(await peekId()) && Object.keys((await state()).tabs).length === 1
    await overlay.executeJavaScript(`(() => {
      const animate = Element.prototype.animate
      Element.prototype.animate = function (...args) {
        const animation = animate.apply(this, args)
        if (this.querySelector('.oa-peek-button') && animation.effect.getKeyframes()[0]?.transform === 'scale(0.5)') {
          Element.prototype.animate = animate
          queueMicrotask(() => {
            animation.pause()
            animation.currentTime = 0
          })
          window.heldPeek = animation
        }
        return animation
      }
    })()`)
    await open('/preview')
    await paintPeek(130)
    checks.entry = await overlay.executeJavaScript(`!!document.querySelector('button[title="Close (Esc)"]')`)
    await paintPeek(170)
    const heldWidth = await overlay.executeJavaScript("window.heldPeek?.effect.target.querySelector('.oa-peek-button')?.getBoundingClientRect().width")
    checks.heldFrame = heldWidth > 0 && heldWidth < 25
    const heldBounds = (await view())?.getBounds()
    checks.noEarlyPage = !!heldBounds && heldBounds.x + heldBounds.width <= 0
    await overlay.executeJavaScript('window.heldPeek?.play(); delete window.heldPeek')
    await paintPeek(450)
    checks.bounds = await aligned()
    await shot(overlay, 'peek')
    const controls = () => overlay.executeJavaScript(`document.querySelectorAll('button[title="Close (Esc)"]').length`)
    const click = (title) => overlay.executeJavaScript(`document.querySelector('button[title="${title}"]').click()`)
    overlay.debugger.attach()
    try {
      const motionPreference = value => overlay.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
      await motionPreference('reduce')
      await delay(80)
      const reducedPeek = await overlay.executeJavaScript("matchMedia('(prefers-reduced-motion: reduce)').matches")
      await motionPreference('no-preference')
      win.setContentSize(1200, 800)
      const steady = await overlay.executeJavaScript(`new Promise(resolve => {
        const button = document.querySelector('button[title="Close (Esc)"]')
        const width = button && parseFloat(getComputedStyle(button).width)
        let frame, stable
        function sample() {
          stable = button?.isConnected && Math.abs(button.getBoundingClientRect().width - width) < 0.5
          if (stable) frame = requestAnimationFrame(sample)
        }
        sample()
        setTimeout(() => {
          cancelAnimationFrame(frame)
          resolve(!!stable && !matchMedia('(prefers-reduced-motion: reduce)').matches)
        }, 320)
      })`)
      checks.peekMotionRestore = reducedPeek && steady
    } finally {
      overlay.debugger.detach()
    }
    checks.resize = await aligned()
    const space = (await state()).spaces[0]
    for (const [name, theme] of [
      ['light', { colors: ['#E4C1F9', '#A9DEF9', '#D0F4DE'], intensity: 0.45, grain: 0, mode: 'light' }],
      ['blue', { colors: ['#a4c9dd'], intensity: 1, grain: 0, mode: 'light', arc: 'custom' }],
      ['slate', { colors: ['#7d7d95'], intensity: 1, grain: 0, mode: 'dark', arc: 'custom' }],
      ['dark', { colors: ['#12453E', '#402241'], intensity: 1, grain: 0, mode: 'dark', arc: 'custom' }],
      ['default', space.theme]
    ]) {
      await act('space.update', { spaceId: space.id, theme })
      await delay(240)
      const file = 'peek-' + name
      await shot(overlay, file)
      const image = req('electron').nativeImage.createFromPath(dir + '/' + file + '.png')
      const { width, height } = image.getSize()
      const scale = width / win.getContentBounds().width
      const pixel = x => image.crop({ x: Math.round(x * scale), y: Math.floor(height / 2), width: 1, height: 1 }).toBitmap()
      const frame = pixel(16)
      const tint = pixel(23)
      const button = await overlay.executeJavaScript(`(() => {
        const buttons = [...document.querySelectorAll('.oa-peek-button')].map(b => b.getBoundingClientRect())
        return buttons.length === 3 && buttons[0].width === 34.5 && buttons[0].height === 33.5 && buttons[0].y === 19.5 &&
          buttons[2].y - buttons[0].y === 87 && Math.abs(buttons[0].x - innerWidth * .9 - 13) < 1
      })()`)
      checks[file] = !!button && frame[3] === 255 && Math.abs(tint[3] - 179) <= 2 &&
        (name === 'light' ? frame[2] > 155 : name === 'dark' ? frame[1] > frame[2] : frame[0] > frame[1])
      const controlColors = { blue: [251, 247, 242], slate: [18, 13, 13], default: [39, 6, 5] }
      if (controlColors[name]) {
        const fill = image.crop({ x: Math.round(width * .9 + 20 * scale), y: Math.round(36 * scale), width: 1, height: 1 }).toBitmap()
        const bgr = controlColors[name]
        checks[file + '-controls'] = bgr.every((v, i) => Math.abs(fill[i] - v) <= 2) && fill[3] === 255
      }
    }
    const old = await peekId()
    await overlay.executeJavaScript(`(() => {
      window.peekStacked = false
      window.peekObserver = new MutationObserver(() => {
        if (document.querySelectorAll('.oa-peek-backdrop').length > 1) window.peekStacked = true
      })
      window.peekObserver.observe(document.body, { childList: true, subtree: true })
    })()`)
    await click('Close (Esc)')
    await delay(50)
    await open('/again')
    await paintPeek(400)
    checks.reopen = !(await state()).tabs[old] && (await view())?.webContents.getURL() === base + '/again' && await controls() === 1
    checks.singleBackdrop = await overlay.executeJavaScript('window.peekObserver.disconnect(); !window.peekStacked')
    const wc = (await view()).webContents
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await delay(360)
    checks.escape = !(await peekId()) && wc.isDestroyed() && !win.contentView.children.some((v) => v.webContents === overlay)
    await open('/early')
    await delay(55)
    await act('peek.close')
    await delay(350)
    checks.interrupt = !(await peekId()) && Object.keys((await state()).tabs).length === 1
    overlay.debugger.attach()
    try {
      await overlay.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      await open('/reduced')
      await paintPeek(150)
      checks.reducedAttached = !!(await aligned())
      await click('Close (Esc)')
      await delay(70)
      checks.reducedDetached = !(await peekId()) && !win.contentView.children.some(v => v.webContents === overlay)
    } finally {
      overlay.debugger.detach()
    }
    await open('/expand')
    await delay(380)
    const promoted = await peekId()
    await click('Open as Tab')
    await delay(270)
    checks.expand = !(await peekId()) && (await state()).tabs[promoted].windowScope === null
    await open('/split')
    await delay(380)
    const split = await peekId()
    await click('Open in Split View')
    await delay(420)
    const final = await state()
    checks.split = final.splits[final.tabs[promoted]?.splitId]?.tabIds.join() === [promoted, split].join() && Object.keys(final.tabs).length === 3
    hud.debugger.attach()
    try {
      await hud.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      await copy()
      await delay(120)
      await copy()
      await delay(80)
      checks.reducedMotion = await hud.executeJavaScript('document.getAnimations().length === 0 && document.body.innerText.includes("Copied Current URL")')
      const focused = final.windows[win.id].focusedTabId
      checks.compactToast = await resizeToast(focused, 640) && toastView.getBounds().width < fullWidth
      checks.splitToast = await resizeToast(focused, 1200) && toastView.getBounds().width === fullWidth
    } finally {
      hud.debugger.detach()
    }
    const collapsed = async () => (await state()).windows[win.id].sidebarCollapsed
    const before = await collapsed()
    const panes = win.contentView.children.filter(v => v.webContents.getURL().startsWith(base) && v.getVisible())
    const bounds = panes.map(v => v.getBounds())
    const lights = () => process.platform === 'darwin' ? win.getWindowButtonPosition() : null
    const buttons = lights()
    const captures = panes.map(() => 0)
    const originals = panes.map(v => v.webContents.capturePage)
    // A desktop-level test instance may have no Viz surface for capturePage. Keep the
    // successful capture path deterministic in that case and report the fallback.
    const images = await Promise.all(panes.map(async v => req('electron').nativeImage.createFromBuffer(await require('./capture-view.cjs')(v.webContents))))
    let fallbacks = 0
    const trace = reverse => shell.executeJavaScript(`new Promise(resolve => {
      const toggle = () => window.openarc.invoke('command.run', { id: 'sidebar.toggle' })
      const edge = () => {
        const r = document.querySelector('[data-sidebar]').getBoundingClientRect()
        return Math.round(${final.settings.sidebarPosition === 'right' ? 'innerWidth - r.left' : 'r.right'})
      }
      const start = edge()
      const began = performance.now()
      const samples = []
      let reversed = false
      function sample() {
        const time = Math.round(performance.now() - began)
        const x = edge()
        samples.push([time, x])
        if (${reverse} && !reversed && Math.abs(x - start) > 1) {
          reversed = true
          toggle()
        }
        if (time < ${reverse ? 1050 : 650}) return requestAnimationFrame(sample)
        const first = samples.findIndex(([, x]) => Math.abs(x - start) > 1)
        const last = samples.findLastIndex(([, value]) => value !== x)
        const control = document.querySelector('button[title^="Toggle Sidebar"]')
        resolve({ start, end: x, firstMs: samples[first]?.[0], settledMs: samples[last + 1]?.[0], frames: samples.length, reversed,
          control: !!control && !control.disabled, snapshots: document.querySelectorAll('img[src^="data:image/jpeg;base64,"]').length })
      }
      toggle()
      requestAnimationFrame(sample)
    })`)
    let reversal
    try {
      panes.forEach(({ webContents: page }, i) => {
        page.capturePage = async (...args) => {
          captures[i]++
          const image = await originals[i].apply(page, args).catch(() => null)
          if (image && !image.isEmpty()) return image
          fallbacks++
          return images[i]
        }
      })
      reversal = await trace(true)
    } finally {
      panes.forEach((v, i) => { v.webContents.capturePage = originals[i] })
    }
    const visiblePages = win.contentView.children.filter(v => v.webContents.getURL().startsWith(base) && v.getVisible())
    checks.doubleToggle = (await collapsed()) === before && visiblePages.length === 2
    checks.reversalCapture = captures.length === 2 && captures.every(n => n === (reduced ? 0 : 1))
    checks.reversalControls = reversal.reversed && reversal.control && reversal.start === reversal.end && JSON.stringify(lights()) === JSON.stringify(buttons)
    checks.reversalLive = !reversal.snapshots && panes.length === 2 && panes.every((v, i) => visiblePages.includes(v) && JSON.stringify(v.getBounds()) === JSON.stringify(bounds[i]))
    const sidebar = { reversal, captures, fallbacks }
    // Library issues sidebar.toggle and library:media back to back when collapsed.
    if (visiblePages.length === 2) {
      sidebar.undock = await trace(false)
      checks.undocked = (await collapsed()) && sidebar.undock.end === 0 && visiblePages.every(v => v.getVisible())
      const page = visiblePages[0].webContents
      const capture = page.capturePage
      let captures = 0
      try {
        page.capturePage = async (...args) => {
          captures++
          await delay(40)
          return capture.apply(page, args)
        }
        await act('command.run', { id: 'library.open' })
        await delay(850)
        checks.libraryCapture = captures === 1 && !(await collapsed()) && visiblePages.every(v => v.getVisible()) &&
          await shell.executeJavaScript(`!document.querySelector('img[src^="data:image/jpeg;base64,"]')`)
      } finally {
        page.capturePage = capture
      }
      await shell.executeJavaScript('window.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}))')
      await delay(650)
    }
    const first = (await state()).spaces[0].id
    const next = await act('space.new', { name: 'Motion test', icon: 'star' })
    await act('space.activate', { spaceId: first })
    await delay(450)
    const swipe = (dx) => shell.executeJavaScript(`document.querySelector('[data-sidebar]').dispatchEvent(new WheelEvent('wheel', { deltaX: ${dx}, bubbles: true }))`)
    const offsets = []
    const settled = async (id) => {
      const offset = await shell.executeJavaScript(`document.querySelector('[data-space-page="${id}"]').getBoundingClientRect().x - document.querySelector('[data-sidebar]').getBoundingClientRect().x`)
      offsets.push(offset)
      return Math.abs(offset) < 1
    }
    await swipe(40)
    await delay(680)
    checks.swipe = (await state()).windows[win.id].activeSpaceId === next && await settled(next)
    await swipe(-40)
    await delay(680)
    checks.returnSwipe = (await state()).windows[win.id].activeSpaceId === first && await settled(first)
    // The unpinned sidebar against stock Arc's recorded frames: where its inner edge is, 60 times a second.
    const recorded = { reveal: [58, 121, 174, 211, 234.5, 247, 253, 255, 255, 254, 253, 253, 252, 251.5, 251], conceal: [251, 232, 173.5, 111.5, 61, 25.5, 4.5] }
    const noop = () => {}
    const display = screen.on('display-added', noop)
    display.off('display-added', noop)
    const cursor = display.getCursorScreenPoint
    const placeLights = win.setWindowButtonPosition
    const hover = {}
    try {
      await act('settings.update', { sidebarWidth: 246 })
      if (!(await collapsed())) await act('sidebar.toggle')
      for (const side of ['left', 'right']) {
        await act('settings.update', { sidebarPosition: side })
        const { x, y, width } = win.getContentBounds()
        const park = inside => { display.getCursorScreenPoint = () => ({ x: x + (side === 'left' ? inside : width - inside), y: y + 300 }) }
        const positions = []
        win.setWindowButtonPosition = point => {
          positions.push(point)
          return placeLights.call(win, point)
        }
        // Seek the real transition. A busy desktop can skip the frames it would paint.
        const seek = steps => overlay.executeJavaScript(`new Promise(done => {
          const began = performance.now()
          const look = () => {
            const panel = document.querySelector('[data-sidebar]')?.closest('[aria-hidden]')
            const motion = panel?.getAnimations()[0]
            if (!motion) return performance.now() - began > 3000 ? done(null) : setTimeout(look, 4)
            const { duration } = motion.effect.getTiming()
            motion.pause()
            const edges = Array.from({ length: ${steps} }, (_, i) => {
              motion.currentTime = duration * i / ${steps - 1}
              const r = panel.getBoundingClientRect()
              return ${side === 'left'} ? r.right : innerWidth - r.left
            })
            const r = panel.getBoundingClientRect()
            motion.finish()
            done({ duration, edges, inset: [${side === 'left'} ? r.x : innerWidth - r.right, r.y, innerHeight - r.bottom, r.width] })
          }
          look()
        })`)
        await delay(500)
        park(60)
        const [reveal] = await Promise.all([reduced ? null : seek(16), act('layout.edgeHover')])
        await delay(400)
        const revealLights = positions.splice(0)
        park(700)
        const conceal = reduced ? null : await seek(8)
        await delay(300)
        hover[side] = { reveal, conceal, lights: revealLights.at(-1), overshoot: Math.max(...revealLights.map(p => (p.x - revealLights.at(-1).x) * (side === 'left' ? 1 : -1))) }
        const near = (edges, expected) => expected.every((v, i) => Math.abs(edges[i] - v) < 1.5)
        if (!reduced) checks[side + 'Hover'] = !!reveal && !!conceal && Math.abs(reveal.duration - 250) < 1 && near(reveal.edges.slice(1), recorded.reveal) &&
          Math.abs(conceal.duration - 116.7) < 1 && near(conceal.edges, recorded.conceal) && reveal.inset.join() === '5,5,5,246'
        if (process.platform === 'darwin') checks[side + 'HoverLights'] = JSON.stringify(hover[side].lights) === JSON.stringify({ x: side === 'left' ? 18 : width - 238, y: 22 }) &&
          (reduced || hover[side].overshoot >= 2)
      }
    } finally {
      display.getCursorScreenPoint = cursor
      win.setWindowButtonPosition = placeLights
    }
    const gaps = burst.slice(1).map((f, i) => f.t - burst[i].t).sort((a, b) => a - b)
    return { checks, heldWidth, sidebar, hover, offsets, reduced, toastReadyMs, low, high, lowMs, highMs, liveLow, liveHigh, repeatMaxGapMs, keyframes: curve.length, repeatFrames: repeat.length, frames: burst.length, p95ms: gaps[Math.floor(gaps.length * 0.95)], failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    clipboard.writeText = writeText
    server.close()
  }
}
