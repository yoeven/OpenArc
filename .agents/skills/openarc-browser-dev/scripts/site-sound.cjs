// Run in a muted disposable instance. No page in this test has media. Observe requests without unmuting the test process.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (wc = shell) => invoke(wc, 'state.get')
  const initial = await state()
  if (!shell.isAudioMuted() || Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Start with a fresh muted profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 135; i++) {
      const value = await test()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const requested = new WeakMap()
  const intercept = (_e, wc) => {
    const original = wc.setAudioMuted.bind(wc)
    wc.setAudioMuted = muted => {
      requested.set(wc, muted)
      original(true)
    }
  }
  app.on('web-contents-created', intercept)
  const effective = wc => !!requested.get(wc)
  const open = async (url, owner = shell) => {
    const id = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), url)
    wc.setBackgroundThrottling(false)
    await until(() => !wc.isLoading() && wc.getURL().startsWith(url), url)
    return { id, wc }
  }
  const profile = async () => {
    const { shell: owner } = await require('./open-test-window.cjs')(req, 'incognito', () => invoke(shell, 'command.run', { id: 'window.incognito' }))
    return owner
  }
  const server = () => req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Sound fixture</title>'))
  const first = server()
  const second = server()
  const listen = s => new Promise(resolve => s.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + s.address().port)))
  const checks = {}
  const fs = req('node:fs')
  try {
    const [base, other] = await Promise.all([listen(first), listen(second)])
    const path = 'openarc://browser-settings/privacy/content/sound'
    const a = await open(base + '/one')
    const b = await open(base + '/two')
    const c = await open(other + '/other')
    const original = a.wc.session
    const rule = async (owner, setting, origin = base) => invoke(owner, 'browser.setPermission', { origin, permission: 'sound', setting })
    const inspect = async () => (await invoke(shell, 'site.permissions', { tabId: a.id })).find(p => p.permission === 'sound')
    const prefs = (await open(path)).wc
    const run = expr => prefs.executeJavaScript(expr)
    const radios = 'document.querySelectorAll("[role=radio]")'
    await until(() => run(radios + '.length===2 && document.body.innerText.includes("Sites can play sound")'), 'Sound page')
    checks.defaultAllow = !effective(a.wc) && !effective(b.wc) && !effective(c.wc) && (await inspect()).inheritedAllow
    await run(radios + '[1].click()')
    await until(() => effective(a.wc), 'default applied')
    checks.defaultBlock = effective(b.wc) && effective(c.wc) && (await inspect()).inherited && !(await state()).tabs[a.id].muted
    const saved = () => {
      const file = req('node:path').join(app.getPath('userData'), 'state.json')
      return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    await until(() => saved()?.profiles?.find(p => p.id === initial.profiles[0].id)?.blockSound, 'saved default')
    checks.savedDefault = true
    await rule(prefs, 'allow')
    checks.exception = !effective(a.wc) && !effective(b.wc) && effective(c.wc)
    await invoke(shell, 'tab.mute', { tabId: a.id })
    await rule(prefs, 'block')
    await rule(prefs, 'allow')
    checks.tabMuteSurvives = effective(a.wc) && !effective(b.wc) && (await state()).tabs[a.id].muted
    await rule(prefs, 'ask')
    await invoke(shell, 'tab.mute', { tabId: a.id })
    checks.unmuteRespectsBlock = effective(a.wc) && !(await state()).tabs[a.id].muted
    await run(radios + '[0].click()')
    await until(() => !effective(c.wc), 'default restored')
    checks.defaultReset = !effective(a.wc) && !effective(b.wc)
    await run('[...document.querySelectorAll("button")].find(b=>b.innerText.trim()==="Add").click()')
    await until(() => run('!!document.querySelector("dialog[open] input")'), 'Add site')
    await prefs.insertText('https://bad.test/path')
    checks.rejectPath = await run('[...document.querySelectorAll("dialog button")].at(-1).disabled')
    await run('document.querySelector("dialog input").select()')
    await prefs.insertText(base)
    await run('[...document.querySelectorAll("dialog button")].find(b=>b.innerText.trim()==="Add").click()')
    await until(() => effective(a.wc) && run('!document.querySelector("dialog[open]") && document.body.innerText.includes(' + JSON.stringify(base) + ')'), 'exception visible')
    checks.addBlock = effective(b.wc) && !effective(c.wc) && (await inspect()).setting === 'block'
    if (dir) fs.writeFileSync(dir + '/sound.png', await require('./capture-view.cjs')(prefs))
    await invoke(shell, 'settings.update', { allowPopups: true })
    const prior = new Set(webContents.getAllWebContents())
    await a.wc.executeJavaScript('void window.open("about:blank", "sound", "width=340,height=250")', true)
    const popup = await until(() => webContents.getAllWebContents().find(w => !prior.has(w) && !w.isDestroyed() && w.getURL() === 'about:blank'), 'popup')
    await invoke(shell, 'settings.update', { allowPopups: false })
    checks.popup = popup.mainFrame.origin === base && effective(popup)
    const late = await open(base + '/late')
    checks.newTab = effective(late.wc)
    await late.wc.loadURL(other + '/changed')
    checks.newOrigin = !effective(late.wc)
    await late.wc.loadURL(base + '/back')
    checks.return = effective(late.wc)
    await invoke(prefs, 'browser.resetPermissions', { origin: other })
    checks.unrelatedReset = effective(a.wc) && effective(late.wc)
    await invoke(prefs, 'browser.resetPermissions', { origin: base })
    checks.originReset = !effective(a.wc) && !effective(b.wc) && !effective(late.wc)
    checks.popupReset = !effective(popup)
    popup.close()
    await rule(prefs, 'block', base + '/invalid')
    checks.rejectMalformed = !(await invoke(prefs, 'browser.permissions')).some(p => p.permission === 'sound')
    await invoke(shell, 'site.setPermission', { tabId: a.id, permission: 'sound', setting: 'block' })
    checks.siteControls = effective(a.wc) && effective(b.wc) && (await state()).tabs[a.id].siteMuted
    const privateShell = await profile()
    const p = await open(base + '/private', privateShell)
    checks.privateFresh = !effective(p.wc) && p.wc.session !== original
    const privatePrefs = (await open(path, privateShell)).wc
    await until(() => privatePrefs.executeJavaScript(radios + '.length === 2'), 'private settings')
    await privatePrefs.executeJavaScript(radios + '[1].click()')
    await until(() => privatePrefs.executeJavaScript(radios + '[1].tabIndex === 0'), 'private blocked UI')
    checks.privateSettings = await run(radios + '[0].tabIndex === 0')
    checks.privateDefault = effective(p.wc) && !effective(c.wc)
    await rule(privateShell, 'allow')
    checks.privateAllow = !effective(p.wc) && effective(a.wc)
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === privateShell))
    win.close()
    await until(() => privateShell.isDestroyed(), 'private close')
    const nextPrivate = await profile()
    const q = await open(base + '/private2', nextPrivate)
    checks.privateReset = !effective(q.wc) && !(await invoke(nextPrivate, 'browser.permissions')).some(p => p.permission === 'sound')
    await invoke(prefs, 'browser.setSoundDefault', { blocked: true })
    const profileId = await invoke(shell, 'profile.new', { name: 'Second' })
    await invoke(shell, 'space.new', { name: 'Second', profileId })
    const independent = await open(base + '/profile')
    checks.newProfile = !effective(independent.wc) && independent.wc.session !== original && effective(a.wc)
    const otherPrefs = (await open(path)).wc
    await until(() => otherPrefs.executeJavaScript(radios + '.length === 2'), 'second settings')
    checks.profileRadios = await run(radios + '[1].tabIndex === 0') && await otherPrefs.executeJavaScript(radios + '[0].tabIndex === 0')
    await rule(otherPrefs, 'block')
    await invoke(prefs, 'browser.resetPermissions', {})
    await invoke(prefs, 'browser.setSoundDefault', { blocked: false })
    checks.scopedReset = effective(independent.wc) && !effective(a.wc) && !effective(b.wc)
    await rule(otherPrefs, 'ask')
    const folder = req('node:path').join(dir, 'sound-extension')
    fs.mkdirSync(folder)
    fs.writeFileSync(folder + '/manifest.json', JSON.stringify({ manifest_version: 3, name: 'Sound rule fixture', version: '1', permissions: ['contentSettings'] }))
    fs.writeFileSync(folder + '/page.html', '<title>Sound rules</title>')
    const ext = await independent.wc.session.extensions.loadExtension(folder)
    const control = (await open('chrome-extension://' + ext.id + '/page.html')).wc
    const block = () => control.executeJavaScript('chrome.contentSettings.sound.set({primaryPattern:"<all_urls>", setting:"block"})')
    await block()
    checks.extensionBlocks = effective(independent.wc) && !effective(a.wc)
    await control.executeJavaScript('chrome.contentSettings.sound.clear({})')
    checks.extensionClear = !effective(independent.wc)
    await block()
    independent.wc.session.extensions.removeExtension(ext.id)
    await until(() => !effective(independent.wc), 'extension release')
    checks.extensionRelease = !effective(independent.wc)
    checks.silent = [a.wc, b.wc, c.wc, independent.wc].every(wc => wc.isAudioMuted())
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    app.off('web-contents-created', intercept)
    first.close()
    second.close()
  }
}
