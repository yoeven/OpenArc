// Hold the visible list mid-slide while its hidden counterpart finishes independently.
module.exports = async (req, dir) => {
  const { app, screen, BaseWindow, Menu, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const ui = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = ui('shell')
  const bar = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await act('state.get')
  if (Object.keys(initial.windows).length !== 1 || initial.spaces.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with one blank window')
  const checks = {}
  const samples = {}
  const blank = initial.spaces[0].id
  await act('settings.update', { onboarded: true, searchSuggestions: false, sidebarWidth: 240, sidebarPosition: 'left' })
  const profileId = await act('profile.new', { name: 'Work' })
  const work = await act('space.new', { name: 'Work', icon: '★', profileId })
  const tab = await act('tab.new', { url: 'about:blank' })
  await act('tab.rename', { tabId: tab, title: 'Work page' })
  await act('space.activate', { spaceId: blank })
  const state = async () => (await act('state.get')).windows[win.id]
  if (!(await state()).sidebarCollapsed) await act('sidebar.toggle')
  const stub = () => {}
  const display = screen.on('display-added', stub)
  display.off('display-added', stub)
  const cursor = display.getCursorScreenPoint
  const b = win.getContentBounds()
  const press = (wc, id) => wc.executeJavaScript(`document.querySelector('[data-space-dot="${id}"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`)
  const measure = (wc, id, fraction) => wc.executeJavaScript(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 1800
    const inspect = () => {
      const page = document.querySelector('[data-space-page="${id}"]:not([inert])')
      const strip = page?.parentElement
      const slide = strip?.getAnimations()[0]
      const layers = Array.from(document.querySelector('[data-space-backdrop]')?.children ?? [])
      const tints = layers.flatMap(layer => layer.getAnimations())
      const targetTint = layers[${id === blank ? 0 : 1}]
      // finish() removes the strip animation before its finish event retires
      // the paused tint animations on the next compositor frame.
      if (!page || !targetTint || (${fraction !== null} !== !!slide) || (${fraction === null} && (tints.length || Number(getComputedStyle(targetTint).opacity) < 0.999))) {
        if (performance.now() > deadline) return reject(Error('Missing ${fraction === null ? 'settled' : 'sliding'} list in ' + document.documentElement.dataset.view))
        // A covered view can miss the entire 220 ms slide between callbacks.
        // Look for the live animation independently of the paint cadence.
        return setTimeout(inspect, 12)
      }
      const duration = slide?.effect.getTiming().duration
      if (slide) for (const animation of [slide, ...tints]) {
        animation.pause()
        animation.currentTime = duration * ${fraction}
      }
      const position = -new DOMMatrix(getComputedStyle(strip).transform).m41 / strip.getBoundingClientRect().width
      const tint = layers.map(layer => Number(getComputedStyle(layer).opacity))
      resolve({ position, tint, duration })
    }
    inspect()
  })`)
  const matched = s => Math.abs(s.tint[1] - s.position) < 0.002 && Math.abs(s.tint[0] + s.tint[1] - 1) < 0.002
  const sampleSlide = (name, wc, id, fraction) =>
    measure(wc, id, fraction).catch(async error => {
      const current = await state()
      const attached = win.contentView.children.some(v => v.webContents === bar && v.getVisible())
      const view = await wc.executeJavaScript(`Array.from(document.querySelectorAll('[data-space-page]:not([inert])'), el => [el.dataset.spacePage === "${id}", getComputedStyle(el.parentElement).transform])`)
      throw Error(JSON.stringify({ name, fraction, selected: current.activeSpaceId === id, attached, view, error: error.message }))
    })
  const reverse = async (name, src, dst, from, to, command) => {
    await press(src, to)
    const before = await sampleSlide(name, dst, to, 0.12)
    await wait(380)
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(dst))
    if (command === 'menu') {
      const items = Menu.getApplicationMenu().items.find(item => item.label === 'Spaces').submenu.items
      items.find(item => item.accelerator === 'Ctrl+2').click()
    } else if (command) await act('command.run', command)
    else await press(dst, from)
    const start = await sampleSlide(name, src, from, 0)
    const next = await measure(src, from, 0.12)
    const target = from === blank ? 0 : 1
    checks[name + 'Position'] = before.position > 0.05 && before.position < 0.95 && Math.abs(before.position - start.position) < 0.002
    checks[name + 'Tint'] = [before, start, next].every(matched) && Math.abs(before.tint[1] - start.tint[1]) < 0.002
    checks[name + 'Motion'] = start.duration === before.duration && Math.abs(next.position - target) < Math.abs(start.position - target)
    await src.executeJavaScript(`document.querySelector('[data-space-page]').parentElement.getAnimations()[0].finish()`)
    await wait(300)
    const end = await measure(src, from, null)
    samples[name] = { before, start, next, end }
    const w = await state()
    const attached = win.contentView.children.some(v => v.webContents === bar && v.getVisible())
    checks[name + 'Settled'] = attached === !!target && w.sidebarCollapsed && w.activeSpaceId === from && w.focusedTabId === (target ? tab : null) && Math.abs(end.position - target) < 0.002 && matched(end)
  }
  try {
    display.getCursorScreenPoint = () => ({ x: b.x + 75, y: b.y + 210 })
    for (const wc of [shell, bar]) {
      wc.setBackgroundThrottling(false)
      wc.debugger.attach('1.3')
      await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    }
    await wait(500)
    await reverse('returnToBlank', shell, bar, blank, work)
    await press(shell, work)
    await measure(bar, work, null)
    await reverse('returnToWork', bar, shell, work, blank)
    await reverse('next', bar, shell, work, blank, { id: 'space.next' })
    await press(bar, blank)
    await measure(shell, blank, null)
    await reverse('numbered', shell, bar, blank, work, { id: 'space.select', arg: 1 })
    await press(shell, work)
    await measure(bar, work, null)
    await reverse('menu', bar, shell, work, blank, 'menu')
    // Drop the request entirely. Selection must commit, the receiving strip must
    // settle on its own and a reply for that visit must not affect later slides.
    let held
    const send = bar.send
    bar.send = function (event, ...args) {
      if (event === 'sidebarMeasure' && args[0].read) held = args[0]
      else return send.call(this, event, ...args)
    }
    try {
      await shell.executeJavaScript(`(() => {
        const frames = window.entry = []
        const tick = () => {
          if (window.entry !== frames) return
          setTimeout(() => {
            const page = document.querySelector('[data-space-page="${blank}"]:not([inert])')
            if (page && !page.closest('[inert],[aria-hidden=true]')) {
              const x = Math.round(page.getBoundingClientRect().left - page.closest('[data-sidebar]').getBoundingClientRect().left)
              if (frames.at(-1) !== x) frames.push(x)
            }
          }, 0)
          requestAnimationFrame(tick)
        }
        tick()
      })()`)
      await act('command.run', { id: 'space.previous' })
      checks.noReplySelection = !!held && (await state()).activeSpaceId === blank
      await wait(450)
      const alignment = await measure(shell, blank, null)
      const frames = await shell.executeJavaScript('(() => { const frames = window.entry; delete window.entry; return frames })()')
      checks.noReplyFirstPaint = frames.length > 1 && frames.every((x, i) => !i || x >= frames[i - 1] - 1)
      samples.noReply = frames
      checks.noReplySettled = Math.abs(alignment.position) < 0.002 && matched(alignment)
    } finally {
      bar.send = send
    }
    await press(shell, work)
    await wait(500)
    const prior = await measure(bar, work, null)
    if (Math.abs(prior.position - 1) > 0.002) throw Error('Expected an aligned Work sidebar')
    await act('command.run', { id: 'space.focus', arg: blank })
    const paused = await measure(shell, blank, 0.12).catch(async error => {
      throw Error(JSON.stringify({ error: error.message, checks, frames: samples.noReply, prior, selected: (await state()).activeSpaceId === blank }))
    })
    if (held) await bar.executeJavaScript(`window.openarc.invoke('sidebar.slidePosition', { revision: ${held.revision}, position: 0.1 })`)
    await wait(90)
    const after = await measure(shell, blank, 0.12)
    checks.staleReply = !!held && Math.abs(paused.position - after.position) < 0.002 && matched(after) &&
      (await state()).activeSpaceId === blank
    await shell.executeJavaScript(`document.querySelector('[data-space-page]').parentElement.getAnimations()[0].finish()`)
    await act('sidebar.toggle')
    await measure(shell, blank, null)
    // Delay only this list's window updates. Main and the page keep running.
    const pending = []
    const original = shell.send
    const release = () => {
      for (const patch of pending.splice(0)) original.call(shell, 'statePatch', patch)
    }
    const aligned = id => shell.executeJavaScript(`(() => {
      const strip = document.querySelector('[data-space-page="${id}"]:not([inert])')?.parentElement
      return !!strip && Math.abs(new DOMMatrix(getComputedStyle(strip).transform).m41 + ${id === work ? 1 : 0} * strip.getBoundingClientRect().width) < 1
    })()`)
    let response
    const server = req('node:http').createServer((request, res) => {
      if (request.url === '/') response = res
      else res.end()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    shell.send = function (event, ...args) {
      if (event === 'statePatch') pending.push(structuredClone(args[0]))
      else return original.call(this, event, ...args)
    }
    try {
      await press(shell, work)
      await act('tab.navigate', { tabId: tab, input: 'http://127.0.0.1:' + server.address().port + '/' })
      await wait(500)
      checks.earlySelection = await aligned(work)
      await wait(1500)
      checks.delayedConfirmation = !!response && pending.length > 0 && (await state()).activeSpaceId === work && await aligned(work)
      response?.end('<title>Work</title>')
      release()
      await measure(shell, work, null)
      // The first visit to the blank Space cannot confirm the last visit.
      await press(shell, blank)
      await wait(100)
      await press(shell, work)
      await wait(100)
      const earlier = pending.splice(0)
      await press(shell, blank)
      await wait(100)
      checks.repeatedVisit = earlier.some(p => p.entries.windows?.[win.id]?.activeSpaceId === blank) &&
        earlier.some(p => p.entries.windows?.[win.id]?.activeSpaceId === work) && (await state()).activeSpaceId === blank
      for (const patch of earlier) original.call(shell, 'statePatch', patch)
      await wait(500)
      checks.ignoresEarlierVisit = await aligned(blank)
      release()
      await measure(shell, blank, null)
      // Two selections in one main-process broadcast can skip the first revision.
      await press(shell, work)
      await wait(100)
      await act('command.run', { id: 'space.focus', arg: blank })
      await wait(100)
      const visits = pending.map(p => p.entries.windows?.[win.id]).filter(Boolean)
      for (const patch of pending) {
        if (patch.entries.windows?.[win.id]?.activeSpaceId === work) delete patch.entries.windows[win.id]
      }
      release()
      await wait(500)
      checks.newerShortcutWins = visits.some(w => w.activeSpaceId === work) && visits.at(-1)?.activeSpaceId === blank && await aligned(blank)
    } finally {
      shell.send = original
      release()
      server.close()
      server.closeAllConnections()
    }
    await measure(shell, blank, null)
    await act('command.run', { id: 'space.focus', arg: work })
    await wait(500)
    checks.nextShortcut = await aligned(work)
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    display.getCursorScreenPoint = cursor
    for (const wc of [shell, bar]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
  }
}
