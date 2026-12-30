// Test real field context menus without displaying a native menu, typing into the OS or using its clipboard.
const menuKey = require('./menu-key.cjs')

module.exports = async req => {
  const { app, BaseWindow, ipcMain, webContents, Menu } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Start with an empty profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async test => {
    for (let i = 0; i < 60; i++) {
      if (await test()) return true
      await wait(25)
    }
    return false
  }
  const id = await invoke('tab.new', { url: 'about:blank' })
  const page = webContents.fromId((await invoke('state.get')).tabs[id].webContentsId)
  const read = code => page.executeJavaScript(code)
  const checks = {}
  const popup = Menu.prototype.popup
  let menu, params, editing
  const record = function () { menu = this }
  const focusChanged = (event, value) => { if (event.sender === page) editing = value }
  const getMenu = (event, data) => { params = data }
  // Whether the browser acted on a key the page left alone. Text Undo and Redo go to the field instead.
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const sendAction = Menu.sendActionToFirstResponder
  let acted, textActions = 0
  Menu.sendActionToFirstResponder = () => { textActions++ }
  for (const [can, go] of [['canGoBack', 'goBack'], ['canGoForward', 'goForward']]) {
    page.navigationHistory[can] = () => true
    page.navigationHistory[go] = () => { acted = true }
  }
  const key = (code, options = {}) => {
    acted = false
    const before = textActions
    page.emit('before-input-event', { preventDefault: () => { throw Error('The page never got ' + code) } }, { type: 'keyDown', code, key: code, meta: true, ...options })
    menuKey(Menu, { ArrowLeft: 'CmdOrCtrl+Left', ArrowRight: 'CmdOrCtrl+Right', KeyZ: options.shift ? 'Shift+Cmd+Z' : 'Cmd+Z' }[code], win)
    return code === 'KeyZ' ? textActions === before : acted
  }
  const focus = async (name, script, expected) => {
    await read(script)
    await wait(80)
    checks[name] = editing === expected && (expected
      ? !key('ArrowLeft') && !key('ArrowRight') && !key('KeyZ') && !key('KeyZ', { shift: true })
      : key('ArrowLeft') && key('ArrowRight'))
  }
  const context = async id => {
    const pos = await read(`(() => {
      const input = document.getElementById('${id}')
      input.focus()
      input.select()
      const b = input.getBoundingClientRect()
      return { x: b.x + 21, y: b.y + 15 }
    })()`)
    params = menu = null
    for (const type of ['mousePressed', 'mouseReleased']) await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...pos, button: 'right', clickCount: 1 })
    if (!await until(() => !!menu && !!params)) throw Error('No context menu for ' + id)
  }
  const simulate = changes => page.emit('context-menu', {}, { ...params, ...changes })
  const find = label => menu.items.find(item => item.label === label)
  const action = () => menu.items.find(item => /^(Search |Go to )/.test(item.label))
  const html = `<!doctype html><meta charset="utf-8"><title>Editing tests</title>
    <style>input,div{display:block;margin:12px;padding:8px;width:330px}</style>
    <input type=password id=secret value="temporary">
    <input type=text id=plain spellcheck=false value="example.com">
    <input type=number id=amount value=12>
    <div tabindex=0 id=dynamic>Dynamic</div>
    <div tabindex=0 id=custom role=textbox>Custom</div>
    <div id=host></div>
    <div tabindex=0 id=target></div>
    <button id=ordinary>Button</button>
    <iframe id=other srcdoc='<input value="child">'></iframe>
    <script>
      const tree = document.querySelector('#host').attachShadow({ mode: 'closed' })
      tree.innerHTML = '<input value="draft"><button>Button</button>'
      document.querySelector('#target').editContext = new EditContext()
    </script>`
  page.session.protocol.handle('https', () => new Response(html, { headers: { 'Content-Type': 'text/html' } }))
  ipcMain.on('editing', focusChanged)
  page.on('context-menu', getMenu)
  try {
    Menu.prototype.popup = record
    if (Menu.prototype.popup !== record) throw Error('Cannot intercept the native menu')
    page.debugger.attach('1.3')
    await page.loadURL('https://editing.example/')
    await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    if (!await until(() => read('document.hasFocus()'))) throw Error('Focus emulation failed')
    await focus('text', 'plain.focus()', true)
    await focus('button', 'ordinary.focus()', false)
    await focus('beforeEditing', 'dynamic.focus()', false)
    await focus('enterEditing', 'dynamic.contentEditable = "true"', true)
    await focus('stopEditing', 'dynamic.contentEditable = "false"', false)
    await focus('textbox', 'custom.focus()', true)
    await focus('removeRole', 'custom.removeAttribute("role")', false)
    await focus('addSearchboxRole', 'custom.setAttribute("role", "searchbox")', true)
    await focus('closedButton', 'tree.querySelector("button").focus()', false)
    await focus('closedInput', 'tree.querySelector("input").focus()', true)
    await focus('leaveShadow', 'ordinary.focus()', false)
    await focus('editContext', 'target.focus()', true)
    await focus('removeFocus', 'target.remove()', false)
    checks.ime = !key('ArrowLeft', { isComposing: true }) && !key('ArrowRight', { isComposing: true })
    await context('secret')
    checks.private = params.formControlType === 'input-password' && !action() && !find('Speech') && !menu.items.some(i => i.label.startsWith('Look Up'))
    checks.passwordCommands = !find('Cut')?.enabled && !find('Copy')?.enabled && !!find('Paste')
    await context('amount')
    checks.number = !menu.items.some(i => i.label.startsWith('Emoji'))
    await context('plain')
    checks.common = !!find('Cut')?.enabled && !!find('Copy')?.enabled && !!find('Select All') && !!find('Paste and Match Style')
    checks.emoji = menu.items.some(i => i.label.startsWith('Emoji'))
    checks.addressLabel = !!find('Go to example.com')
    const address = action()
    simulate({ selectionText: 'A & B' })
    checks.escapedLabel = !!find('Search Google for “A && B”')
    const search = action()
    simulate({ selectionText: 'example.com', linkURL: 'https://example.com/' })
    checks.linkOnce = !action()
    for (const scheme of ['file', 'openarc', 'chrome', 'data']) {
      simulate({ selectionText: scheme + '://test.example/' })
      checks[scheme] = !action()
    }
    simulate({ selectionText: 'misspell', misspelledWord: 'mispel', dictionarySuggestions: ['misspell', 'misspelled'] })
    checks.spelling = !!find('misspell') && !!find('misspelled') && !!find('Add to Dictionary') && !find('Paste and Match Style') && !menu.items.some(i => i.label.startsWith('Emoji'))
    simulate({ selectionText: '', misspelledWord: 'mispel', dictionarySuggestions: [] })
    checks.noGuesses = find('No Guesses Found')?.enabled === false
    await read('plain.focus(); plain.select()')
    await page.insertText('日本語🌻')
    checks.insert = await until(() => read('plain.value === "日本語🌻"'))
    await context('plain')
    checks.undoEnabled = !!find('Undo')?.enabled
    find('Undo')?.click({}, null, {})
    checks.undo = await until(() => read('plain.value === "example.com"'))
    await context('plain')
    checks.redoEnabled = !!find('Redo')?.enabled
    find('Redo')?.click({}, null, {})
    checks.redo = await until(() => read('plain.value === "日本語🌻"'))
    await context('plain')
    const staleUndo = find('Undo')
    const child = 'document.getElementById("other").contentDocument.querySelector("input")'
    await read(`(() => {
      const input = ${child}
      input.focus()
      input.select()
      input.ownerDocument.execCommand('insertText', false, 'edited')
    })()`)
    checks.childFocused = await until(() => page.focusedFrame && page.focusedFrame !== page.mainFrame && read(child + '.value === "edited"'))
    staleUndo?.click({}, null, {})
    await wait(80)
    checks.noRedirect = !!staleUndo?.enabled && await read(child + '.value === "edited" && plain.value === "日本語🌻"')
    // Prove the focused frame really has an undoable edit.
    page.undo()
    checks.childUndo = await until(() => read(child + '.value === "child"'))
    const home = (await invoke('state.get')).tabs[id].spaceId
    await invoke('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'domain', value: 'www.google.com' }], destination: 'little' }
    ] } })
    const matching = async url => Object.values((await invoke('state.get')).tabs).filter(tab => tab.url === url)
    address?.click({}, null, {})
    checks.address = !!address && await until(async () => (await matching('https://example.com/')).length === 1)
    const query = 'https://www.google.com/search?q=A%20%26%20B'
    search?.click({}, null, {})
    await wait(150)
    checks.staleSearch = !!search && !(await matching(query)).length
    await invoke('tab.activate', { tabId: id })
    await context('plain')
    simulate({ selectionText: 'A & B' })
    action()?.click({}, null, {})
    checks.query = await until(async () => {
      const rows = await matching(query)
      return rows.length === 1 && rows[0].spaceId === home && !rows[0].windowScope
    })
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    Menu.prototype.popup = popup
    Menu.sendActionToFirstResponder = sendAction
    ipcMain.off('editing', focusChanged)
    page.off('context-menu', getMenu)
    if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    page.session.protocol.unhandle('https')
  }
}
