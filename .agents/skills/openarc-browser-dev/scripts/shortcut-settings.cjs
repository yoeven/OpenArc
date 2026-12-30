// Synthetic recording and before-input events against real Settings, menu and Command Bar.
module.exports = async (req, dir) => {
  const { app, Menu, webContents } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const view = name => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + name))
  const shell = view('shell')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (check, label) => {
    for (let i = 0; i < 60; i++) {
      if (await check()) return
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const id = await invoke('tab.new', { url: 'openarc://settings/#shortcuts' })
  await until(async () => (await invoke('state.get')).tabs[id]?.webContentsId, 'Settings tab')
  const page = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
  const run = expr => page.executeJavaScript(expr)
  const cap = "[...document.querySelectorAll('button[data-keycap]')].find(b => b.parentElement.querySelector('span')?.textContent === 'New Tab')"
  const recording = () => run(cap + "?.innerText === 'Type…'")
  const saved = async () => (await invoke('state.get')).settings.shortcuts['tab.new']
  const menu = () => Menu.getApplicationMenu().items.find(i => i.label === 'File').submenu.items.find(i => i.label === 'New Tab').accelerator
  const start = async () => {
    await run(cap + '.click()')
    await until(recording, 'recording')
    await wait(60)
  }
  const key = async input => {
    await run("window.dispatchEvent(new KeyboardEvent('keydown'," + JSON.stringify(input) + '))')
    await wait(120)
  }
  const search = async text => {
    await run(`(() => {
      const el = document.querySelector('input[aria-label="Search shortcuts"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(text)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(60)
    return run(cap + '?.innerText')
  }
  const contextReset = async choose => {
    const popup = Menu.prototype.popup
    let entry
    function stub(options) {
      entry = this.items.find(item => item.label === 'Reset Shortcut to Default')
      if (entry?.enabled && choose) entry.click()
      options.callback?.()
    }
    try {
      Menu.prototype.popup = stub
      if (Menu.prototype.popup !== stub) throw Error('Cannot intercept shortcut menu')
      await run(cap + ".dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))")
      await until(() => entry, 'reset menu')
      await wait(60)
      return entry.enabled
    } finally {
      Menu.prototype.popup = popup
    }
  }
  const checks = {}
  await until(() => run('!!' + cap), 'shortcut editor')
  checks.initial = !await saved() && menu() === 'CmdOrCtrl+T'
  checks.untrustedEditor = await invoke('settings.shortcut', { id: 'tab.new', accelerator: 'CmdOrCtrl+Alt+X' }) === null && !await saved()
  checks.defaultMenu = !await contextReset(true) && !await saved()
  checks.search = await search('Command') === '⌘T' && await search('cmd + t') === '⌘T' && !await search('No such command here')
  await search('')
  await start()
  let consumed = false
  page.emit('before-input-event', { preventDefault: () => { consumed = true } }, { type: 'keyDown', code: 'KeyT', key: 't', meta: true })
  checks.editorOwnsKeys = !consumed && await recording()
  await key({ code: 'KeyA', key: 'a', ctrlKey: true, isComposing: true })
  await key({ code: 'KeyX', key: 'x', ctrlKey: true, repeat: true })
  await key({ code: 'CapsLock', key: 'CapsLock', ctrlKey: true })
  checks.ignored = await recording() && !await saved()
  await key({ code: 'KeyA', key: 'A', shiftKey: true })
  checks.shift = await recording() && !await saved()
  await key({ code: 'KeyA', key: 'å', altKey: true })
  checks.option = await recording() && !await saved()
  await key({ code: 'Escape', key: 'Escape' })
  checks.cancel = !await recording() && !await saved() && menu() === 'CmdOrCtrl+T'
  await start()
  await key({ code: 'Tab', key: 'Tab', shiftKey: true })
  checks.tabCancels = !await recording() && !await saved()
  await start()
  await run('window.dispatchEvent(new Event("blur"))')
  await until(async () => !await recording(), 'blur ends recording')
  checks.blur = !await saved()
  await start()
  await key({ code: 'KeyT', key: 't', metaKey: true })
  checks.sameKey = !await recording() && !await saved()
  for (const [name, input, expected] of [
    ['native', { code: 'KeyA', key: 'a', metaKey: true }, 'Select All'],
    ['browser', { code: 'KeyW', key: 'w', metaKey: true }, 'Close Tab'],
    ['tab', { code: 'Digit9', key: '9', metaKey: true }, 'Select Tab 9'],
    ['space', { code: 'Digit2', key: '2', ctrlKey: true }, 'Select Space 2'],
    ['split', { code: 'Digit4', key: '$', ctrlKey: true, shiftKey: true }, 'Focus Split 4'],
    ['history', { code: 'ArrowLeft', key: 'ArrowLeft', metaKey: true }, 'Go Back in History']
  ]) {
    await start()
    await key(input)
    checks[name + 'Conflict'] = !await recording() && !await saved() && menu() === 'CmdOrCtrl+T' &&
      (await run('document.querySelector(\'[role="alert"]\')?.innerText'))?.includes(expected) === true
  }
  await start()
  await invoke('settings.update', { shortcuts: { 'tab.reveal': 'Control+Option+X' } })
  await key({ code: 'KeyX', key: '≈', ctrlKey: true, altKey: true })
  checks.concurrentEdit = !await saved() && (await invoke('state.get')).settings.shortcuts['tab.reveal'] === 'Control+Option+X' &&
    (await run('document.querySelector(\'[role="alert"]\')?.innerText'))?.includes('Reveal Tab in Sidebar') === true
  await invoke('settings.update', { shortcuts: {} })
  for (const [label, code, character, mods, accelerator] of [
    ['command', 'Slash', '?', { meta: true, shift: true }, 'CmdOrCtrl+Shift+/'],
    ['control', 'BracketLeft', '“', { control: true, alt: true }, 'Ctrl+Alt+[']
  ]) {
    await start()
    await key({ code, key: character, metaKey: !!mods.meta, ctrlKey: !!mods.control, altKey: !!mods.alt, shiftKey: !!mods.shift })
    await until(async () => await saved() === accelerator, label)
    checks[label + 'Menu'] = menu() === accelerator
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, label + '.png'), await require('./capture-view.cjs')(page))
    let used = false
    page.emit('before-input-event', { preventDefault: () => { used = true } }, { type: 'keyDown', code, key: character, ...mods })
    checks[label + 'Handled'] = used
    await until(() => view('overlay').executeJavaScript("document.activeElement.tagName === 'INPUT'"), 'Command Bar')
    await invoke('overlay.close')
    await wait(400)
    if (label === 'command') {
      checks.defaultHint = await run(cap + ".title.includes('Default ⌘T')")
      checks.customSearch = await search('command shift /') === '⇧⌘/' && await search('⌘T') === '⇧⌘/'
      await search('')
      checks.dismissMenu = await contextReset(false) && await saved() === accelerator
      checks.contextMenu = await contextReset(true)
    } else {
      await run(cap + `.parentElement.querySelector('button[title="Reset to default"]').click()`)
    }
    await until(async () => !await saved(), 'reset')
    checks[label + 'Reset'] = menu() === 'CmdOrCtrl+T'
  }
  return { checks, failed: Object.keys(checks).filter(name => !checks[name]) }
}
