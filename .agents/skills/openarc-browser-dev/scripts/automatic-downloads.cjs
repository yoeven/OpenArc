const waitForStartup = require('./wait-for-startup.cjs')

// Disposable bg-instance only. Real loopback downloads in the isolated profile, mocked sheet and Dock.
module.exports = async (req, output) => {
  const { app, BaseWindow, webContents, dialog } = req('electron')
  const fs = req('node:fs')
  const path = req('node:path')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
      !process.env.OA_TEST_WINDOW || !Array.isArray(globalThis.__prompts)) throw Error('Requires a patched bg-instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (wc = shell) => invoke(wc, 'state.get')
  if (Object.keys((await state()).tabs).length || !shell.isAudioMuted()) throw Error('Fresh muted test profile required')
  const root = fs.realpathSync(app.getPath('userData'))
  if (root !== fs.realpathSync(app.commandLine.getSwitchValue('user-data-dir'))) throw Error('Profile mismatch')
  const dir = fs.mkdtempSync(path.join(root, 'automatic-downloads-'))
  await invoke(shell, 'settings.update', { downloadPath: dir, askWhereToSave: false })
  const { settings } = await state()
  if (settings.downloadPath !== dir || settings.askWhereToSave) throw Error('Downloads not isolated')

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let n = 0; n < 100; n++) {
      const value = await test()
      if (value) return value
      await wait(40)
    }
    throw Error('Timeout waiting for ' + label)
  }
  const requests = []
  const serve = (q, r) => {
    if (q.url === '/' || q.url === '/child') return r.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
      <title>Automatic downloads</title><button style="width:200px;height:70px" onclick="batch.forEach(download)">Download</button>
      <script>
        function download(name) {
          const a = document.createElement('a')
          a.download = name + '.txt'
          a.href = name === 'data' ? 'data:text/plain,data' : name === 'blob' ? URL.createObjectURL(new Blob(['blob'])) : '/' + name
          a.click()
        }
      </script>`)
    if (q.url === '/favicon.ico') return r.writeHead(204).end()
    requests.push(q.method + ' ' + q.url)
    if (q.url === '/redirect') return r.writeHead(302, { Location: other + '/redirected' }).end()
    r.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + q.url.slice(1) + '.txt"' })
    r.end(q.url)
  }
  const server = () => req('node:http').createServer(serve)
  const first = server(), second = server()
  const listen = s => new Promise(resolve => s.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + s.address().port)))
  const base = await listen(first), other = await listen(second)
  const checks = {}, prompts = [], transfers = []
  const permission = 'automaticDownloads'
  const observed = new Set()
  const record = (e, item) => transfers.push({ blocked: !!e.defaultPrevented, origin: item.getInitiatorOrigin(), name: item.getFilename() })
  const open = async (owner = shell, url = base + '/') => {
    const id = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), 'tab')
    const loaded = () => !wc.isLoading() && wc.getURL() === url && wc.getTitle() === 'Automatic downloads'
    if (observed.has(wc.session)) await until(loaded, 'loaded page')
    else {
      await waitForStartup(url, loaded)
      observed.add(wc.session)
      wc.session.on('will-download', record)
    }
    const run = js => wc.executeJavaScript(js)
    const rule = async () => (await invoke(owner, 'site.permissions', { tabId: id })).find(p => p.permission === permission)
    const set = setting => invoke(owner, 'site.setPermission', { tabId: id, permission, setting })
    return { id, wc, run, rule, set }
  }
  const transfer = async (count, start) => {
    const offset = transfers.length
    await start()
    await until(() => transfers.length >= offset + count, count + ' transfers')
    return transfers.slice(offset)
  }
  let focus = true, answer = 1, during = null, page
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const original = { dialog: dialog.showMessageBoxSync, focused: win.isFocused, dock: app.dock?.downloadFinished }
  win.isFocused = () => focus
  dialog.showMessageBoxSync = (owner, options) => {
    prompts.push({ owner: owner === win, ...options })
    during?.()
    return answer
  }
  if (app.dock) app.dock.downloadFinished = () => {}
  try {
    page = await open()
    page.wc.debugger.attach('1.3')
    const click = (...names) => transfer(names.length, async () => {
      await page.run('window.batch = ' + JSON.stringify(names))
      for (const type of ['mousePressed', 'mouseReleased']) await page.wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 40, y: 37, button: 'left', clickCount: 1 })
    })
    const download = (name, target = page) => transfer(1, () => target.run('download(' + JSON.stringify(name) + ')')).then(items => items[0])
    const initial = await click('one', 'two', 'three')
    checks.onePerClick = !initial[0].blocked && initial.slice(1).every(item => item.blocked) && prompts.length === 1
    checks.sheet = prompts[0]?.owner && prompts[0].message.includes(base) && prompts[0].buttons[prompts[0].defaultId] === 'Cancel' && prompts[0].cancelId === prompts[0].defaultId
    await page.run("history.replaceState(null, '', '#same')")
    await page.wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 30, y: 30, deltaX: 0, deltaY: 20 })
    checks.dismissed = (await download('script')).blocked && prompts.length === 1 && !await page.rule()
    checks.nextGesture = !(await click('next'))[0].blocked
    answer = 0
    const [posted] = await transfer(1, () => page.run("const form = document.createElement('form'); form.method = 'POST'; form.action = '/post'; document.body.append(form); form.submit()"))
    checks.post = !posted.blocked && requests.filter(row => row === 'POST /post').length === 1 && (await page.rule())?.setting === 'allow'
    checks.granted = !(await download('data')).blocked && !(await download('blob')).blocked && prompts.length === 2
    // Blink drops the eleventh download in a one-second burst before will-download.
    // Keep the multi-file gestures intact while separating the next policy case.
    await wait(1100)
    await page.set('ask')
    await click('preRedirect')
    answer = 2
    const redirected = await download('redirect')
    checks.redirect = redirected.blocked && redirected.origin === base && prompts.at(-1)?.message.includes(base) && (await page.rule())?.setting === 'block'
    const blocked = await click('four', 'five')
    checks.blocked = !blocked[0].blocked && blocked[1].blocked && prompts.length === 3
    const [typed] = await transfer(1, () => page.wc.loadURL(base + '/typed').catch(() => {}))
    checks.typed = !typed.blocked && !typed.origin
    await page.set('ask')
    await invoke(shell, 'settings.update', { blockedPermissions: [...settings.blockedPermissions, permission] })
    const byDefault = await click('defaultFirst', 'defaultSecond')
    checks.byDefault = !byDefault[0].blocked && byDefault[1].blocked && (await page.rule())?.inherited && prompts.length === 3
    await invoke(shell, 'settings.update', { blockedPermissions: settings.blockedPermissions })
    await click('beforeFocus')
    focus = false
    // A dropped file has no row. The user hears about it once, back on the page.
    const site = origin => new URL(origin).host
    const hud = await until(() => webContents.getAllWebContents().find(w => w.getURL().includes('hud=toast')), 'toast view')
    const notices = []
    const send = hud.send
    hud.send = (channel, ...args) => {
      if (channel === 'toast' && args[0]?.message.startsWith('Blocked')) notices.push(args[0].message)
      return send.call(hud, channel, ...args)
    }
    checks.unlisted = !await page.rule()
    checks.unfocused = (await download('inactive')).blocked && (await download('inactiveToo')).blocked && prompts.length === 3
    await wait(200)
    checks.noticeWaits = !notices.length
    focus = true
    win.emit('focus')
    await until(() => notices.length, 'blocked download notice').catch(() => {})
    win.emit('focus')
    await wait(200)
    checks.notice = notices.length === 1 && notices[0] === `Blocked downloads from ${site(base)}. Allow them in Site Controls.`
    if (checks.notice) {
      hud.debugger.attach()
      const { data } = await hud.debugger.sendCommand('Page.captureScreenshot').finally(() => hud.debugger.detach())
      fs.writeFileSync(path.join(output, 'notice.png'), data, 'base64')
      checks.noticeFits = await hud.executeJavaScript("[...document.querySelectorAll('[role=status] *')].every(el => el.scrollWidth <= el.clientWidth || getComputedStyle(el).display === 'inline')")
    }
    // The notice names a control that exists. It asks until the user allows it.
    checks.listed = (await page.rule())?.setting === 'ask'
    const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
    const row = "[...document.querySelectorAll('button')].find(b => b.innerText.startsWith('Automatic Downloads'))"
    await invoke(shell, 'overlay.open', { kind: 'siteControls', tabId: page.id, anchor: { x: 195, y: 51, width: 22, height: 36 } })
    checks.control = await until(() => overlay.executeJavaScript(row + "?.innerText.includes('Ask')"), 'Site Controls row').catch(() => false)
    if (checks.control) {
      await overlay.executeJavaScript(row + '.click()')
      checks.control = await until(async () => (await page.rule())?.setting === 'allow', 'allowed in Site Controls').catch(() => false)
      await page.set('ask')
    }
    await invoke(shell, 'overlay.close', {})
    answer = 0
    const events = ['did-start-navigation', 'render-process-gone']
    const listeners = () => events.map(name => page.wc.listenerCount(name)).join()
    const before = listeners()
    during = () => { focus = false }
    checks.focusChanged = (await download('changed')).blocked && prompts.length === 4 && (await page.rule())?.setting !== 'allow'
    focus = true
    during = null
    checks.noListeners = listeners() === before
    // The next two transfers start a separate embedded-origin policy case.
    await wait(1100)
    await click('preChild')
    await page.run(`new Promise((resolve, reject) => {
      const child = document.createElement('iframe')
      child.onload = () => resolve(true)
      child.onerror = () => reject(Error('Embedded download fixture did not load'))
      child.src = '${other}/child'
      document.body.append(child)
    })`)
    const child = await until(() => page.wc.mainFrame.frames.find(f => f.url === other + '/child'), 'child')
    const [nested] = await transfer(1, () => child.executeJavaScript("download('inside')"))
    checks.embedded = !nested.blocked && nested.origin === other && prompts.at(-1)?.message.includes(other) && (await page.rule())?.setting !== 'allow'
    await click('preBackground')
    const frameSite = await open(shell, other + '/')
    checks.origin = (await frameSite.rule())?.setting === 'allow'
    checks.background = (await download('background')).blocked
    await wait(200)
    const early = notices.length
    await invoke(shell, 'tab.activate', { tabId: page.id })
    await until(() => notices.length > early, 'notice after selecting the tab').catch(() => {})
    checks.backgroundNotice = early === 1 && notices.length === 2
    delete hud.send
    // An embedded site is named in the notice too. Its origin is allowed in Site settings, not in the page's Site Controls.
    const settingsId = await invoke(shell, 'tab.new', { url: 'openarc://browser-settings/privacy/content/automaticDownloads' })
    const prefs = await until(async () => webContents.fromId((await state()).tabs[settingsId]?.webContentsId ?? -1), 'settings page')
    const add = "[...document.querySelectorAll('button')].filter(b => b.innerText.trim() === 'Add')"
    checks.settingsAdd = await until(() => prefs.executeJavaScript(add + '.length === 2'), 'Add buttons').catch(() => false)
    if (checks.settingsAdd) {
      await prefs.executeJavaScript(add + '[1].click()')
      await until(() => prefs.executeJavaScript('!!document.querySelector("dialog[open] input")'), 'Add a site')
      await prefs.insertText('https://files.example')
      await prefs.executeJavaScript(add + '.at(-1).click()')
      checks.settingsAdd = await until(async () => (await invoke(prefs, 'browser.permissions')).some(p => p.origin === 'https://files.example' && p.permission === permission && p.setting === 'allow'), 'saved site').catch(() => false)
      fs.writeFileSync(path.join(output, 'settings.png'), await require('./capture-view.cjs')(prefs))
    }
    await page.set('allow')
    const regular = await open()
    checks.shared = (await regular.rule())?.setting === 'allow'
    const existing = new Set(webContents.getAllWebContents())
    await invoke(shell, 'command.run', { id: 'window.incognito' })
    const inc = await until(() => webContents.getAllWebContents().find(w => !existing.has(w) && w.getURL().includes('view=shell')), 'private window')
    await until(() => !inc.isLoading() && inc.executeJavaScript('!!window.openarc'), 'private shell')
    const privateTab = await open(inc)
    checks.privateStartsFresh = !privateTab.wc.session.isPersistent() && !await privateTab.rule()
    await privateTab.set('block')
    checks.private = !(await download('privateOne', privateTab)).blocked && (await download('privateTwo', privateTab)).blocked && (await regular.rule())?.setting === 'allow'
    await until(() => fs.existsSync(path.join(dir, 'privateOne.txt')), 'completed test downloads')
    const files = fs.readdirSync(dir)
    const blockedFiles = transfers.filter(item => item.blocked).map(item => item.name)
    checks.noBlockedFiles = blockedFiles.length > 0 && !files.some(file => blockedFiles.includes(file))
    checks.noBlockedHistory = !(await state()).downloads.some(file => blockedFiles.includes(file.filename))
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]), transfers: transfers.length, prompts: prompts.length }
  } catch (error) {
    throw Error('After ' + transfers.length + ' transfers (' + (transfers.at(-1)?.name ?? 'none') + '): ' + (error?.stack ?? error))
  } finally {
    if (page?.wc.debugger.isAttached()) page.wc.debugger.detach()
    for (const ses of observed) ses.off('will-download', record)
    win.isFocused = original.focused
    dialog.showMessageBoxSync = original.dialog
    if (app.dock) app.dock.downloadFinished = original.dock
    first.close()
    second.close()
  }
}
