const waitForStartup = require('./wait-for-startup.cjs')

// Disposable profile only. Intercept the clipboard, native menus and edit commands before exercising UI.
module.exports = async (req, dir) => {
  const { app, webContents, clipboard, Menu, ShareMenu } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const find = value => webContents.getAllWebContents().find(w => w.getURL().includes(value))
  const shell = find('view=shell')
  const bar = find('view=overlay')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const command = id => act('command.run', { id })
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 120; i++) {
      const value = await test()
      if (value) return value
      await delay(30)
    }
    throw Error('Timeout waiting for ' + label)
  }
  if (Object.keys((await state()).tabs).length) throw Error('Requires a blank profile')
  await act('settings.update', { searchSuggestions: false })
  const blank = await act('tab.new', { url: 'about:blank' })
  const ses = webContents.fromId((await state()).tabs[blank].webContentsId).session
  const address = 'https://xn--bcher-kva.example/docs%2Fchapter)/?q=a%20b&x=%2B#/article'
  const suggestions = []
  const checks = {}
  const capture = async (wc, name) => {
    const attached = wc.debugger.isAttached()
    if (!attached) wc.debugger.attach('1.3')
    try {
      const frame = await wc.debugger.sendCommand('Page.captureScreenshot')
      req('node:fs').writeFileSync(dir + '/' + name + '.png', frame.data, 'base64')
    } finally {
      if (!attached) wc.debugger.detach()
    }
  }
  const writes = []
  const edits = []
  const shares = []
  const restore = []
  let menu
  const stub = (obj, key, fn) => {
    const old = obj[key]
    obj[key] = fn
    if (obj[key] !== fn) throw Error('Cannot intercept ' + key)
    // A timed-out quote read can still complete as this disposable process exits.
    if (obj !== clipboard) restore.push(() => { obj[key] = old })
  }
  const item = label => menu?.items.find(i => i.label === label)
  const contents = async id => webContents.fromId((await state()).tabs[id].webContentsId)
  const pageHtml = '<!doctype html><meta charset="utf-8"><title>Fixture</title><p id="sample">quote-é &amp; hello</p><input type=password value="sensitive">'
  ses.protocol.handle('https', request => {
    if (new URL(request.url).hostname === 'suggestqueries.google.com') {
      suggestions.push(request.url)
      return Response.json(['ordinary', ['ordinary search']])
    }
    return new Response(pageHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  })
  try {
    stub(clipboard, 'writeText', async value => { writes.push(value) })
    stub(Menu.prototype, 'popup', function (options) {
      menu = this
      options?.callback?.()
    })
    stub(ShareMenu.prototype, 'popup', options => { shares.push([options.x, options.y]) })
    for (const name of ['copy', 'paste', 'cut', 'pasteAndMatchStyle']) stub(bar, name, () => edits.push(name))
    const source = await act('tab.new', { url: address })
    const page = await contents(source)
    await waitForStartup(address, async () => page.getURL() === address && !page.isLoading() && (await state()).tabs[source]?.title === 'Fixture')
    checks.address = page.getURL() === address
    await act('tab.rename', { tabId: source, title: 'A\\[B]* <img>' })
    await command('tab.copyMarkdown')
    checks.markdown = writes.at(-1) === '[A\\\\\\[B\\]\\* \\<img\\>](' + address.replace(')', '\\)') + ')'
    await command('tab.copyUrl')
    checks.plain = writes.at(-1) === address
    const toast = await until(() => find('hud=toast'), 'toast view')
    const hud = code => toast.executeJavaScript(code)
    const shareButton = 'document.querySelector("button[aria-label=Share]")'
    await until(() => hud('!!' + shareButton), 'share button')
    await hud('window.last = null; window.off = window.openarc.on("toast", e => {window.last = e});true')
    await page.executeJavaScript('window.getSelection = () => "page override"; const s=document.getSelection();s.selectAllChildren(document.querySelector("#sample"));true')
    const n = writes.length
    await command('tab.copyQuote')
    await until(() => writes.length > n, 'selected quote')
    checks.quote = writes.at(-1) === address + ':~:text=quote%2D%C3%A9%20%26%20hello'
    await page.executeJavaScript('document.getSelection().removeAllRanges();true')
    await command('tab.copyQuote')
    await delay(120)
    checks.empty = writes.length === n + 1
    await page.executeJavaScript('document.querySelector("input").select();true')
    await command('tab.copyQuote')
    await delay(120)
    checks.privateEntry = writes.length === n + 1

    const context = params => {
      menu = null
      page.emit('context-menu', {}, { pageURL: address, mediaType: 'none', linkURL: '', selectionText: '', editFlags: {}, mediaFlags: {}, x: 10, y: 10, ...params })
      if (!menu) throw Error('Missing page context menu')
    }
    context({ linkURL: 'mailto:docs%40example.test?body=private', linkText: 'Email docs' })
    item('Copy Email Address')?.click()
    checks.email = writes.at(-1) === 'docs@example.test'
    checks.mailto = !menu.items.some(i => /^(Open Link|Peek Link|Save Link)/.test(i.label))
    item('Copy Link Text')?.click()
    checks.linkText = writes.at(-1) === 'Email docs'
    context({ linkURL: 'tel:+15550000' })
    checks.phone = !!item('Copy Link Address') && !menu.items.some(i => /^(Open Link|Peek Link|Save Link)/.test(i.label))
    context({ selectionText: 'a,b-c', pageURL: address + ':~:text=old&more=yes' })
    item('Copy Link to Highlight').click()
    checks.route = writes.at(-1) === address + ':~:more=yes&text=a%2Cb%2Dc'
    context({ linkURL: address })
    item('Copy Link Address').click()
    checks.encoded = writes.at(-1) === address
    checks.webLinks = !!item('Open Link in New Tab') && !!item('Save Link As…')

    const active = await act('tab.new', { url: 'https://other.example/' })
    await until(async () => (await state()).tabs[active].title === 'Fixture', 'foreground page')
    menu = null
    await act('tab.menu', { tabId: source })
    item('Copy Link').click()
    checks.background = writes.at(-1) === address
    const first = await until(() => hud('window.last?.shareId'), 'copied URL request')
    await page.loadURL('https://other.example/changed')
    await until(() => hud('!!' + shareButton), 'background share button')
    await delay(430)
    await capture(toast, 'background-copy')
    const anchor = { x: 2, y: 5, width: 0, height: 0 }
    await act('toast.share', { shareId: first, anchor })
    checks.caller = shares.length === 0
    await hud(shareButton + '.click()')
    await until(() => shares.length === 1, 'native share callback')
    checks.anchored = shares[0].every(Number.isFinite) && shares[0][0] > anchor.x
    await command('tab.copyUrl')
    await until(() => hud('!!window.last.shareId && window.last.shareId !== ' + JSON.stringify(first)), 'replaced copy')
    await invoke(toast, 'toast.share', { shareId: first, anchor })
    checks.stale = shares.length === 1
    await hud('window.off();true')

    const read = code => bar.executeJavaScript(code)
    const open = async query => {
      await act('overlay.open', { kind: 'commandBar', mode: 'new', query })
      await until(() => read('document.activeElement?.matches("input") && document.activeElement.value === ' + JSON.stringify(query)), 'bar focus')
      await delay(180)
    }
    const right = async () => {
      menu = null
      const point = await read('(() => { const b = document.activeElement.getBoundingClientRect(); return { x: b.x + 8, y: b.y + b.height / 2 } })()')
      for (const type of ['mousePressed', 'mouseReleased']) await bar.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'right', clickCount: 1 })
      await until(() => menu, 'command field menu')
    }
    bar.debugger.attach('1.3')
    await bar.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await open('')
    await right()
    checks.emptyField = item('Copy')?.enabled === false && item('Cut')?.enabled === false
    checks.editLabels = menu.items.slice(0, 4).map(i => i.label).join() === 'Cut,Copy,Paste,Paste and Match Style'
    await bar.insertText('text to edit')
    await read('document.activeElement.select();true')
    await right()
    checks.selection = !!(item('Copy')?.enabled && item('Cut')?.enabled)
    await capture(bar, 'command-selection')
    // Exercise callbacks with known capabilities regardless of the state of the system clipboard.
    bar.emit('context-menu', {}, { isEditable: true, editFlags: { canCopy: true, canCut: true, canPaste: true } })
    for (const label of ['Cut', 'Copy', 'Paste', 'Paste and Match Style']) item(label).click()
    checks.routing = edits.join() === 'cut,copy,paste,pasteAndMatchStyle'
    const old = item('Paste')
    await act('overlay.close')
    await open('another')
    old.click()
    checks.reopened = edits.length === 4
    menu = null
    bar.emit('context-menu', {}, { isEditable: false })
    checks.outside = menu === null
    await read('window.field = document.activeElement; field.value = "test\\ud835\\ud83c\\udf0d"; field.dispatchEvent(new InputEvent("input", { inputType:"insertFromPaste", bubbles:true })); true')
    await delay(250)
    checks.pasteSurrogate = await read('document.activeElement === field && field.isConnected && document.querySelectorAll("[data-cmd-index]").length > 0')
    const results = await act('search.query', { text: 'test\ud835🌍', limit: 5 })
    checks.searchUnicode = results[0]?.kind === 'search' && new URL(results[0].url).searchParams.get('q') === 'test\ufffd🌍'
    await act('overlay.close')
    const query = async text => (await act('search.query', { text, limit: 5 }))[0]
    for (const dot of ['。', '．', '｡']) {
      const result = await query('测试' + dot + '中国/path。with spaces')
      checks['domain' + dot] = result.kind === 'url' && new URL(result.url).href === 'https://xn--0zwm56d.xn--fiqs8s/path%E3%80%82with%20spaces'
    }
    checks.mixedLoopback = (await query('[::ffff:127.0.0.1]:8080/docs')).url === 'http://[::ffff:127.0.0.1]:8080/docs'
    checks.siteOperator = (await query('site:docs.example test')).kind === 'search'
    await act('settings.update', { searchEngine: 'google', searchSuggestions: true })
    const privateInput = ['file:///tmp/a file', './file', '../dir', '~/Documents/test', '/tmp/notes', 'copy "~/secret"', 'notes file:///tmp/file', 'notes user@example.test', '[::ffff:127.0.0.1]:8080']
    for (const text of privateInput) await act('search.suggest', { text })
    checks.suggestionPrivacy = suggestions.length === 0
    await act('search.suggest', { text: 'ordinary' })
    checks.suggestionControl = suggestions.length === 1
    await act('settings.update', { searchSuggestions: false })

    const fs = req('node:fs')
    const { join, basename } = req('node:path')
    const { pathToFileURL } = req('node:url')
    const home = app.getPath('home')
    if (fs.realpathSync(home) !== fs.realpathSync(join(app.getPath('userData'), 'home'))) throw Error('Requires the isolated home in bg-instance')
    const local = fs.mkdtempSync(join(home, 'Local folder-'))
    const folder = basename(local)
    const write = (path, title) => fs.writeFileSync(path, '<!doctype html><title>' + title + '</title>', { flag: 'wx' })
    const parent = join(local, 'first page.html')
    const next = join(local, '100% #?.html')
    write(parent, 'Local first')
    write(next, 'Local second')
    const literal = pathToFileURL(parent).href
    checks.fileUrl = (await query(literal.replaceAll('%20', ' '))).url === literal
    checks.filePath = (await query(next)).url === pathToFileURL(next).href
    const submit = async (text, title) => {
      await open(text)
      await read('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true }))')
      return until(async () => Object.values((await state()).tabs).find(t => t.title === title), 'submitted address ' + title)
    }
    const original = await submit('~/' + folder + '/first page.html', 'Local first')
    checks.homeFile = original.url === literal
    await invoke(shell, 'tab.navigate', { tabId: original.id, input: './100% #?.html' })
    const second = await until(async () => {
      const tab = (await state()).tabs[original.id]
      return tab?.title === 'Local second' && tab
    }, 'relative file')
    checks.relativeFile = second.url === pathToFileURL(next).href
    checks.parentFile = (await submit('../' + folder + '/first page.html', 'Local first')).url === literal
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (bar.debugger.isAttached()) bar.debugger.detach()
    for (const reset of restore.reverse()) reset()
    ses.protocol.unhandle('https')
  }
}
