// Synthetic Electron events. The callback records answers without opening a native dialog or a protected path.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires isolated development instance')
  const get = (view, id) => webContents.getAllWebContents().find(wc => {
    const query = URL.parse(wc.getURL())?.searchParams
    return query?.get('view') === view && (!id || query.get('windowId') === String(id))
  })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 100; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const shell = get('shell')
  const invoke = (...args) => action(shell, ...args)
  const overlay = get('overlay')
  const initial = await invoke('state.get')
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires an empty profile')
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Files</title><style>body{height:5000px}</style><body>Local file selection</body>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  const responses = []
  const event = 'file-system-access-restricted'
  const open = async owner => {
    const tabId = await action(owner, 'tab.new', { url: base + '/local' })
    const page = webContents.fromId((await action(owner, 'state.get')).tabs[tabId].webContentsId)
    await until(() => page.getTitle() === 'Files' && !page.isLoading(), 'local tab')
    await wait(350)
    return { page, tabId }
  }
  const emit = (page, overrides = {}) => {
    const replies = []
    responses.push(replies)
    page.session.emit(event, {}, {
      origin: base + '/', path: '/synthetic-private-path/hidden', frame: page.mainFrame,
      webContents: page, isDirectory: false, ...overrides
    }, value => replies.push(value))
    return replies
  }
  const details = async (view, kind) => {
    const label = 'Choose a different ' + kind
    await until(() => view.executeJavaScript('document.body.innerText.includes(' + JSON.stringify(label) + ')'), label)
    await wait(230)
    const result = await view.executeJavaScript(`(() => {
      const card = document.querySelector('[role=dialog]:not([inert])')
      if (!card) return null
      const buttons = [...card.querySelectorAll('button')]
      return { text: card.innerText, clickable: buttons.every(b => {
        const r = b.getBoundingClientRect()
        return !b.disabled && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) && b.scrollWidth <= b.clientWidth
      }) }
    })()`)
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'restricted-' + kind + '.png'), await require('./capture-view.cjs')(view))
    return result?.clickable && result.text.includes('127.0.0.1:') && result.text.includes('Cancel') &&
      !result.text.includes('Allow') && !/synthetic-private-path|hidden/.test(result.text)
  }
  const press = (view, label) => view.executeJavaScript(`[...document.querySelectorAll('button')].find(b => b.innerText === ${JSON.stringify(label)}).click()`)
  const settled = async (answers, expected) => {
    await until(() => answers.length, 'answer to file picker')
    await wait(240)
    return answers.length === 1 && answers[0] === expected
  }
  try {
    const { page, tabId } = await open(shell)
    checks.listener = page.session.listenerCount(event) === 1
    if (!checks.listener) throw Error('No single restricted path responder registered')
    overlay.setBackgroundThrottling(false)
    overlay.debugger.attach('1.3')
    const file = emit(page)
    checks.file = await details(overlay, 'file')
    await overlay.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 550, y: 325, deltaY: 140, deltaX: 0 })
    await wait(250)
    checks.modalWheel = await page.executeJavaScript('scrollY === 0')
    await press(overlay, 'Cancel')
    checks.cancel = await settled(file, 'deny')
    const folder = emit(page, { isDirectory: true })
    checks.folder = await details(overlay, 'folder')
    await press(overlay, 'Choose a different folder')
    checks.retry = await settled(folder, 'tryAgain')
    const escape = emit(page)
    await details(overlay, 'file')
    for (const type of ['rawKeyDown', 'keyUp']) await overlay.debugger.sendCommand('Input.dispatchKeyEvent', { type, code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27 })
    checks.escape = await settled(escape, 'deny')
    const stale = emit(page)
    await details(overlay, 'file')
    await page.loadURL(base + '/second')
    checks.navigation = await settled(stale, 'deny')
    const block = setting => invoke('site.setPermission', { tabId, permission: 'fileSystem', setting })
    await overlay.executeJavaScript('window.openarc.on("overlay", state => { window.fileRequest = state?.permission?.requestId ?? null }); true')
    const pending = emit(page)
    await details(overlay, 'file')
    const requestId = await until(() => overlay.executeJavaScript('window.fileRequest'), 'file request ID')
    await block('block')
    checks.blockDuringPrompt = await settled(pending, 'deny')
    await until(() => overlay.executeJavaScript('window.fileRequest === null'), 'blocked file prompt dismissed')
    checks.blockBeforePrompt = await settled(emit(page), 'deny')
    await block('ask')
    const freshRequest = emit(page)
    await details(overlay, 'file')
    const freshId = await until(() => overlay.executeJavaScript('window.fileRequest'), 'replacement file request')
    await action(overlay, 'permission.respond', { requestId, allow: true, remember: false })
    checks.staleRetry = freshId !== requestId && pending.length === 1 && !freshRequest.length && await overlay.executeJavaScript('window.fileRequest') === freshId
    await press(overlay, 'Cancel')
    checks.replacementCancel = await settled(freshRequest, 'deny')
    checks.noSaving = !(await invoke('site.permissions', { tabId })).some(row => row.permission === 'fileSystem' && row.setting !== 'ask')
    checks.noFrame = await settled(emit(page, { frame: null }), 'deny')
    checks.noContents = await settled(emit(page, { webContents: null }), 'deny')
    checks.wrongOrigin = await settled(emit(page, { origin: 'https://unrelated.invalid' }), 'deny')
    const second = await open(shell)
    checks.inactivePage = await settled(emit(page), 'deny')
    const known = new Set(BaseWindow.getAllWindows())
    await invoke('command.run', { id: 'window.incognito' })
    const incognito = await until(() => BaseWindow.getAllWindows().find(w => !known.has(w) && w.isVisible()), 'private window')
    const owner = await until(() => get('shell', incognito.id), 'private shell')
    await until(() => owner.executeJavaScript('!!window.openarc?.invoke'), 'private shell bridge')
    const fresh = await open(owner)
    const session = fresh.page.session
    checks.privateSession = session !== second.page.session && !session.isPersistent()
    const answer = emit(fresh.page)
    checks.privateCard = await details(get('overlay', incognito.id), 'file')
    await action(owner, 'tab.close', { tabId: fresh.tabId })
    checks.privateClosed = await settled(answer, 'deny')
    await until(() => incognito.isDestroyed(), 'private cleanup')
    checks.listenerRemoved = session.listenerCount(event) === 0
    checks.once = responses.every(list => list.length === 1 && !list.includes('allow'))
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (!overlay.isDestroyed() && overlay.debugger.isAttached()) overlay.debugger.detach()
    server.close()
  }
}
