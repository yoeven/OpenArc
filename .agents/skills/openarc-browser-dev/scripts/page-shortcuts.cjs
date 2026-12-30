// A page gets a shortcut before the browser does, and the browser acts only if the page left it alone. Real NSEvents.
const waitForStartup = require('./wait-for-startup.cjs')

const CMD = 1 << 20, ALT = 1 << 19, CTRL = 1 << 18, SHIFT = 1 << 17, ARROW = (1 << 21) | (1 << 23)
const KEYS = {
  undo: [6, CMD], redo: [6, CMD | SHIFT], sidebar: [1, CMD], pin: [2, CMD], second: [19, CMD], space: [18, CTRL],
  nextSpace: [124, CMD | ALT | ARROW], back: [123, CMD | ARROW], devMode: [2, CTRL], mute: [46, CTRL | ALT],
  tab: [17, CMD], nextTab: [125, CMD | ALT | ARROW]
}

module.exports = async (req, dir) => {
  const { app, BaseWindow, Menu, webContents } = req('electron')
  if (app.isPackaged || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag)) || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const native = req(req('node:path').join(dir, 'key-test.node'))
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const start = await state()
  if (Object.keys(start.tabs).length) throw Error('Start with an empty profile')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const number = Number(win.getMediaSourceId().split(':')[1])
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (const end = Date.now() + 6000; Date.now() < end; await wait(30)) {
      const value = await read()
      if (value) return value
    }
    throw Error('Timed out waiting for ' + label)
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(`<!doctype html><title>${request.url}</title><h1 tabindex=0 id=canvas>Canvas</h1><input id=field><iframe id=child srcdoc="<h1 tabindex=0 id=inner>Child</h1>"></iframe><script>
      const seen = []
      let mode = 'ignore'
      const listen = w => w.addEventListener('keydown', e => {
        seen.push(e.code)
        if (mode === 'use') e.preventDefault()
        if (mode === 'stop') e.stopImmediatePropagation()
      }, true)
      listen(window)
      child.onload = () => listen(child.contentWindow)
      listen(child.contentWindow)
    </script>`)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  const soon = read => until('a change', read).then(() => true, () => false)
  // AppKit sends Undo to the key window, which a covered test window never is. Give it to the page that had the key.
  let edited
  const send = Menu.sendActionToFirstResponder
  Menu.sendActionToFirstResponder = action => edited?.[action.slice(0, -1)]()
  const window = async () => (await state()).windows[win.id]
  try {
    await act('settings.update', { developerModeOnLocalhost: false, searchSuggestions: false, shortcuts: { 'tab.mute': 'Control+Option+M' } })
    const open = async path => {
      const id = await act('tab.new', { url: origin + path })
      const wc = await waitForStartup(path, async () => {
        const page = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
        return page && !page.isLoading() && page.getURL() === origin + path && page
      })
      return { id, wc }
    }
    // A new Space opens with the Command Bar. Leave both before any key.
    const home = start.windows[win.id].activeSpaceId
    await act('space.new', { name: 'Second', icon: '✦' })
    await act('overlay.close')
    await act('space.activate', { spaceId: home })
    const other = await open('/other')
    const { id, wc } = await open('/page')
    const read = code => wc.executeJavaScript(code)
    const focus = async element => {
      await read(element + '.focus()')
      await wait(60)
    }
    // Resolves to what the page saw, once the browser has had time to act on what it left.
    const press = async (name, repeat = false) => {
      const [code, flags] = KEYS[name]
      await read('seen.length = 0')
      // Chromium hides a page's native view for up to a second after a switch in a covered window.
      await until('the page to show', () => {
        const view = win.contentView.children.find(v => v.webContents === wc)
        if (!view) return false
        const { x, y, width, height } = view.getBounds()
        return native(number, code, flags, repeat, Math.round(x + width / 2), Math.round(y + height / 2))
      })
      await wait(name === 'sidebar' && !repeat ? 700 : 250)
      return (await read('seen.length')) > 0
    }
    edited = wc
    const mode = value => read('mode = ' + JSON.stringify(value))
    await act('tab.activate', { tabId: id })
    await focus('canvas')

    // macOS runs either of two items with one key. Only Little OpenArc is listed twice, in File and Window.
    const keys = []
    const collect = menu => menu.items.forEach(item => item.submenu ? collect(item.submenu) : item.accelerator && keys.push(item.accelerator.replace('CmdOrCtrl', 'Cmd').split('+').sort().join('+')))
    collect(Menu.getApplicationMenu())
    checks.menuKeysUnique = keys.length > 50 && keys.filter((key, index) => keys.indexOf(key) !== index).join() === 'Alt+Cmd+N'

    // What each key would do, read from the state. `reset` puts it back.
    const effects = {
      sidebar: [async () => (await window()).sidebarCollapsed, () => act('command.run', { id: 'sidebar.toggle' })],
      pin: [async () => (await state()).tabs[id].location, () => act('command.run', { id: 'tab.pin' })],
      second: [async () => (await window()).focusedTabId, () => act('tab.activate', { tabId: id })],
      mute: [async () => (await state()).tabs[id].muted, () => act('command.run', { id: 'tab.mute' })],
      devMode: [() => shell.executeJavaScript('!!document.querySelector(".oa-dev-toolbar")'), () => act('command.run', { id: 'site.devMode' })],
      nextSpace: [async () => (await window()).activeSpaceId, () => act('tab.activate', { tabId: id })]
    }
    for (const [name, [value, reset]] of Object.entries(effects)) {
      const before = await value()
      await mode('use')
      const used = await press(name)
      const kept = await value() === before
      checks[name + 'PageFirst'] = used && kept
      if (!kept) {
        await reset()
        await until(name + ' put back', async () => await value() === before)
        await focus('canvas')
      }
      await mode('ignore')
      checks[name + 'Browser'] = await press(name) && await soon(async () => await value() !== before)
      if (await value() !== before) await reset()
      await until(name + ' reset', async () => await value() === before)
      await focus('canvas')
    }

    // Undo: an app's own, a text field's own, and a closed tab only when neither wants it.
    const exists = async () => !!(await state()).tabs[other.id]
    await act('tab.close', { tabId: other.id })
    await until('closed tab', async () => !await exists())
    await focus('canvas')
    await mode('use')
    checks.undoPageFirst = await press('undo') && !await exists()
    checks.redoPageFirst = await press('redo') && !await exists()
    await focus('field')
    await mode('ignore')
    await wc.insertText('draft')
    checks.undoText = await press('undo') && await read('field.value') === '' && !await exists()
    await press('devMode')
    checks.fieldKeepsKey = !await shell.executeJavaScript('!!document.querySelector(".oa-dev-toolbar")')
    checks.redoText = await press('redo') && await read('field.value') === 'draft' && !await exists()
    await focus('canvas')
    checks.undoTab = await press('undo') && await until('reopened tab', exists)
    await act('tab.activate', { tabId: id })
    await focus('canvas')
    checks.redoTab = await press('redo') && await soon(async () => !await exists())

    // Only preventDefault claims a key. A page that merely stops its own listeners has no use for it.
    const collapsed = async () => !!(await window()).sidebarCollapsed
    const before = await collapsed()
    await mode('stop')
    await press('sidebar')
    checks.stoppedIsUnused = await soon(async () => await collapsed() !== before)
    await mode('ignore')
    await press('sidebar')
    await until('sidebar back', async () => await collapsed() === before)
    for (const repeat of [false, true, true, true]) await press('sidebar', repeat)
    checks.heldOnce = await soon(async () => await collapsed() !== before)
    await wait(1200)
    checks.heldOnce &&= await collapsed() !== before
    await press('sidebar')
    await until('sidebar back', async () => await collapsed() === before)

    await read('child.contentWindow.focus(); child.contentDocument.getElementById("inner").focus()')
    await wait(60)
    await mode('use')
    checks.framePageFirst = await press('sidebar') && await collapsed() === before
    await focus('canvas')

    // Back and Forward keep their second keys outside a field.
    await mode('ignore')
    await read("history.pushState(null, '', '#second')")
    await until('second entry', () => wc.navigationHistory.canGoBack())
    await mode('use')
    checks.backPageFirst = await press('back') && wc.getURL().endsWith('#second')
    await mode('ignore')
    await press('back')
    checks.backBrowser = await until('went back', () => !wc.getURL().includes('#')).catch(() => false)

    // The few keys no page gets.
    await mode('use')
    await open('/third')
    await act('tab.activate', { tabId: id })
    await focus('canvas')
    checks.nextTabReserved = !await press('nextTab') && (await window()).focusedTabId !== id
    await act('tab.activate', { tabId: id })
    await focus('canvas')
    const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
    checks.newTabReserved = !await press('tab') && await until('Command Bar', () => overlay.executeJavaScript("document.activeElement.tagName === 'INPUT'")).catch(() => false)
    await act('overlay.close')
    return { checks, failed: Object.keys(checks).filter(name => checks[name] !== true) }
  } catch (error) {
    return { checks, failed: [...Object.keys(checks).filter(name => checks[name] !== true), String(error)] }
  } finally {
    Menu.sendActionToFirstResponder = send
    server.closeAllConnections()
    server.close()
  }
}
