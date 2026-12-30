// Fresh isolated instance only. All content and the temporary extension are served or loaded locally.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'use-mock-keychain', 'oa-isolated-test'].every(k => app.commandLine.hasSwitch(k))) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (owner = shell) => invoke(owner, 'state.get')
  const initial = await state()
  if (!shell.isAudioMuted() || Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Start with a fresh muted profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 150; i++) {
      const value = await test()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const open = async (url, owner = shell) => {
    const id = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), url)
    wc.setBackgroundThrottling(false)
    await until(() => !wc.isLoading() && wc.getURL().startsWith(url), url)
    return { id, wc }
  }
  const privateShell = async () => {
    const { shell: owner } = await require('./open-test-window.cjs')(req, 'incognito', () => invoke(shell, 'command.run', { id: 'window.incognito' }))
    return owner
  }
  const fs = req('node:fs')
  const checks = {}
  const pixel = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22/%3E'
  const markup = () => '<script>document.documentElement.dataset.inline="yes"</script><script src="' + other + '/script"></script><body style="display:none"><img src="' + other + '/image"><img src="' + pixel + '">'
  const server = () => req('node:http').createServer((q, r) => {
    r.setHeader('Cache-Control', 'no-store')
    if (q.url.startsWith('/image')) return r.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
    if (q.url.startsWith('/script')) return r.writeHead(200, { 'Content-Type': 'text/javascript' }).end('document.documentElement.dataset.external="yes"')
    if (q.url.startsWith('/redirect')) return r.writeHead(302, { Location: base + '/main' }).end()
    if (q.url === '/worker.js') {
      const offline = JSON.stringify(markup() + '<p id="offline">Worker</p></body>')
      return r.writeHead(200, { 'Content-Type': 'text/javascript' }).end("self.addEventListener('fetch',event=>{ if(event.request.mode==='navigate') event.respondWith(new Response(" + offline + ",{headers:{'Content-Type':'text/html','Content-Security-Policy':\"style-src 'none'\"}})) })")
    }
    const csp = ["style-src 'none'", q.url.startsWith('/strict') ? "script-src 'none'" : "object-src 'none'"]
    r.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': csp })
    r.end(markup() + (q.url.startsWith('/child') ? '' : '<iframe src="' + other + '/child"></iframe>') + '</body>')
  })
  const one = server()
  const two = server()
  const listen = s => new Promise(resolve => s.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + s.address().port)))
  const [base, other] = await Promise.all([listen(one), listen(two)])
  const read = wc => Promise.all(wc.mainFrame.framesInSubtree.map(frame => frame.executeJavaScript('({inline:!!document.documentElement.dataset.inline,external:!!document.documentElement.dataset.external,images:[...document.images].map(i=>i.naturalWidth),style:getComputedStyle(document.body).display,offline:!!document.getElementById("offline")})')))
  const matches = (frame, scripts, images) => frame.style === 'block' && frame.inline === scripts && frame.external === scripts && frame.images.length === 2 && frame.images.every(width => width === Number(images))
  let version = 0
  const verify = async (name, wc, url, scripts, images, offline = false) => {
    await wc.loadURL(url + '?case=' + ++version)
    const frames = await read(wc)
    checks[name] = frames.length === (offline ? 1 : 2) && frames.every(f => f.offline === offline && matches(f, scripts, images))
  }
  try {
    const tab = await open(base + '/initial')
    const original = tab.wc
    const site = base + '/main'
    const foreign = other + '/main'
    const offline = base + '/offline/first-script'
    const inspect = async permission => (await invoke(shell, 'site.permissions', { tabId: tab.id })).find(p => p.permission === permission)
    const grant = (owner, permission, setting, origin = base) => invoke(owner, 'browser.setPermission', { origin, permission, setting })
    const setDefault = (owner, key, blocked) => invoke(owner, 'browser.setContentDefault', { key, blocked })
    await verify('initialAllow', original, site, true, true)
    checks.quietDefaults = !(await inspect('javascript')) && !(await inspect('images'))
    const ready = original.executeJavaScript("navigator.serviceWorker.register('/worker.js',{scope:'/offline/'}).then(reg=>{window.fixtureWorker=reg})")
    await ready
    await until(() => original.executeJavaScript("window.fixtureWorker.active?.state === 'activated'"), 'worker fixture')
    await verify('offlineBaseline', original, offline, true, true, true)
    const path = 'openarc://browser-settings/privacy/content/'
    const prefs = (await open(path + 'javascript')).wc
    const run = expr => prefs.executeJavaScript(expr)
    const radios = 'document.querySelectorAll("[role=radio]")'
    const waitForPage = label => until(() => run(radios + '.length===2 && document.body.innerText.includes(' + JSON.stringify(label) + ')'), label)
    await waitForPage('Sites can use JavaScript')
    const reject = ['https://*.invalid', 'https://user@example.invalid', base + '/path', base + '?a', 'openarc://browser-settings', 'null']
    for (const origin of reject) await grant(prefs, 'javascript', 'block', origin)
    checks.exactOrigins = !(await invoke(prefs, 'browser.permissions')).some(p => p.permission === 'javascript')
    await run('[...document.querySelectorAll("button")].find(b=>b.innerText.trim()==="Add").click()')
    await until(() => run('!!document.querySelector("dialog[open] input")'), 'Add a site')
    await prefs.insertText(base + '/path')
    checks.rejectPath = await run('[...document.querySelectorAll("dialog button")].at(-1).disabled')
    await run('document.querySelector("dialog input").select()')
    await prefs.insertText(base)
    await run('[...document.querySelectorAll("dialog button")].find(b=>b.innerText.trim()==="Add").click()')
    await until(() => run('!document.querySelector("dialog[open]") && document.body.innerText.includes(' + JSON.stringify(base) + ')'), 'saved exception')
    checks.addException = (await inspect('javascript'))?.setting === 'block'
    if (dir) fs.writeFileSync(dir + '/javascript.png', await require('./capture-view.cjs')(prefs))
    await verify('javascriptOnly', original, site, false, true)
    await verify('differentPort', original, foreign, true, true)
    await verify('redirect', original, other + '/redirect', false, true)
    await grant(prefs, 'images', 'block')
    await verify('bothBlocked', original, site, false, false)
    await verify('offlineBlocked', original, offline, false, false, true)
    await grant(prefs, 'javascript', 'ask')
    await verify('imagesOnly', original, site, true, false)
    await invoke(prefs, 'browser.resetPermissions', { origin: base })
    await verify('originReset', original, site, true, true)
    await run(radios + '[1].click()')
    await until(() => run(radios + '[1].tabIndex===0'), 'default JavaScript block')
    await prefs.loadURL(path + 'images')
    await waitForPage('Sites can show images')
    await run(radios + '[1].click()')
    await until(() => run(radios + '[1].tabIndex===0'), 'default images block')
    const disk = () => JSON.parse(fs.readFileSync(req('node:path').join(app.getPath('userData'), 'state.json'), 'utf8'))
    await until(() => disk().profiles.some(p => p.blockJavaScript && p.blockImages), 'saved defaults')
    checks.defaultsUI = (await inspect('images'))?.inherited && (await inspect('javascript'))?.inherited && await run('document.documentElement.scrollWidth <= innerWidth')
    if (dir) fs.writeFileSync(dir + '/images.png', await require('./capture-view.cjs')(prefs))
    await verify('defaultsBlock', original, site, false, false)
    const direct = (await open(path + 'site/' + encodeURIComponent(base))).wc
    await until(() => direct.executeJavaScript('document.body.innerText.includes("JavaScript") && document.body.innerText.includes("Images")'), 'site details')
    checks.settingsWorks = !!(await invoke(direct, 'browser.info'))
    for (const permission of ['javascript', 'images']) await invoke(shell, 'site.setPermission', { tabId: tab.id, permission, setting: 'allow' })
    await verify('siteAllow', original, site, true, true)
    await verify('defaultElsewhere', original, foreign, false, false)
    const exceptions = JSON.parse(fs.readFileSync(req('node:path').join(app.getPath('userData'), 'site-permissions.json'), 'utf8'))
    checks.savedAllow = exceptions[base]?.javascript === 'allow' && exceptions[base]?.images === 'allow'
    const first = await privateShell()
    const privateTab = (await open(foreign, first)).wc
    checks.separateSessions = privateTab.session !== original.session
    await verify('privateDefault', privateTab, foreign, true, true)
    const privatePrefs = (await open(path + 'images', first)).wc
    await until(() => privatePrefs.executeJavaScript(radios + '.length===2'), 'private settings')
    await setDefault(privatePrefs, 'javascript', true)
    await grant(first, 'images', 'block', other)
    await verify('privateOverrides', privateTab, foreign, false, false)
    await grant(first, 'javascript', 'allow', other)
    await verify('privateGrant', privateTab, foreign, true, false)
    await verify('regularUnchanged', original, foreign, false, false)
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === first))
    win.close()
    await until(() => first.isDestroyed(), 'private close')
    const next = await privateShell()
    const fresh = (await open(foreign, next)).wc
    await verify('privateReset', fresh, foreign, true, true)
    checks.privateNotOnDisk = !JSON.parse(fs.readFileSync(req('node:path').join(app.getPath('userData'), 'site-permissions.json'), 'utf8'))[other]
    await invoke(prefs, 'browser.resetPermissions', {})
    await invoke(prefs, 'browser.resetSettings')
    await verify('defaultsReset', original, site, true, true)
    const profileId = await invoke(shell, 'profile.new', { name: 'Second' })
    await invoke(shell, 'space.new', { name: 'Second', profileId })
    const second = (await open(site)).wc
    const secondPrefs = (await open(path + 'images')).wc
    for (const key of ['images', 'javascript']) await grant(secondPrefs, key, 'block')
    await verify('newProfileBlocks', second, site, false, false)
    await verify('mainProfileUnchanged', original, site, true, true)
    const folder = fs.mkdtempSync(req('node:path').join(dir, 'content-extension-'))
    fs.writeFileSync(folder + '/manifest.json', JSON.stringify({ manifest_version: 3, name: 'Content rules fixture', version: '1', permissions: ['contentSettings'] }))
    fs.writeFileSync(folder + '/page.html', '<title>Content settings</title>')
    const ext = await second.session.extensions.loadExtension(folder)
    const control = (await open('chrome-extension://' + ext.id + '/page.html')).wc
    const keys = ['javascript', 'images']
    const method = (key, call, args) => control.executeJavaScript('chrome.contentSettings.' + key + '.' + call + '(' + JSON.stringify(args) + ')')
    const change = async setting => {
      for (const key of keys) {
        if (setting) await method(key, 'set', { primaryPattern: '<all_urls>', setting })
        else await method(key, 'clear', {})
      }
    }
    checks.extensionReadsUserBlock = (await Promise.all(keys.map(key => method(key, 'get', { primaryUrl: site })))).every(v => v?.setting === 'block')
    await change('allow')
    await verify('extensionAllows', second, site, true, true)
    await second.loadURL(base + '/strict')
    const strict = await read(second)
    checks.retainsWebsiteCSP = strict.length === 2 && matches(strict[0], false, true) && matches(strict[1], true, true)
    await change(null)
    await verify('extensionCleared', second, site, false, false)
    await invoke(secondPrefs, 'browser.resetPermissions', { origin: base })
    await change('block')
    await verify('extensionBlocks', second, site, false, false)
    second.session.extensions.removeExtension(ext.id)
    await wait(150)
    await verify('extensionRemoved', second, site, true, true)
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    one.close()
    two.close()
  }
}
