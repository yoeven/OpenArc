// Real Chromium wheels except the immediate reversal. Native phases and the main-process cursor are simulated.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, screen, ipcMain } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const ui = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = ui('shell')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const bar = ui('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = async () => (await act('state.get')).windows[win.id]
  const start = await act('state.get')
  if (Object.keys(start.windows).length !== 1 || start.spaces.length !== 1 || Object.keys(start.tabs).length) throw Error('Start with one blank window')
  const checks = {}
  const samples = {}
  const first = start.spaces[0].id
  const sidebarWidth = 240
  await act('settings.update', { searchSuggestions: false, sidebarWidth, sidebarPosition: 'left', frameGap: 7 })
  win.setSize(1360, 560)
  await act('tab.new', { url: 'about:blank', location: 'favorite', background: true })
  for (let i = 0; i < 14; i++) await act('tab.new', { url: 'about:blank', background: true })
  const list = `document.querySelector('[data-space-page="${first}"] > .oa-scroll')`
  const profileId = await act('profile.new', { name: 'Work' })
  const second = await act('space.new', { name: 'Two', icon: '★', profileId })
  const tab = await act('tab.new', { url: 'about:blank' })
  await act('tab.rename', { tabId: tab, title: 'Work page' })
  const third = await act('space.new', { name: 'Three', icon: '★' })
  const thirdTab = await act('tab.new', { url: 'about:blank' })
  const originalProfile = start.spaces[0].profileId
  const fourth = await act('space.new', { name: 'Four', icon: '●', profileId: originalProfile })
  const fourthTab = await act('tab.new', { url: 'about:blank' })
  await act('space.activate', { spaceId: first })
  const attached = () => win.contentView.children.some(v => v.webContents === bar && v.getVisible())
  const stub = () => {}
  const display = screen.on('display-added', stub)
  display.off('display-added', stub)
  const cursor = display.getCursorScreenPoint
  const b = win.getContentBounds()
  const checkPage = async (name, left = 7, right = 7) => {
    const id = (await act('state.get')).tabs[tab].webContentsId
    const view = win.contentView.children.find(v => v.webContents?.id === id && v.getVisible())
    const rect = view?.getBounds()
    const bounds = await shell.executeJavaScript(`(() => {
      const r = document.querySelector('[data-slot="${tab}"]')?.getBoundingClientRect()
      return r && [r.left, innerWidth - r.right]
    })()`)
    samples[name] = { bounds, rect }
    checks[name] = bounds?.[0] === left && bounds[1] === right && rect?.x === left && rect.width === b.width - left - right
  }
  let x = 75
  const y = 210
  const phase = value => { for (const wc of [shell, bar]) wc.send('sidebarPhase', value) }
  const wheel = async (wc, deltaX) => {
    const point = await wc.executeJavaScript(`({x: ${x > b.width / 2} ? innerWidth - 75 : 75, y: ${y}})`)
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX, deltaY: 0 })
  }
  const visible = wc => wc.executeJavaScript(`(() => {
    const s = document.querySelector('[data-sidebar]')
    if (!s || s.closest('[aria-hidden=true]')) return false
    const r = s.getBoundingClientRect()
    return r.left >= -1 && r.right <= innerWidth + 1 && r.width === ${sidebarWidth} && document.elementFromPoint(r.left + 75, ${y})?.closest('[data-sidebar]') === s
  })()`)
  const show = async () => {
    await act('layout.edgeHover')
    await wait(320)
  }
  // A Space switch can replace the native view that received the wheel. Sample the
  // destination in the visible list, not a spring finishing in the detached view.
  const traceSlide = (wc, target) => wc.executeJavaScript(`(() => {
    const positions = window.slidePositions = []
    window.slideFrames = []
    // This observer is registered before the sidebar's own frame callback.
    // Measure after the frame has painted, not its temporary pre-paint hit target.
    const tick = () => {
      if (window.slidePositions !== positions) return
      const sidebar = document.querySelector('[data-sidebar]')
      const page = sidebar?.querySelector('[data-space-page="${target}"]:not([inert])')
      if (page && !sidebar.closest('[inert], [aria-hidden=true]')) {
        const r = sidebar.getBoundingClientRect()
        const x = Math.round(page.getBoundingClientRect().left - r.left)
        if (r.left >= -1 && r.right <= innerWidth + 1 && positions.at(-1) !== x) positions.push(x)
      }
    }
    const loop = () => {
      if (window.slidePositions !== positions) return
      const page = document.querySelector('[data-space-page="${target}"]:not([inert])')
      if (page && !page.closest('[inert], [aria-hidden=true]')) {
        window.slideFrames.push(Math.round(performance.now()))
        setTimeout(tick, 0)
      }
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  })()`)
  const finishSlide = async (wc, name, direction) => {
    // The sampled spring runs for 433 ms, starting at the first compositor
    // frame. Keep the recorded path while waiting for its last painted frame.
    if (direction) {
      // The covered overlay can take a second to resume its compositor.
      const deadline = Date.now() + (wc === bar ? 1500 : 600)
      while (Date.now() < deadline && await wc.executeJavaScript(`(() => {
        const strip = document.querySelector('[data-space-page]:not([inert])')?.parentElement
        return !!strip?.getAnimations().length || window.slidePositions.at(-1) !== 0
      })()`)) {
        if (wc === bar) await wc.capturePage({ x: 0, y, width: 8, height: 8 })
        await wait(16)
      }
    }
    const { frames: xs, pending, times } = await wc.executeJavaScript(`(() => {
      const frames = window.slidePositions
      const times = window.slideFrames
      delete window.slidePositions
      delete window.slideFrames
      const strip = document.querySelector('[data-space-page]:not([inert])')?.parentElement
      return { frames, pending: !!strip?.getAnimations().length, times }
    })()`)
    samples[name] = xs
    // Allow the spring a pixel of overshoot. The moving list must pass through
    // the middle of the sidebar and keep moving toward its final position.
    const offsets = xs.map(x => x * direction)
    checks[name] = direction === 0
      ? xs.length === 1 && xs[0] === 0
      : offsets.some((x, i) => x > sidebarWidth / 4 && x < sidebarWidth * 3 / 4 && offsets[i + 1] < x && offsets[i + 1] > 0) &&
        offsets.every((x, i) => !i || x <= offsets[i - 1] + 1)
    checks[name + 'Aligned'] = !pending && Math.abs(xs.at(-1)) <= 1
    if (!checks[name] || !checks[name + 'Aligned']) samples[name + 'Timing'] = { pending, times: times.map(t => t - times[0]) }
  }
  const motion = (wc, value) => wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
  const { Worker } = req('node:worker_threads')
  const post = Worker.prototype.postMessage
  const pending = []
  const resume = () => {
    Worker.prototype.postMessage = post
    for (const send of pending.splice(0)) send()
  }
  try {
    display.getCursorScreenPoint = () => ({ x: b.x + x, y: b.y + y })
    for (const wc of [shell, bar]) {
      wc.debugger.attach('1.3')
      wc.setBackgroundThrottling(false)
      await motion(wc, 'no-preference')
    }
    await wait(500)
    for (const mode of ['pinned', 'hover', 'picker']) {
      const pinned = mode === 'pinned'
      const picker = mode === 'picker'
      x = picker ? b.width - 75 : 75
      await act('settings.update', { sidebarPosition: picker ? 'right' : 'left' })
      await act('space.activate', { spaceId: first })
      if (pinned === (await state()).sidebarCollapsed) await act('sidebar.toggle')
      if (picker) {
        await act('command.run', { id: 'tab.new' })
        await wait(380)
        await bar.debugger.sendCommand('Input.insertText', { text: 'Work' })
        await bar.executeJavaScript('window.field = document.activeElement, true')
      }
      await wait(400)
      await shell.executeJavaScript(list + '.scrollTop = 30')
      await wait(100)
      checks[mode + 'Start'] = !(await state()).focusedTabId && await visible(shell)
      // Observe the floating sidebar's first visible frame, before the normal reveal could finish.
      await bar.executeJavaScript(`(() => {
        window.positions = []
        const trace = () => {
          const s = document.querySelector('[data-sidebar]')
          if (s && !s.closest('[aria-hidden=true]')) {
            const r = s.getBoundingClientRect()
            window.positions.push(Math.round(Math.min(r.left, innerWidth - r.right)))
          }
          if (window.positions.length < 60 && window.trace === trace) requestAnimationFrame(trace)
        }
        window.trace = trace
        trace()
      })()`)
      await traceSlide(pinned ? shell : bar, second)
      if (picker) {
        Worker.prototype.postMessage = function (msg, ...args) {
          if (msg?.text === 'Work' && typeof msg.limit === 'number') {
            pending.push(() => post.call(this, msg, ...args))
            return
          }
          return post.call(this, msg, ...args)
        }
      }
      phase('begin')
      await wheel(picker ? bar : shell, 48)
      await wait(420)
      await finishSlide(pinned ? shell : bar, mode + 'EnterSlide', 1)
      const dest = await state()
      const frames = await bar.executeJavaScript('window.trace = null, window.positions')
      const held = pinned ? await visible(shell) : attached() && await visible(bar)
      samples[mode] = { held, firstFrames: frames.slice(0, 8), count: frames.length }
      await checkPage(mode + 'Page', pinned ? sidebarWidth : 7)
      checks[mode + 'Switch'] = dest.activeSpaceId === second && dest.profileId === profileId && dest.focusedTabId === tab && dest.sidebarCollapsed === !pinned
      checks[mode + 'Visible'] = held && (pinned || (frames.length > 1 && frames.every(x => x >= -1)))
      if (picker) {
        const field = () => bar.executeJavaScript('window.field === document.activeElement && window.field.value === "Work"')
        const results = () => bar.executeJavaScript('Array.from(document.querySelectorAll("[data-cmd-index]")).some(r => r.innerText.includes("Work page"))')
        checks.field = await field()
        const start = Date.now()
        while (!await results() && Date.now() - start < 1500) await wait(40)
        samples.workResultsWait = Date.now() - start
        checks.workResult = await results() && await field()
        checks.workHistoryPending = pending.length === 1
      }
      if (!held && !pinned) await show()
      if (dir && !pinned) req('node:fs').writeFileSync(dir + '/' + mode + '.png', await require('./capture-view.cjs')(bar))
      if (picker) resume()
      await wheel(pinned ? shell : bar, 56)
      await wait(300)
      phase('end')
      phase('momentum-begin')
      await wheel(pinned ? shell : bar, 41)
      await wait(250)
      phase('momentum-end')
      checks[mode + 'Single'] = (await state()).activeSpaceId === second
      if (!checks[mode + 'Single']) await act('space.activate', { spaceId: second })
      await wait(350)
      phase('begin')
      await wheel(pinned ? shell : bar, 55)
      await wait(350)
      phase('end')
      checks[mode + 'Live'] = (await state()).activeSpaceId === third && (pinned ? await visible(shell) : attached() && await visible(bar))
      // Selected pages in both profiles keep the same native sidebar throughout.
      const live = pinned ? shell : bar
      for (const [target, direction, selected, profile] of [[fourth, 1, fourthTab, originalProfile], [third, -1, thirdTab, profileId]]) {
        const name = mode + (direction > 0 ? 'ProfileEnter' : 'ProfileReturn')
        await traceSlide(live, target)
        phase('begin')
        await wheel(live, direction * 54)
        await wait(380)
        phase('end')
        await finishSlide(live, name, direction)
        const current = await state()
        checks[name + 'Selection'] = current.activeSpaceId === target && current.profileId === profile && current.focusedTabId === selected && await visible(live)
      }
      for (const target of [second, first]) {
        const receiver = pinned || target === first ? shell : bar
        await traceSlide(receiver, target)
        phase('begin')
        await wheel(pinned ? shell : bar, -54)
        const started = Date.now()
        if (target === first) {
          // Sending CDP input directly to the shell bypasses any native view still covering it.
          let blank = await state()
          while (blank.activeSpaceId !== first && Date.now() - started < 380) {
            await wait(8)
            blank = await state()
          }
          await wait(32)
          samples[mode].blankOverlayAttached = attached()
          checks[mode + 'BlankInput'] = blank.activeSpaceId === first && !blank.focusedTabId && samples[mode].blankOverlayAttached === picker
        }
        await wait(Math.max(0, 380 - (Date.now() - started)))
        phase('end')
        await finishSlide(receiver, mode + (target === second ? 'SelectedSlide' : 'BlankSlide'), -1)
        checks[mode + (target === second ? 'Reverse' : 'Blank')] = (await state()).activeSpaceId === target && (pinned || target === first ? await visible(shell) : attached() && await visible(bar))
      }
      samples[mode].returnedTop = await shell.executeJavaScript(list + '.scrollTop')
      checks[mode + 'Scroll'] = samples[mode].returnedTop === 30
      if (picker) checks.fieldBack = await bar.executeJavaScript('window.field === document.activeElement && window.field.value === "Work" && !Array.from(document.querySelectorAll("[data-cmd-index]")).some(r => r.innerText.includes("Work page"))')
      if (!picker) {
        // The two lists live in different native views only for an unpinned sidebar.
        for (const [target, direction] of [[second, 1], [first, -1]]) {
          const from = pinned || target === second ? shell : bar
          const to = pinned || target === first ? shell : bar
          await traceSlide(to, target)
          await from.executeJavaScript(`document.querySelector('[data-space-dot="${target}"]').click()`)
          await wait(360)
          await finishSlide(to, mode + (direction > 0 ? 'DotEnter' : 'DotReturn'), direction)
        }
        // Simulate a cold profile keeping the destination renderer busy longer
        // than the whole tween, between the selected row change and first paint.
        const receiver = pinned ? shell : bar
        await traceSlide(receiver, second)
        await receiver.executeJavaScript(`(() => {
          window.delayedPaint = false
          const observer = new MutationObserver(() => {
            if (!document.querySelector('[data-space-page="${second}"]:not([inert])')) return
            observer.disconnect()
            const until = performance.now() + 260
            while (performance.now() < until) {}
            window.delayedPaint = true
          })
          observer.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['inert'] })
        })()`)
        await shell.executeJavaScript(`document.querySelector('[data-space-dot="${second}"]').click()`)
        // The covered native overlay can drop to 1 Hz after a long renderer
        // task. Request paints of a small patch while measuring real frames.
        const until = Date.now() + 1500
        let frames = 0
        while (Date.now() < until) {
          if (!pinned) {
            const frame = await receiver.capturePage({ x: 0, y, width: 8, height: 8 })
            if (!frame.isEmpty()) frames++
          }
          await wait(16)
          if (await receiver.executeJavaScript('window.delayedPaint && window.slidePositions.at(-1) === 0 && window.slidePositions.length > 1')) break
        }
        if (!pinned) checks.overlayPainted = frames > 1
        checks[mode + 'DelayedPaint'] = await receiver.executeJavaScript('window.delayedPaint')
        await finishSlide(receiver, mode + 'DelayedSlide', 1)
        await receiver.executeJavaScript(`document.querySelector('[data-space-dot="${first}"]').click()`)
        await wait(360)
      }
      // A shortcut can change the native view without the pointer moving across
      // the page edge. Keep the list it is over visible throughout the switch.
      for (const [target, direction] of [[second, 1], [first, -1]]) {
        const receiver = pinned || target === first ? shell : bar
        const name = mode + (direction > 0 ? 'KeyEnter' : 'KeyReturn')
        await traceSlide(receiver, target)
        await act('command.run', picker ? { id: direction > 0 ? 'space.next' : 'space.previous' } : { id: 'space.select', arg: target === first ? 1 : 2 })
        await wait(360)
        checks[name + 'Visible'] = (await state()).activeSpaceId === target && attached() === (picker || receiver === bar) && await visible(receiver)
        await finishSlide(receiver, name, direction)
      }
      if (picker) checks.keyField = await bar.executeJavaScript('window.field === document.activeElement && window.field.value === "Work"')
      if (mode === 'hover') {
        x = Math.round(b.width / 2)
        await act('command.run', { id: 'space.next' })
        await wait(80)
        checks.keyAway = (await state()).activeSpaceId === second && !attached()
        await act('command.run', { id: 'space.previous' })
        await wait(350)
        x = 75
        // Reverse as soon as the new hover list accepts input, before the old
        // shell animation would normally have settled.
        phase('begin')
        await wheel(shell, 50)
        const deadline = Date.now() + 380
        while (Date.now() < deadline && (!attached() || !await visible(bar))) await wait(8)
        phase('end')
        checks.reverseReady = attached() && await visible(bar)
        await traceSlide(shell, first)
        phase('begin')
        // The destination now moves under the pointer. Reverse the moment its row
        // reaches the pointer, while the entry animation is still running.
        samples.reverse = await bar.executeJavaScript(`new Promise(resolve => {
          const trace = []
          const deadline = performance.now() + 350
          const reverse = () => {
            const hit = document.elementFromPoint(75, ${y})
            const row = hit?.closest('[data-space-page="${second}"]')
            const page = document.querySelector('[data-space-page="${second}"]')
            trace.push([Math.round(performance.now()-deadline+350), Math.round(page?.getBoundingClientRect().left), !!row, page?.parentElement.getAnimations().length])
            if (row && row.parentElement.getAnimations().length) {
              return resolve({ trace, sent: hit.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: -54 })) })
            }
            if (performance.now() > deadline) return resolve({ trace, sent: false })
            setTimeout(reverse, 8)
          }
          reverse()
        })`)
        checks.reverseWheel = checks.reverseReady && samples.reverse.sent
        samples.reverseMs = Date.now() - deadline + 380
        await wait(380)
        phase('end')
        await finishSlide(shell, 'quickReverseSlide', -1)
        checks.quickReverse = (await state()).activeSpaceId === first && !attached() && await visible(shell)
        // Reverse before the incoming list has crossed the strip. A wheel over
        // the outgoing inert pane must still reach the visible sidebar.
        phase('begin')
        await wheel(shell, 50)
        const early = Date.now() + 380
        while (Date.now() < early && (!attached() || !await visible(bar))) await wait(8)
        // executeJavaScript can overtake an IPC phase. Dispatch in the renderer
        // as soon as the gesture handler has processed the new touch.
        await bar.executeJavaScript(`window.earlyWheel = new Promise(resolve => {
          const off = window.openarc.on('sidebarPhase', phase => {
            if (phase !== 'begin') return
            off()
            const hit = document.elementFromPoint(75, ${y})
            resolve(!!hit?.closest('[data-sidebar]') && !hit.closest('[inert]') &&
              hit.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: -54 })))
          })
          setTimeout(() => { off(); resolve(false) }, 500)
        }); true`)
        phase('end')
        phase('begin')
        checks.earlyWheel = attached() && await bar.executeJavaScript('window.earlyWheel')
        samples.earlyReverseMs = Date.now() - early + 380
        await wait(420)
        phase('end')
        checks.earlyReverse = (await state()).activeSpaceId === first && !attached() && await visible(shell)
      }
      if (!pinned) {
        phase('begin')
        await wheel(picker ? bar : shell, 50)
        await wait(320)
        phase('end')
        checks[mode + 'Again'] = attached() && await visible(bar)
        x = Math.round(b.width / 2)
        await wait(520)
        checks[mode + 'Leave'] = attached() === picker && !(await visible(bar)) && (await state()).sidebarCollapsed
        await checkPage(mode + 'PageAfterLeave')
      }
    }
    // A delayed page event after a Space switch must not reveal the new profile's sidebar.
    await act('overlay.close')
    await act('settings.update', { sidebarPosition: 'left' })
    x = 75
    await wait(350)
    const { tabs } = await act('state.get')
    const page = webContents.fromId(tabs[tab].webContentsId)
    const previous = webContents.fromId(tabs[thirdTab].webContentsId)
    const showing = wc => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
    checks.edgeOwners = (await state()).focusedTabId === tab && showing(page) && !showing(previous) && !attached()
    const checkClosed = async name => {
      checks[name] = !attached()
      if (attached()) {
        await act('overlay.close')
        await wait(300)
      }
    }
    ipcMain.emit('tab-edge', { sender: previous, senderFrame: previous.mainFrame }, 'left')
    await checkClosed('detachedEdge')
    const throttled = page.getBackgroundThrottling()
    page.setBackgroundThrottling(false)
    page.debugger.attach('1.3')
    try {
      await page.executeJavaScript(`new Promise(resolve => {
        const frame = document.createElement('iframe')
        frame.style.cssText = 'position:fixed;left:100px;top:50px;border:0'
        frame.onload = () => resolve(true)
        frame.srcdoc = '<body>Embedded content</body>'
        document.body.append(frame)
      })`)
      const child = page.mainFrame.frames[0]
      ipcMain.emit('tab-edge', { sender: page, senderFrame: child }, 'left')
      await checkClosed('frameEdge')
      await page.executeJavaScript('window.dispatchEvent(new MouseEvent("mousemove"))')
      await wait(100)
      await checkClosed('scriptedEdge')
      const move = left => page.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: left, y: 80 })
      await child.executeJavaScript('addEventListener("mousemove", e => window.atEdge = e.isTrusted && e.clientX === 1)')
      await move(101)
      await wait(100)
      checks.childReceived = await child.executeJavaScript('window.atEdge === true')
      await checkClosed('innerFrameEdge')
      for (const side of ['left', 'right']) {
        await act('settings.update', { sidebarPosition: side })
        x = side === 'left' ? 75 : b.width - 75
        await wait(350)
        const started = Date.now()
        await move(side === 'left' ? 1 : await page.executeJavaScript('innerWidth - 1'))
        // An occluded overlay may take a second to receive its first frame.
        while (Date.now() - started < 3000 && (!attached() || !await visible(bar))) await wait(50)
        samples[side + 'EdgeMs'] = Date.now() - started
        checks[side + 'TrustedEdge'] = attached() && await visible(bar)
        await act('overlay.close')
        await wait(300)
      }
    } finally {
      page.debugger.detach()
      page.setBackgroundThrottling(throttled)
    }
    // Restored session with only the middle Space selected. Enter it from either side.
    await act('tab.close', { tabId: fourthTab })
    await act('tab.close', { tabId: thirdTab })
    await act('settings.update', { sidebarPosition: 'left' })
    x = 75
    // A detached native view can miss an entire tween before its first paint.
    // Install the gate before Motion caches the frame scheduler.
    await bar.debugger.sendCommand('Page.enable')
    await bar.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `
      const nextFrame = requestAnimationFrame.bind(window)
      const cancelFrame = cancelAnimationFrame.bind(window)
      // Retrying a held tick gives it a new native ID. A cancellation on
      // pointerdown must still cancel that tick through its original handle.
      const pending = new Map()
      window.heldTicks = 0
      window.requestAnimationFrame = callback => {
        const tick = time => {
          if (!window.holdFrames) {
            pending.delete(id)
            return callback(time)
          }
          window.heldTicks++
          pending.set(id, nextFrame(tick))
        }
        const id = nextFrame(tick)
        return id
      }
      window.cancelAnimationFrame = id => {
        cancelFrame(pending.get(id) ?? id)
        pending.delete(id)
      }
    ` })
    await new Promise(resolve => {
      bar.once('did-finish-load', resolve)
      bar.reload()
    })
    await wait(450)
    await bar.executeJavaScript('window.holdFrames = true')
    await show()
    checks.hoverWithoutFrames = attached() && await visible(bar)
    await bar.executeJavaScript('window.holdFrames = false')
    await act('overlay.close')
    await wait(350)
    for (const [index, spaceId] of [third, first].entries()) {
      await act('space.activate', { spaceId })
      await wait(400)
      checks['empty' + index] = !(await state()).focusedTabId && await visible(shell)
      checks['frameGate' + index] = await bar.executeJavaScript('typeof nextFrame === "function"')
      // The destination must be clickable before its first frame, but a second
      // shortcut should see only the strip that was actually on screen.
      await bar.executeJavaScript('window.holdFrames = true')
      await act('command.run', { id: 'space.select', arg: 2 })
      await wait(400)
      checks['keyHeld' + index] = attached() && (await state()).focusedTabId === tab &&
        await bar.executeJavaScript(`document.elementFromPoint(75, ${y})?.closest('[data-space-page]')?.dataset.spacePage === "${second}"`)
      const send = shell.send
      let position
      shell.send = function (event, ...args) {
        if (event === 'sidebarSlide') {
          position = args[0].position
          // Force the first paint to use its fallback before the sample arrives.
          if (index) return setTimeout(() => send.call(this, event, ...args), 100)
        }
        return send.call(this, event, ...args)
      }
      try {
        await traceSlide(shell, spaceId)
        await act('command.run', { id: index ? 'space.previous' : 'space.next' })
        await wait(400)
        await finishSlide(shell, 'keyBeforePaint' + index, 0)
        samples['keyOrigin' + index] = position
        checks['keyOrigin' + index] = Math.abs(position - (index ? 0 : 2)) < 0.01
        checks['keyBack' + index] = !attached() && (await state()).activeSpaceId === spaceId && await visible(shell)
      } finally {
        shell.send = send
        await bar.executeJavaScript('window.holdFrames = false')
      }
      await wait(350)
      const input = index ? 'dot' : 'swipe'
      await bar.executeJavaScript('window.holdFrames = true')
      await shell.executeJavaScript(`document.querySelector('[data-space-dot="${second}"]').click()`)
      await wait(400)
      checks[input + 'Held'] = attached() && (await state()).focusedTabId === tab
      await traceSlide(shell, spaceId)
      if (index) await bar.executeJavaScript(`document.querySelector('[data-space-dot="${spaceId}"]').click()`)
      else {
        phase('begin')
        await bar.executeJavaScript(`document.querySelector('[data-sidebar]').dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 58 }))`)
        phase('end')
      }
      await wait(400)
      await finishSlide(shell, input + 'BeforePaint', 0)
      checks[input + 'Back'] = !attached() && (await state()).activeSpaceId === spaceId && await visible(shell)
      await bar.executeJavaScript('window.holdFrames = false')
      await wait(350)
      await bar.executeJavaScript(`(() => {
        window.heldTicks = 0
        window.holdFrames = true
        window.firstHit = null
        const observer = window.hitObserver = new MutationObserver(() => {
          const page = document.querySelector('[data-space-page="${second}"]:not([inert])')
          const hit = document.elementFromPoint(75, ${y})
          if (!page || page.closest('[inert]') || !hit?.closest('[data-sidebar]')) return
          window.firstHit = { correct: hit.closest('[data-space-page]') === page, transform: page.parentElement.style.transform }
          observer.disconnect()
        })
        observer.observe(document.body, { attributes: true, childList: true, subtree: true })
      })()`)
      await wheel(shell, index ? 58 : -58)
      await wait(360)
      checks['middle' + index] = (await state()).focusedTabId === tab && attached() && await visible(bar)
      await checkPage('middlePage' + index)
      samples['after' + index] = await bar.executeJavaScript(`[window.heldTicks,document.querySelector('[data-space-page]:not([inert])')?.parentElement.style.transform]`)
      samples['firstHit' + index] = await bar.executeJavaScript('window.hitObserver.disconnect(), window.firstHit')
      checks['firstHit' + index] = samples['firstHit' + index]?.correct === true
      checks['hitBeforePaint' + index] = await bar.executeJavaScript(`document.elementFromPoint(75, ${y})?.closest('[data-space-page]')?.dataset.spacePage === "${second}"`)
      if (!index) {
        // A press on the destination before the first frame must keep that
        // same row under the pointer even after frames resume.
        await bar.executeJavaScript(`document.elementFromPoint(75, ${y}).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
      }
      await bar.executeJavaScript('window.holdFrames = false')
      if (index) for (const wc of [shell, bar]) await motion(wc, 'reduce')
      await wait(80)
      if (!index) checks.pressBeforePaint = await bar.executeJavaScript(`document.elementFromPoint(75, ${y})?.closest('[data-space-page]')?.dataset.spacePage === "${second}" && !document.querySelector('[data-space-page="${second}"]').parentElement.getAnimations().length`)
      await traceSlide(shell, spaceId)
      if (attached()) await wheel(bar, index ? -58 : 58)
      await wait(370)
      await finishSlide(shell, index ? 'reducedBlankSlide' : 'forwardBlankSlide', index ? 0 : 1)
      checks['return' + index] = (await state()).activeSpaceId === spaceId && await visible(shell)
    }
  } finally {
    resume()
    display.getCursorScreenPoint = cursor
    for (const wc of [bar, shell]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
  }
  return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
}
