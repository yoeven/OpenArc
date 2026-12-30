// Selection in a second window must not move the rows behind the pointer.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 100; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const ui = (view, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === view && (!id || params.get('windowId') === String(id))
  })
  const attached = (win, wc) => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
  const source = ui('shell')
  const main = BaseWindow.getAllWindows().find(w => attached(w, source))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke(source, 'state.get')
  const initial = await state()
  if (!main || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with one empty window')
  const checks = {}
  const samples = {}
  const space = initial.windows[main.id].activeSpaceId
  const list = `document.querySelector('[data-sidebar] [data-space-page="${space}"] > .oa-scroll')`
  const top = wc => wc.executeJavaScript(list + '.scrollTop')
  const mouse = (wc, params) => wc.debugger.sendCommand('Input.dispatchMouseEvent', params)
  const wheel = async (wc, x, y, deltaY) => {
    await mouse(wc, { type: 'mouseMoved', x, y })
    await mouse(wc, { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
    await wait(350)
  }
  const shot = async (wc, name) => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(wc))
  }
  main.setSize(1360, 560)
  await invoke(source, 'settings.update', { searchSuggestions: false, sidebarWidth: 246, sidebarPosition: 'left' })
  for (let i = 1; i <= 21; i++) {
    const tabId = await invoke(source, 'tab.new', { url: 'about:blank' })
    await invoke(source, 'tab.rename', { tabId, title: 'Selection ' + i })
  }
  await wait(500)
  const original = (await state()).windows[main.id].focusedTabId
  const originalTop = await top(source)
  // In a blank Space the shell draws the unpinned sidebar. Over a page the overlay does, in the same place.
  const panel = async (win, wc, floating) => {
    const r = await wc.executeJavaScript(`(() => {
      const sidebar = document.querySelector('[data-sidebar]')
      const r = (${floating} ? sidebar.closest('[aria-hidden]') : sidebar).getBoundingClientRect()
      return [r.x, r.y, r.width, r.height]
    })()`)
    return [r[0] + win.contentView.children.find(v => v.webContents === wc).getBounds().x, ...r.slice(1)].join()
  }
  for (const mode of ['picker', 'dismissed', 'unpinned', 'right']) {
    const right = mode === 'right'
    const unpinned = right || mode === 'unpinned'
    await invoke(source, 'settings.update', { sidebarPosition: right ? 'right' : 'left' })
    await invoke(source, 'command.run', { id: 'window.new' })
    const win = await until(() => BaseWindow.getAllWindows().find(w => w !== main && w.isVisible() && ui('overlay', w.id)), mode)
    const shell = ui('shell', win.id)
    const bar = ui('overlay', win.id)
    const read = expr => shell.executeJavaScript(expr)
    const act = (...args) => invoke(shell, ...args)
    try {
      for (const wc of [shell, bar]) {
        wc.debugger.attach('1.3')
        wc.setBackgroundThrottling(false)
      }
      await until(() => bar.executeJavaScript('document.activeElement?.tagName === "INPUT"'), 'focused picker')
      if (mode === 'dismissed') {
        await act('overlay.close')
        await until(() => !attached(win, bar), 'dismissal')
      }
      if (unpinned) await act('command.run', { id: 'sidebar.toggle' })
      await until(() => read(`${list}?.scrollHeight > ${list}?.clientHeight + 440`), 'scrollable rows')
      await wait(360)
      const front = mode === 'dismissed' ? shell : bar
      const x = await read(`Math.round(${list}.getBoundingClientRect().left + ${right ? 26 : 90})`)
      const y = await read(`Math.round(${list}.getBoundingClientRect().top + ${list}.clientHeight / 2)`)
      await wheel(front, x, y, 415)
      const scrolled = await top(shell)
      checks[mode + 'Scrolled'] = scrolled > 350 && !(await state()).windows[win.id].focusedTabId
      const select = async (target, name, fraction) => {
        const point = await read(`(() => {
          const list = ${list}
          const box = list.getBoundingClientRect()
          const rows = [...list.querySelectorAll('[data-tab-row]:not([data-active="true"])')].map(row => {
            const r = row.getBoundingClientRect()
            return { id: row.dataset.tabRow, y: Math.round(r.top + r.height / 2) }
          }).filter(p => p.y > box.top + 20 && p.y < box.bottom - 20)
          return rows[Math.floor(rows.length * ${fraction})]
        })()`)
        if (!point) throw Error('No visible row for ' + name)
        await read(`(() => {
          const frames = window.selectionTrace = []
          const sample = () => {
            const l = ${list}
            const row = l?.querySelector('[data-tab-row="${point.id}"]')
            frames.push([l?.scrollTop, row ? row.getBoundingClientRect().top - l.getBoundingClientRect().top : null])
            if (window.selectionTrace === frames && frames.length < 200) requestAnimationFrame(sample)
          }
          sample()
        })()`)
        await mouse(target, { type: 'mouseMoved', x, y: point.y })
        for (const type of ['mousePressed', 'mouseReleased']) await mouse(target, { type, x, y: point.y, button: 'left', clickCount: 1 })
        await wait(520)
        const frames = await read(`(() => {
          const trace = window.selectionTrace
          delete window.selectionTrace
          return trace
        })()`)
        samples[name] = { frames: frames.length, first: frames[0], last: frames.at(-1), moved: frames.find(([t, y]) => t !== frames[0][0] || y !== frames[0][1]) }
        checks[name + 'Selected'] = !attached(win, bar) && (await state()).windows[win.id].focusedTabId === point.id
        checks[name + 'Stable'] = frames.length > 2 && frames[0][0] === scrolled && !samples[name].moved
        return point.id
      }
      if (mode === 'picker') await shot(shell, 'before')
      const blankPanel = await panel(win, shell, false)
      const id = await select(front, mode, 0.25)
      if (!unpinned) {
        if (mode === 'picker') await shot(shell, 'after')
        await select(shell, mode + 'Live', 0.85)
        const rowY = () => read(`${list}.querySelector('[data-active="true"]').getBoundingClientRect().top`)
        const before = await rowY()
        await act('settings.update', { showUrlInSidebar: false })
        await wait(200)
        const after = await rowY()
        await act('settings.update', { showUrlInSidebar: true })
        await wait(200)
        samples[mode + 'Header'] = [before, after, await rowY()]
        checks[mode + 'Header'] = samples[mode + 'Header'].every(y => y === before) && await top(shell) === scrolled
      } else {
        // Hold the hover view in this background window without moving the user's real pointer.
        await act('layout.edgeHover')
        await act('sidebar.resizing', { active: true })
        try {
          await wait(320)
          const hover = await bar.executeJavaScript(`(() => {
            const l = ${list}
            const row = l?.querySelector('[data-tab-row="${id}"]')
            return [l?.scrollTop, row && row.getBoundingClientRect().top - l.getBoundingClientRect().top]
          })()`)
          samples[mode + 'Hover'] = hover
          samples[mode + 'Panel'] = [blankPanel, await panel(win, bar, true)]
          checks[mode + 'Panel'] = samples[mode + 'Panel'][1] === blankPanel
          checks[mode + 'Hover'] = attached(win, bar) && hover[0] === scrolled && hover[1] === samples[mode].first[1]
          if (attached(win, bar)) await shot(bar, 'hover')
          const hoverX = await bar.executeJavaScript(`Math.round(${list}.getBoundingClientRect().left + 90)`)
          await wheel(bar, hoverX, y, -146)
          const back = await top(bar)
          // On the right also dispatch a selection in the very same task as a scroll.
          let expected = back
          if (right) {
            const rapid = await bar.executeJavaScript(`(() => {
              const l = ${list}
              l.scrollTop += 35
              const row = document.elementFromPoint(${hoverX}, ${y}).closest('[data-tab-row]')
              row.click()
              return [row.dataset.tabRow, l.scrollTop]
            })()`)
            expected = rapid[1]
            await until(async () => (await state()).windows[win.id].focusedTabId === rapid[0], 'rapid selection')
            checks.rapid = rapid[0] !== id && expected === back + 35
          }
          await act('sidebar.toggle')
          await wait(360)
          samples[mode + 'Repinned'] = [expected, await top(shell)]
          checks[mode + 'Repinned'] = back < scrolled && back > 0 && samples[mode + 'Repinned'][1] === expected
        } finally {
          await act('sidebar.resizing', { active: false })
        }
      }
      checks[mode + 'Source'] = (await top(source)) === originalTop && (await state()).windows[main.id].focusedTabId === original
    } finally {
      for (const wc of [bar, shell]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
      if (!win.isDestroyed()) win.close()
      await until(() => win.isDestroyed(), 'temporary window close')
    }
  }
  // An Incognito list has a window-local Space that isn't in the regular Spaces array.
  const { win, shell, state: snapshot } = await require('./open-test-window.cjs')(req, 'incognito', () => invoke(source, 'app.newWindow', { incognito: true }))
  const act = (...args) => invoke(shell, ...args)
  const privateList = `document.querySelector('[data-space-page="${snapshot.windows[win.id].activeSpaceId}"] > .oa-scroll')`
  const scrollPrivate = async (wc, top) => {
    await wc.executeJavaScript(`(() => {
      const list = ${privateList}
      window.privateScrollEnd = null
      list.addEventListener('scrollend', () => { window.privateScrollEnd = list.scrollTop }, { once: true })
      list.scrollTop = ${top}
    })()`)
    await until(() => wc.executeJavaScript(`window.privateScrollEnd === ${top}`), 'private scrollend ' + top)
  }
  try {
    win.setSize(980, 440)
    const bar = await until(() => ui('overlay', win.id), 'private overlay')
    for (const wc of [shell, bar]) wc.setBackgroundThrottling(false)
    await until(() => bar.executeJavaScript('document.activeElement?.tagName === "INPUT"'), 'private picker')
    await act('overlay.close')
    await until(() => !attached(win, bar), 'dismiss private picker')
    for (let i = 0; i < 14; i++) await act('tab.new', { url: 'about:blank', background: i !== 0 })
    await until(() => shell.executeJavaScript(`${privateList}?.querySelectorAll('[data-tab-row]').length === 14 && ${privateList}.scrollHeight > ${privateList}.clientHeight + 180`), 'scrollable private list')
    await scrollPrivate(shell, 180)
    await invoke(source, 'settings.update', { sidebarPosition: 'left' })
    await act('sidebar.toggle')
    await act('layout.edgeHover')
    await act('sidebar.resizing', { active: true })
    await until(() => bar.executeJavaScript(`${privateList}?.scrollTop === 180`), 'private dock to hover')
    checks.privateHover = attached(win, bar)
    await wait(320)
    samples.privatePanel = await panel(win, bar, true)
    checks.privatePanel = samples.privatePanel === [5, 5, 232, win.getContentBounds().height - 10].join()
    await scrollPrivate(bar, 90)
    await act('sidebar.toggle')
    await until(() => shell.executeJavaScript(`${privateList}?.scrollTop === 90`), 'private hover to dock')
    checks.privateRepinned = !(await act('state.get')).windows[win.id].sidebarCollapsed && await top(source) === originalTop
  } finally {
    if (!win.isDestroyed()) win.close()
    await until(() => win.isDestroyed(), 'private window close')
  }
  return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
}
