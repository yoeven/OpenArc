// Drive the Command Bar overlay with CDP. The pages only observe the resulting scroll.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (predicate, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate()
      if (value) return value
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const ui = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = ui('shell')
  const bar = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const view = wc => win.contentView.children.find(v => v.webContents === wc && v.getVisible())
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const read = expr => bar.executeJavaScript(expr)
  const send = (method, params) => bar.debugger.sendCommand('Input.' + method, params)
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['rawKeyDown', 'keyUp']) await send('dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode })
  }
  const wheel = async (x, y, deltaY) => {
    await send('dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await send('dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
    await wait(350)
  }
  const initial = await state()
  if (!win || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with one empty window')
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Page ' + request.url + '</title><body style="height:6000px;background:linear-gradient(white,navy)">' + request.url)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const checks = {}
  const samples = {}
  const results = 'document.querySelector("[data-cmd-index]")?.closest(".oa-scroll")'
  const glass = 'document.querySelectorAll(\'[data-scroll-behind] img[src^="data:image/jpeg"]\')'
  const openPage = async name => {
    const id = await act('tab.new', { url: 'http://127.0.0.1:' + server.address().port + '/' + name })
    const wc = await until(async () => webContents.fromId((await state()).tabs[id].webContentsId ?? -1), name)
    wc.setBackgroundThrottling(false)
    await until(() => view(wc) && wc.getTitle() === 'Page /' + name, name + ' loaded')
    return { id, wc }
  }
  const openBar = async () => {
    await act('command.run', { id: 'tab.new' })
    await until(() => view(bar) && read('document.activeElement?.tagName === "INPUT" && !document.activeElement.value'), 'New Tab focus')
    await wait(300)
  }
  const exercise = async (name, pages) => {
    const focused = (await state()).windows[win.id].focusedTabId
    const positions = () => Promise.all(pages.map(({ wc }) => wc.executeJavaScript('scrollY')))
    // A reattached pane in a desktop-level window can wait for its first compositor frame.
    for (const page of pages) await require('./capture-view.cjs')(page.wc)
    await openBar()
    const exposed = pages.map(({ wc }) => {
      const { x, y, width } = view(wc).getBounds()
      return [Math.round(x + width / 2), y + 48]
    })
    const before = await positions()
    await until(() => read(glass + '.length === ' + pages.length), 'initial glass')
    await read(`window.originalGlass = Array.from(${glass}, image => image.src); window.originalInput = document.activeElement; true`)
    const started = Date.now()
    await wheel(...exposed[0], 160)
    await until(async () => (await positions())[0] > before[0], name + ' exposed wheel')
    const empty = await positions()
    const changed = await until(() => read(`Array.from(${glass}).some(image => image.complete && image.naturalWidth && !window.originalGlass.includes(image.src))`), name + ' refreshed glass')
    samples[name + 'GlassMs'] = Date.now() - started
    checks[name + 'Glass'] = changed && await read('document.activeElement === window.originalInput')
    checks[name + 'Empty'] = empty[0] > before[0] && empty.slice(1).every((v, i) => v === before[i + 1]) && await read('document.activeElement?.tagName === "INPUT"')
    await send('insertText', { text: 'Wheel fixtur' })
    await until(() => read(results + '?.scrollHeight > ' + results + '?.clientHeight'), 'scrollable results')
    const i = pages.length - 1
    await wheel(...exposed[i], 120)
    const typed = await positions()
    checks[name + 'Typed'] = typed[i] > empty[i] && typed.slice(0, i).every((v, j) => v === empty[j]) && await read(results + '.scrollTop === 0')
    const mid = await read('Math.round(' + results + '.getBoundingClientRect().top + 90)')
    const x = Math.floor(win.getContentBounds().width / 2)
    await wheel(x, mid, 1000)
    const offset = await read(results + '.scrollTop')
    await wheel(x, mid, 100)
    const after = await positions()
    checks[name + 'Results'] = offset > 0 && after.every((v, j) => v === typed[j]) && await read(results + '.scrollTop === ' + offset)
    // Keep all seven matching tabs, so resetting the offset can't be a side effect of a shorter list.
    await send('insertText', { text: 'e' })
    await until(() => read('document.activeElement?.value === "Wheel fixture"'), 'edited result list')
    checks[name + 'RevealOnEdit'] = await read(`(() => {
      const list = ${results}
      const row = list.querySelector('[aria-selected=true]')
      return list.scrollHeight > list.clientHeight && list.scrollTop === 0 && row?.dataset.cmdIndex === '0' &&
        row.getBoundingClientRect().top >= list.getBoundingClientRect().top
    })()`) && (await positions()).every((v, i) => v === after[i])
    await send('insertText', { text: 's' })
    checks[name + 'Focus'] = (await state()).windows[win.id].focusedTabId === focused && await read('document.activeElement?.value === "Wheel fixtures" && document.activeElement.selectionStart === 14')
    samples[name] = { exposed, before, empty, typed, after, offset }
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '-results.png', await require('./capture-view.cjs')(bar))
    await key('Escape', 27)
    await until(() => !view(bar), 'Command Bar dismissed')
  }
  try {
    win.setSize(1360, 800)
    await act('settings.update', { searchSuggestions: false })
    bar.debugger.attach('1.3')
    bar.setBackgroundThrottling(false)
    for (let i = 0; i < 7; i++) {
      const tabId = await act('tab.new', { url: 'about:blank' })
      await act('tab.rename', { tabId, title: 'Wheel fixture ' + i })
    }
    const left = await openPage('left')
    await exercise('single', [left])
    const right = await openPage('right')
    await act('split.add', { tabId: left.id, withTabId: right.id, direction: 'row' })
    await until(() => view(left.wc) && view(right.wc) && view(left.wc).getBounds().x < view(right.wc).getBounds().x, 'both panes')
    await wait(450)
    await exercise('split', [left, right])

    // Keep the lower pane's compact editor open while its original anchor moves below the window.
    const splitId = (await state()).tabs[right.id].splitId
    await act('split.resize', { splitId, sizes: [0.6, 0.4] })
    await act('split.setDirection', { splitId, direction: 'column' })
    await until(() => view(right.wc)?.getBounds().y > win.getMinimumSize()[1], 'lower toolbar')
    const anchor = await shell.executeJavaScript(`(() => {
      const pane = document.querySelector('[data-slot="${right.id}"]').parentElement
      const button = pane.previousElementSibling.querySelector('button[title="Remove from Split View"]').previousElementSibling
      const y = button.getBoundingClientRect().y
      button.click()
      return y
    })()`)
    await until(() => view(bar) && read('document.activeElement?.value?.endsWith("/right")'), 'lower pane address')
    await send('insertText', { text: 'Wheel fixture' })
    await until(() => read('document.querySelectorAll("[data-cmd-index]").length === 5'), 'compact suggestions')
    await wait(300)
    const compact = () => read(`(() => {
      const input = document.querySelector('[data-scroll-behind] input')
      const list = document.getElementById(input.getAttribute('aria-controls'))
      const selected = document.getElementById(input.getAttribute('aria-activedescendant'))
      const field = input.getBoundingClientRect()
      const r = list.getBoundingClientRect()
      const row = selected.getBoundingClientRect()
      const hit = (el, box) => el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      return {
        x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
        focused: document.activeElement === input && hit(input, field), value: input.value,
        inside: field.top >= 0 && r.bottom <= innerHeight && hit(list, r),
        selected: Number(selected.dataset.cmdIndex), visible: row.top >= r.top - 1 && row.bottom <= r.bottom + 1 && hit(selected, row),
        top: list.scrollTop, max: list.scrollHeight - list.clientHeight
      }
    })()`)
    for (let i = 0; i < 4; i++) await key('ArrowDown', 40)
    const full = samples.compactFull = await compact()
    checks.compactFull = full.focused && full.inside && full.selected === 4 && full.visible && full.max === 0
    const height = win.getMinimumSize()[1]
    win.setSize(win.getSize()[0], height)
    await until(() => read('innerHeight === ' + height), 'compact resize')
    await wait(250)
    const small = samples.compactResized = await compact()
    const dimensions = [left, right].map(({ wc }) => view(wc).getBounds().height).sort((a, b) => a - b)
    checks.resizedGlass = await read(`Array.from(${glass}, image => image.height).sort((a, b) => a - b).join() === '${dimensions.join()}'`)
    checks.compactResize = anchor > height && small.focused && small.inside && small.selected === 4 && small.visible && small.top > 0
    const positions = () => Promise.all([left, right].map(({ wc }) => wc.executeJavaScript('scrollY')))
    const before = await positions()
    await wheel(small.x, small.y, -1000)
    const up = await compact()
    await wheel(small.x, small.y, 1000)
    await wheel(small.x, small.y, 150)
    const down = await compact()
    checks.compactWheel = up.top === 0 && down.top > 0 && Math.abs(down.top - down.max) < 1 && (await positions()).every((v, i) => v === before[i])
    if (dir) req('node:fs').writeFileSync(dir + '/compact-resized.png', await require('./capture-view.cjs')(bar))
    for (let i = 0; i < 4; i++) await key('ArrowUp', 38)
    const first = samples.compactFirst = await compact()
    await send('insertText', { text: 's' })
    checks.compactKeyboard = first.focused && first.visible && first.selected === 0 && first.top === 0 && await read('document.activeElement.value === "Wheel fixtures"') && (await state()).windows[win.id].focusedTabId === right.id
    await key('Escape', 27)
    await until(() => !view(bar), 'compact editor dismissed')
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (!bar.isDestroyed() && bar.debugger.isAttached()) bar.debugger.detach()
    server.close()
  }
}
