// Drive the topmost picker with CDP wheel input. Each gesture starts on its exposed sidebar backdrop.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await predicate()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const ui = (view, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === view && (!id || params.get('windowId') === String(id))
  })
  const attached = (win, wc) => win.contentView.children.some(v => v.webContents === wc && v.getVisible())
  const source = ui('shell')
  const original = BaseWindow.getAllWindows().find(w => attached(w, source))
  const act = (...args) => source.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const start = await state()
  if (!original || Object.keys(start.windows).length !== 1 || Object.keys(start.tabs).length || start.spaces.length !== 1) throw Error('Requires one empty window and Space')
  await act('settings.update', { searchSuggestions: false, sidebarPosition: 'left' })
  const add = async title => {
    const tabId = await act('tab.new', { url: 'about:blank' })
    await act('tab.rename', { tabId, title })
    return tabId
  }
  const first = start.spaces[0].id
  const id = await add('Beacon Red')
  const second = await act('space.new', { name: 'Workspace Two', icon: '★' })
  await add('Beacon Blue')
  const profileId = await act('profile.new', { name: 'Separate' })
  const third = await act('space.new', { name: 'Workspace Three', icon: '★', profileId })
  const green = await add('Beacon Green')
  await act('space.activate', { spaceId: first })
  const page = webContents.fromId((await state()).tabs[id].webContentsId)
  await until(() => attached(original, page), 'original tab')
  await act('command.run', { id: 'window.new' })
  const win = await until(() => BaseWindow.getAllWindows().find(w => w !== original && w.isVisible() && ui('overlay', w.id)), 'second window')
  const shell = ui('shell', win.id)
  const bar = ui('overlay', win.id)
  const read = code => bar.executeJavaScript(code)
  const input = (method, params) => bar.debugger.sendCommand('Input.' + method, params)
  const checks = {}
  const samples = {}
  const inspect = async (stage, spaceId, text, unpinned = false) => {
    const s = await state()
    const target = s.windows[win.id]
    const space = s.spaces.find(sp => sp.id === spaceId)
    const field = await read(`(() => {
      const el = document.activeElement
      return {
        same: el === window.initialField && document.querySelectorAll('input').length === 1,
        value: el.value, start: el.selectionStart, end: el.selectionEnd,
        rows: Array.from(document.querySelectorAll('[data-cmd-index]'), row => row.innerText)
      }
    })()`)
    const aligned = await shell.executeJavaScript(`(() => {
      const sidebar = document.querySelector('[data-sidebar]').getBoundingClientRect()
      const pane = document.querySelector('[data-space-page="${spaceId}"]').getBoundingClientRect()
      return sidebar.left === ${unpinned ? 5 : 0} && Math.abs(pane.x - sidebar.x) < 1
    })()`)
    samples[stage] = field
    checks[stage + 'Space'] = target.activeSpaceId === spaceId && target.profileId === space.profileId && target.sidebarCollapsed === unpinned && !target.focusedTabId && aligned
    checks[stage + 'Picker'] = attached(win, bar) && field.same && field.value === text && field.start === text.length && field.end === text.length
    const label = spaceId === third ? 'Green' : spaceId === second ? 'Blue' : 'Red'
    checks[stage + 'Rows'] = field.rows.some(row => row.includes('Beacon ' + label) && row.includes('Switch to Tab')) &&
      !field.rows.some(row => spaceId === third ? /Beacon (Red|Blue)/.test(row) : row.includes('Beacon Green'))
    checks[stage + 'Source'] = s.windows[original.id].activeSpaceId === first && s.windows[original.id].focusedTabId === id && attached(original, page)
  }
  try {
    bar.debugger.attach('1.3')
    await until(() => read('document.activeElement?.tagName === "INPUT" && document.body.innerText.includes("Beacon Red")'), 'recent results')
    await read('window.initialField = document.activeElement, true')
    const point = { x: 45, y: 230 }
    checks.target = await shell.executeJavaScript('!!document.elementFromPoint(45, 230)?.closest("[data-sidebar]")')
    await input('dispatchMouseEvent', { type: 'mouseMoved', ...point })
    const wheel = deltaX => input('dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX, deltaY: 0 })
    const swipe = async (stage, spaceId, deltas, text = '') => {
      for (const deltaX of deltas) await wheel(deltaX)
      await wait(750)
      await inspect(stage, spaceId, text)
      if (!attached(win, bar)) throw Error('Picker closed during ' + stage)
    }
    await input('dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 14, deltaY: 60 })
    await wheel(40)
    await wait(650)
    await inspect('vertical', first, '')
    await swipe('short', first, [8])
    // ArcMod's empty, unpinned window accepts a full round trip with the picker still focused.
    const toggle = async inset => {
      await shell.executeJavaScript("window.openarc.invoke('command.run', { id: 'sidebar.toggle' })")
      await until(() => shell.executeJavaScript(`document.querySelector('[data-sidebar]')?.getBoundingClientRect().left === ${inset}`), 'sidebar inset ' + inset)
    }
    await toggle(5)
    for (const [stage, spaceId, delta] of [['insetNext', second, 50], ['insetAcross', third, 50], ['insetReverse', second, -50], ['insetHome', first, -50]]) {
      await wheel(delta)
      await wait(750)
      await inspect(stage, spaceId, '', true)
    }
    await toggle(0)
    await swipe('burst', second, [50, 28, 20])
    await swipe('profile', third, [50])
    await swipe('edge', third, [50])
    await input('insertText', { text: 'Beacon' })
    await until(() => read('document.activeElement.value === "Beacon" && document.body.innerText.includes("Beacon Green")'), 'typed result')
    await swipe('reverse', second, [-50], 'Beacon')
    await swipe('same', first, [-50], 'Beacon')

    // CDP wheels have no physical trackpad phases. Model a held gesture and a long momentum tail.
    const phase = value => shell.send('sidebarPhase', value)
    phase('begin')
    await wheel(50)
    await wait(350)
    await wheel(45)
    await wheel(30)
    await wait(400)
    await inspect('hold', second, 'Beacon')
    phase('end')
    phase('momentum-begin')
    await wheel(45)
    await wait(350)
    await wheel(30)
    await wait(400)
    await inspect('momentum', second, 'Beacon')
    phase('momentum-end')
    phase('begin')
    await wheel(-50)
    await wait(70)
    phase('end')
    await wait(680)
    await inspect('fresh', first, 'Beacon')

    // Hold through both remounts. Reversing after entry must not dismiss Library,
    // and continuing after exit must not advance to the next Space.
    phase('begin')
    await wheel(-50)
    await wait(800)
    const library = () => shell.executeJavaScript('!!document.querySelector(\'[aria-label="Close Library"]\')')
    checks.library = await library() && !attached(win, bar) && (await state()).windows[win.id].activeSpaceId === first
    shell.debugger.attach('1.3')
    await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    const shellWheel = () => shell.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 50, deltaY: 0 })
    await shellWheel()
    await wait(500)
    checks.libraryHeld = await library() && (await state()).windows[win.id].activeSpaceId === first
    phase('end')
    if (!(await library())) {
      await shell.executeJavaScript('window.openarc.invoke("command.run", {id:"library.downloads"})')
      await wait(800)
    }
    phase('begin')
    await shellWheel()
    await wait(800)
    checks.libraryReturn = !(await library()) && !attached(win, bar) && (await state()).windows[win.id].activeSpaceId === first &&
      await shell.executeJavaScript('!!document.querySelector("[data-sidebar]")')
    await shellWheel()
    await wait(400)
    phase('end')
    checks.libraryReturnHeld = checks.libraryReturn && !(await library()) && (await state()).windows[win.id].activeSpaceId === first
    if (!checks.libraryReturnHeld) await shell.executeJavaScript(`window.openarc.invoke('space.activate', {spaceId: "${first}"})`)
    await shell.executeJavaScript('window.openarc.invoke("command.run", {id:"tab.new"})')
    await until(() => attached(win, bar) && read('document.activeElement?.tagName === "INPUT" && !document.activeElement.value'), 'reopened picker')
    await read('window.initialField = document.activeElement, true')
    await input('insertText', { text: 'Beacon' })
    await wait(300)
    await swipe('forward', second, [50], 'Beacon')
    await swipe('return', third, [50], 'Beacon')
    if (dir) {
      for (const [name, wc] of [['shell', shell], ['picker', bar]]) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(wc))
    }
    await read(`Array.from(document.querySelectorAll('[data-cmd-index]')).find(row => row.innerText.includes("Beacon Green"))?.click()`)
    await wait(600)
    const end = await state()
    checks.activate = end.windows[win.id].focusedTabId === green && end.windows[win.id].activeSpaceId === third && !attached(win, bar) && attached(original, page)
    // Repeat over a right-hand sidebar with live pages on both sides of the profile boundary.
    await act('settings.update', { sidebarPosition: 'right' })
    await shell.executeJavaScript(`window.openarc.invoke('space.activate', {spaceId: "${second}"})`)
    const blue = await shell.executeJavaScript('window.openarc.invoke("tab.new", {url:"about:blank"})')
    await wait(500)
    await shell.executeJavaScript('window.openarc.invoke("command.run", {id:"tab.new"})')
    await until(() => attached(win, bar) && read('document.activeElement?.tagName === "INPUT" && !document.activeElement.value'), 'right-hand picker')
    await read('window.initialField = document.activeElement, true')
    await input('insertText', { text: 'Beacon' })
    point.x = await read('innerWidth - 45')
    await input('dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await wait(400)
    for (const [name, dx, tabId, other] of [['right', 50, green, 'Blue'], ['rightReverse', -50, blue, 'Green']]) {
      await wheel(dx)
      await wait(800)
      const dest = (await state()).windows[win.id]
      checks[name + 'Page'] = dest.focusedTabId === tabId && await shell.executeJavaScript(`document.querySelector('[data-slot]')?.dataset.slot === "${tabId}"`)
      checks[name + 'Field'] = attached(win, bar) && await read(`document.activeElement === window.initialField && document.activeElement.value === 'Beacon' && !document.body.innerText.includes('Beacon ${other}')`)
    }
  } finally {
    for (const wc of [bar, shell]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    if (!win.isDestroyed()) win.close()
  }
  return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
}
