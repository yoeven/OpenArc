// Run with main-eval in a blank disposable profile. No system notification is posted.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  const access = globalThis.__systemAccess
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || access?.notifications !== 'granted') throw Error('Requires isolated development instance with simulated notification access')
  const view = (name) => webContents.getAllWebContents().find((w) => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const run = (wc, expr) => wc.executeJavaScript(expr)
  const invoke = (...args) => run(shell, 'window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const wait = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async test => {
    for (let i = 0; i < 80; i++) {
      if (await test()) return true
      await wait(50)
    }
    return false
  }
  const before = await state()
  if (Object.keys(before.tabs).length || before.profiles.length !== 1) throw Error('Start with a fresh profile')
  const server = req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Permissions test</title>'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const url = 'openarc://browser-settings/privacy/content/notifications'
  const open = async (url) => {
    const id = await invoke('tab.new', { url })
    const wc = webContents.fromId((await state()).tabs[id].webContentsId)
    const expected = new URL(url).href
    const deadline = Date.now() + 10000
    while (wc.getURL() !== expected || wc.isLoadingMainFrame() || (expected.startsWith(base + '/') && wc.getTitle() !== 'Permissions test')) {
      if (Date.now() >= deadline) throw Error('Timed out loading the permission fixture at ' + expected)
      await wait(40)
    }
    if (expected.startsWith('openarc:') && !await until(() => run(wc, 'document.querySelectorAll("[role=radio]").length >= 2 && (!!document.querySelector("select[aria-label=Permission]") || document.body.innerText.includes("No sites added"))'))) {
      throw Error('Timed out loading the notification settings list')
    }
    return wc
  }
  const checks = {}
  const samples = {}
  const check = async (wc, name, value) => {
    await wait()
    samples[name] = await run(wc, 'navigator.permissions.query({name:"notifications"}).then(p=>[Notification.permission,p.state])')
    checks[name] = samples[name].join() === value + ',' + (value === 'default' ? 'prompt' : value)
  }
  try {
    const page = await open(base)
    await check(page, 'initial', 'default')
    await page.executeJavaScript('void Notification.requestPermission()', true)
    const overlay = view('overlay')
    if (!await until(() => run(overlay, `(() => {
      const allow = [...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].find(b => b.innerText.trim() === 'Allow')
      allow?.click()
      return !!allow
    })()`))) throw Error('Timed out waiting for notification approval')
    await check(page, 'prompt', 'granted')
    const [winId] = Object.keys(before.windows)
    const tabId = (await state()).windows[winId].focusedTabId
    const fileRule = async () => (await invoke('site.permissions', { tabId })).find(p => p.permission === 'fileSystem')
    const fileRow = '[...document.querySelectorAll("button")].find(b => b.innerText.includes("File Editing"))'
    const controls = () => run(shell, `document.querySelector('button[title="Site controls"]').click()`)
    await invoke('site.setPermission', { tabId, permission: 'fileSystem', setting: 'block' })
    await controls()
    await wait(450)
    for (const [name, value] of [['siteBlock', 'denied'], ['siteReset', 'default'], ['siteAllow', 'granted']]) {
      await run(overlay, '[...document.querySelectorAll("button")].find(b=>b.innerText.includes("Notifications")).click()')
      await check(page, name, value)
    }
    samples.fileExplicit = await fileRule()
    checks.fileExplicit = samples.fileExplicit?.setting === 'block' && !samples.fileExplicit.inherited &&
      await run(overlay, fileRow + '?.innerText.trim().endsWith("Blocked")')
    await run(overlay, fileRow + '?.click()')
    checks.fileAsk = await until(() => run(overlay, fileRow + '?.innerText.trim().endsWith("Ask")')) &&
      (await fileRule())?.setting === 'ask' && (await state()).windows[winId].focusedTabId === tabId
    await invoke('overlay.close')
    const defaults = (await state()).settings.blockedPermissions
    await invoke('settings.update', { blockedPermissions: [...defaults, 'fileSystem'] })
    await wait()
    await controls()
    samples.fileInherited = await fileRule()
    checks.fileInherited = samples.fileInherited?.setting === 'block' && samples.fileInherited.inherited &&
      await until(() => run(overlay, fileRow + '?.innerText.includes("Blocked by default · File access settings")'))
    await run(overlay, fileRow + '?.click()')
    checks.fileOpensSettings = await until(async () => {
      const { tabs, windows } = await state()
      const current = tabs[windows[winId].focusedTabId]
      if (current?.url !== 'openarc://browser-settings/privacy/content/fileSystem' || current.id === tabId || !current.webContentsId) return false
      const wc = webContents.fromId(current.webContentsId)
      return wc && !wc.isLoading() && run(wc, 'document.querySelectorAll("[role=radio]")[1]?.getAttribute("aria-checked") === "true"')
    })
    checks.fileStillBlocked = (await fileRule())?.inherited === true && (await state()).settings.blockedPermissions.includes('fileSystem')
    await invoke('settings.update', { blockedPermissions: defaults })
    await invoke('overlay.close')
    const settings = await open(url)
    const select = 'document.querySelector("select[aria-label=Permission]")'
    checks.listed = await run(settings, select + '?.value === "allow" && document.body.innerText.includes(' + JSON.stringify(base) + ')')
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'permissions.png'), await require('./capture-view.cjs')(settings))
    await run(settings, `(() => { const el = ${select}
      el.value = 'block'
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await check(page, 'settingsBlock', 'denied')
    await run(settings, 'document.querySelector("button[title=Remove]").click()')
    await check(page, 'settingsReset', 'default')
    await run(settings, 'document.querySelectorAll("[role=radio]")[1].click()')
    await check(page, 'defaultBlock', 'denied')
    const second = await open(base + '/second')
    await check(second, 'newTabBlocked', 'denied')
    const next = await open(url)
    await run(next, 'document.querySelectorAll("[role=radio]")[0].click()')
    await check(second, 'defaultAsk', 'default')
    await invoke('browser.setPermission', { origin: base, permission: 'notifications', setting: 'block' })
    await check(page, 'explicitBlock', 'denied')
    const profileId = await invoke('profile.new', { name: 'Disposable' })
    await invoke('space.new', { name: 'Other', profileId })
    const peer = await open(base + '/peer')
    const peerId = (await state()).windows[winId].focusedTabId
    const rule = async permission => (await invoke('site.permissions', { tabId: peerId })).find(row => row.permission === permission)
    const protectedByNotifications = async () => (await invoke('browser.tabMemory')).tabs.find(t => t.tabId === peerId)?.sleepBlocker === 'notifications'
    await check(peer, 'separate', 'default')
    const other = await open(url)
    const save = (permission, setting) => run(other, 'window.openarc.invoke("browser.setPermission",' + JSON.stringify({ origin: base, permission, setting }) + ')')
    checks.separateSettings = await run(other, '!' + select)
    const fs = req('node:fs')
    const folder = req('node:path').join(dir, 'rule-test')
    fs.mkdirSync(folder)
    fs.writeFileSync(folder + '/manifest.json', JSON.stringify({ manifest_version: 3, name: 'Permission rule fixture', version: '1', permissions: ['contentSettings'] }))
    fs.writeFileSync(folder + '/page.html', '<title>Permission rules</title>')
    const ext = await peer.session.extensions.loadExtension(folder)
    const controller = await open('chrome-extension://' + ext.id + '/page.html')
    const block = () => run(controller, 'chrome.contentSettings.notifications.set({ primaryPattern: "<all_urls>", setting: "block" })')
    await block()
    await check(peer, 'extensionBlock', 'denied')
    const forced = await rule('notifications')
    checks.extensionBlockShown = forced?.controlled === true && forced.setting === 'block'
    await save('notifications', 'allow')
    await invoke('site.setPermission', { tabId: peerId, permission: 'notifications', setting: 'block' })
    checks.extensionBlockCanSleep = !await protectedByNotifications()
    await run(controller, 'chrome.contentSettings.notifications.clear({})')
    await check(peer, 'savedGrantRestored', 'granted')
    checks.restoredGrantProtected = await protectedByNotifications()
    await save('notifications', 'ask')
    await check(peer, 'extensionClear', 'default')
    await run(controller, 'chrome.contentSettings.notifications.set({ primaryPattern: "<all_urls>", setting: "allow" })')
    await check(peer, 'extensionGrant', 'granted')
    checks.extensionGrantProtected = await protectedByNotifications()
    await invoke('tab.activate', { tabId: peerId })
    await invoke('overlay.open', { kind: 'siteControls', tabId: peerId, anchor: { x: 200, y: 62, width: 26, height: 28 } })
    const managed = text => until(() => run(overlay, '[...document.querySelectorAll("button")].some(b => b.innerText.startsWith("Notifications") && b.innerText.trim().endsWith(' + JSON.stringify(text) + '))'))
    checks.extensionGrantManaged = await managed('Allowed · Managed by extension')
    access.notifications = 'denied'
    app.emit('did-become-active')
    await check(peer, 'extensionSystemDenied', 'denied')
    checks.extensionSystemBlockShown = await managed('Allowed · Managed by extension · Blocked by macOS') && !await protectedByNotifications()
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'notificationsManaged.png'), await require('./capture-view.cjs')(overlay))
    access.notifications = 'granted'
    app.emit('did-become-active')
    await check(peer, 'extensionSystemRestored', 'granted')
    checks.extensionSystemBlockRemoved = await managed('Allowed · Managed by extension')
    await block()
    checks.extensionBlockManaged = await managed('Blocked · Managed by extension')
    await run(controller, 'chrome.contentSettings.notifications.set({ primaryPattern: "<all_urls>", setting: "ask" })')
    checks.extensionAskManaged = await managed('Ask · Managed by extension')
    await check(peer, 'extensionAsk', 'default')
    await invoke('overlay.close')
    await save('popups', 'allow')
    await run(controller, 'chrome.contentSettings.popups.set({ primaryPattern: "<all_urls>", setting: "block" })')
    const popup = await rule('popups')
    checks.extensionPopupShown = popup?.controlled === true && popup.setting === 'block'
    await run(controller, 'chrome.contentSettings.popups.clear({})')
    checks.extensionPopupRestored = (await rule('popups'))?.setting === 'allow'
    await block()
    peer.session.extensions.once('extension-unloaded', () => {
      samples.resolvableDuringUnload = !!peer.session.extensions.getExtension(ext.id)
    })
    peer.session.extensions.removeExtension(ext.id)
    await check(peer, 'extensionUnload', 'default')
    checks.extensionRuleReleased = !(await rule('notifications'))?.controlled
    return { checks, samples, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    access.notifications = 'granted'
    server.close()
  }
}
