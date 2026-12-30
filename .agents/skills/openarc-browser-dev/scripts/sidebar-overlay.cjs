// Target the topmost Command Bar WebContents, never send the test wheel directly to the sidebar.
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
  const initial = await act('state.get')
  if (!original || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with one empty window')
  await act('settings.update', { searchSuggestions: false, sidebarWidth: 246 })
  for (let i = 1; i <= 14; i++) {
    const tabId = await act('tab.new', { url: 'about:blank' })
    await act('tab.rename', { tabId, title: 'Scroll fixture ' + i })
  }
  const checks = {}
  const samples = {}
  const spaceId = initial.windows[original.id].activeSpaceId
  const list = `document.querySelector('[data-sidebar] [data-space-page="${spaceId}"] > .oa-scroll')`
  const results = `document.querySelector('[data-cmd-index="0"]')?.closest('.oa-scroll')`
  const top = wc => wc.executeJavaScript(list + '.scrollTop')
  for (const side of ['left', 'right']) {
    await act('settings.update', { sidebarPosition: side })
    for (const width of [1360, 720]) {
      const name = side + width
      original.setSize(width, 540)
      await wait(250)
      await act('command.run', { id: 'window.new' })
      const win = await until(() => BaseWindow.getAllWindows().find(w => w !== original && w.isVisible() && ui('overlay', w.id)), name)
      const shell = ui('shell', win.id)
      const bar = ui('overlay', win.id)
      const read = code => bar.executeJavaScript(code)
      const send = (method, params) => bar.debugger.sendCommand('Input.' + method, params)
      const wheel = async (x, y, deltaY) => {
        await send('dispatchMouseEvent', { type: 'mouseMoved', x, y })
        await send('dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
        // Let Chromium release wheel latching before moving to another scroll target.
        await wait(320)
      }
      try {
        for (const wc of [shell, bar]) {
          wc.debugger.attach('1.3')
          wc.setBackgroundThrottling(false)
        }
        await until(() => read('document.activeElement?.tagName === "INPUT" && !document.activeElement.value'), name + ' focused picker')
        await until(() => shell.executeJavaScript(`${list}?.scrollHeight > ${list}?.clientHeight + 180`), name + ' long sidebar')
        await wait(400)
        const x = side === 'left' ? 35 : width - 35
        const y = await shell.executeJavaScript(`Math.round(${list}.getBoundingClientRect().top + ${list}.clientHeight / 2)`)
        const hitsList = (x, y) => shell.executeJavaScript(`document.elementFromPoint(${x}, ${y})?.closest('.oa-scroll') === ${list}`)
        const sourceTop = await top(source)
        const start = await top(shell)
        checks[name + 'Target'] = attached(win, bar) && await hitsList(x, y) && await read('innerWidth === ' + width)
        // ArcMod keeps the same blank picker focused through a sidebar scroll and both pin changes.
        const toggle = async (label, inset, scrollTop) => {
          await shell.executeJavaScript("window.openarc.invoke('command.run', { id: 'sidebar.toggle' })")
          await until(() => shell.executeJavaScript(`(() => {
            const rect = document.querySelector('[data-sidebar]')?.getBoundingClientRect()
            return rect && rect.top === ${inset} && innerHeight - rect.bottom === ${inset} &&
              ${side === 'left' ? 'rect.left' : 'innerWidth - rect.right'} === ${inset}
          })()`), name + label)
          const state = (await act('state.get')).windows[win.id]
          checks[name + label] = !state.focusedTabId && state.sidebarCollapsed === (inset > 0) &&
            attached(win, bar) && await hitsList(x, y) && (await top(shell)) === scrollTop &&
            await read('window.startField === document.activeElement && !window.startField.value')
        }
        if (width === 1360) {
          await read('window.startField = document.activeElement, true')
          await toggle('Unpin', 5, start)
        }
        await wheel(x, y, 160)
        const down = await top(shell)
        checks[name + 'Empty'] = down > start && await read('document.activeElement?.tagName === "INPUT"')
        if (width === 1360) await toggle('Repin', 0, down)
        await send('insertText', { text: 'Scroll fi' })
        await until(() => read(`${results}?.scrollHeight > ${results}?.clientHeight`), name + ' scrollable results')
        await wait(160)
        await wheel(x, y, -60)
        const up = await top(shell)
        checks[name + 'Typed'] = up < down && up > start && await read(`${results}.scrollTop === 0 && document.activeElement.value === 'Scroll fi' && document.activeElement.selectionStart === 9`)
        const mid = await read(`Math.round(${results}.getBoundingClientRect().top + ${results}.clientHeight / 2)`)
        // At narrow widths the same point also covers tabs in the underlying shell.
        const cardX = width > 1000 ? width / 2 : side === 'left' ? 140 : width - 140
        checks[name + 'Overlap'] = (await hitsList(cardX, mid)) === (width < 1000) && await read(`document.elementFromPoint(${cardX}, ${mid})?.closest('.oa-scroll') === ${results}`)
        await wheel(cardX, mid, 1000)
        const scrolled = await read(`${results}.scrollTop`)
        await wheel(cardX, mid, 100)
        checks[name + 'Results'] = scrolled > 0 && (await top(shell)) === up && await read(`${results}.scrollTop === ${scrolled}`)
        if (dir && width === 720) {
          for (const [label, wc] of [['sidebar', shell], ['results', bar]]) req('node:fs').writeFileSync(dir + '/' + name + '-' + label + '.png', await require('./capture-view.cjs')(wc))
        }
        await send('insertText', { text: 'xture' })
        checks[name + 'Focus'] = await read('document.activeElement.value === "Scroll fixture" && document.activeElement.selectionStart === 14')
        for (const type of ['rawKeyDown', 'keyUp']) await send('dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
        await until(() => !attached(win, bar), name + ' Escape')
        checks[name + 'Escape'] = (await top(shell)) === up && (await top(source)) === sourceTop && !(await act('state.get')).windows[win.id].focusedTabId
        await shell.executeJavaScript("window.openarc.invoke('command.run', { id: 'tab.new' })")
        await until(() => attached(win, bar) && read('document.activeElement?.tagName === "INPUT"'), name + ' reopen')
        await wait(250)
        await send('insertText', { text: 'Scroll' })
        win.setSize(width + 80, 580)
        await wait(420)
        checks[name + 'Resize'] = await read(`(() => {
          const r = document.querySelector('[data-cmd-index]').getBoundingClientRect()
          return Math.abs((r.left + r.right - innerWidth) / 2) <= 1 && document.activeElement.value === 'Scroll'
        })()`)
        const point = await shell.executeJavaScript(`(() => {
          const x = ${side === 'left' ? '44' : 'innerWidth - 44'}
          const box = ${list}.getBoundingClientRect()
          for (let y = box.top + 10; y < box.bottom - 10; y += 15) {
            const row = document.elementFromPoint(x, y)?.closest('[data-tab-row]')
            if (row) return { x, y, id: row.dataset.tabRow }
          }
        })()`)
        if (!point) throw Error(name + ' missing clickable tab')
        for (const type of ['mousePressed', 'mouseReleased']) await send('dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 })
        await wait(450)
        checks[name + 'Pick'] = !attached(win, bar) && (await act('state.get')).windows[win.id].focusedTabId === point.id
        samples[name] = { start, down, up, scrolled }
      } finally {
        for (const wc of [bar, shell]) if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
        win.close()
        await until(() => win.isDestroyed(), name + ' close')
      }
    }
  }
  return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
}
