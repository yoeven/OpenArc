// Permission and settings isolation on loopback. Never post a notification or contact a push service.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__systemAccess) throw Error('Requires a disposable bg-instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = wc => invoke(wc, 'state.get')
  const initial = await state(shell)
  if (initial.settings.blockedPermissions.length || Object.keys(initial.tabs).length) throw Error('Empty profile required')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const open = async (owner, url) => {
    const id = await invoke(owner, 'tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), 'tab')
    wc.setBackgroundThrottling(false)
    await until(() => !wc.isLoading() && wc.getURL().startsWith(url), url)
    return { id, wc }
  }
  const newPrivate = async () => {
    const prior = new Set(webContents.getAllWebContents())
    await invoke(shell, 'command.run', { id: 'window.incognito' })
    const owner = await until(() => webContents.getAllWebContents().find(w => !prior.has(w) && w.getURL().includes('view=shell') && !w.isLoading()), 'private shell')
    await until(() => owner.executeJavaScript('!!window.openarc'), 'private bridge')
    await invoke(owner, 'overlay.close')
    return owner
  }
  const closePrivate = async owner => {
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === owner))
    win.close()
    await until(() => owner.isDestroyed(), 'private window close')
  }
  const server = req('node:http').createServer((q, r) => {
    if (q.url === '/worker.js') return r.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
      self.onmessage = event => event.waitUntil((async () => {
        const take = async fn => { try { return await Promise.race([fn(), new Promise(resolve => setTimeout(() => resolve('timeout'), 1500))]) } catch (e) { return e.name } }
        const manager = self.registration.pushManager
        const result = await Promise.all([
          Notification.permission,
          take(async () => (await navigator.permissions.query({ name: 'notifications' })).state),
          take(async () => (await navigator.permissions.query({ name: 'push', userVisibleOnly: true })).state),
          take(() => manager.permissionState({ userVisibleOnly: true })),
          take(() => manager.permissionState()),
          take(async () => (await manager.getSubscription()) === null),
          take(async () => (await self.registration.getNotifications()).length)
        ])
        event.ports[0].postMessage(result.join('/'))
      })())
    `)
    r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Notification isolation</title>')
  })
  const workerStatus = wc => wc.executeJavaScript(`(async () => {
    await navigator.serviceWorker.register('/worker.js')
    const reg = await navigator.serviceWorker.ready
    const channel = new MessageChannel()
    return new Promise(resolve => {
      channel.port1.onmessage = e => resolve(e.data)
      reg.active.postMessage('query', [channel.port2])
      setTimeout(() => resolve('no worker reply'), 5000)
    })
  })()`)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = 'openarc://browser-settings/privacy/content/notifications'
  const status = wc => wc.executeJavaScript('navigator.permissions.query({ name: "notifications" }).then(s => Notification.permission + "/" + s.state)')
  const entries = (wc, key = 'notifications') => invoke(wc, 'browser.permissions').then(rows => rows.filter(row => row.origin === origin && row.permission === key))
  const regularDefault = async () => (await state(shell)).settings.blockedPermissions.includes('notifications')
  const radios = 'document.querySelectorAll("[role=radio]")'
  const checks = {}
  try {
    const regular = await open(shell, origin + '/ordinary')
    const regularSettings = (await open(shell, url)).wc
    await until(() => regularSettings.executeJavaScript(radios + '.length === 2'), 'regular settings')
    checks.ask = await status(regular.wc) === 'default/prompt'
    const owner = await newPrivate()
    const first = await open(owner, origin + '/private')
    checks.separate = !first.wc.session.isPersistent() && first.wc.session !== regular.wc.session
    const beforeWorker = await workerStatus(first.wc)
    checks.workerInitial = beforeWorker === 'denied/prompt/prompt/prompt/NotSupportedError/true/0'
    checks.undecided = await status(first.wc) === 'default/prompt'
    await first.wc.executeJavaScript(`(async () => {
      const status = await navigator.permissions.query({ name: 'notifications' })
      window.changes = []
      status.onchange = () => changes.push(status.state)
      window.heldStatus = status
      window.answer = Promise.all([Notification.requestPermission(), Notification.requestPermission()])
        .then(result => { window.completed = result.join('/') + '/' + Notification.permission })
    })()`, true)
    const sibling = await open(owner, origin + '/sibling')
    await wait(2150)
    checks.backgroundPaused = !await first.wc.executeJavaScript('window.completed') && await status(sibling.wc) === 'default/prompt'
    await invoke(owner, 'tab.activate', { tabId: first.id })
    checks.requestDenied = await until(() => first.wc.executeJavaScript('window.completed'), 'private denial') === 'denied/denied/denied'
    checks.oneTransition = await first.wc.executeJavaScript('changes.join()') === 'denied'
    checks.sameGroup = await status(sibling.wc) === 'denied/denied'
    const afterWorker = await workerStatus(first.wc)
    checks.workerDenied = afterWorker === 'denied/denied/denied/denied/NotSupportedError/true/0'
    const page = (await open(owner, url)).wc
    const read = expr => page.executeJavaScript(expr)
    await until(() => read('document.querySelector("main h3")?.innerText === "Notifications"'), 'private settings')
    checks.explained = await read('document.querySelector("main").innerText.includes("Notifications are blocked in Incognito")')
    checks.readOnly = await read('!document.querySelector("main [role=radio], main select, main button[title=Remove]") && !document.querySelector("main").innerText.includes("Open macOS settings")')
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'private-settings.png'), await require('./capture-view.cjs')(page))
    await read('document.querySelector("main button[title=Back]").click()')
    await until(() => read('document.querySelector("main h3")?.innerText === "Site settings"'), 'site settings')
    const item = '[...document.querySelectorAll("main button")].find(b => b.innerText.startsWith("Notifications"))'
    checks.summary = await read(item + '?.innerText.includes("Blocked in Incognito")')
    await read(item + '.click()')
    await until(() => read('document.querySelector("main h3")?.innerText === "Notifications"'), 'reopened')
    checks.stillReadOnly = await read(radios + '.length === 0')
    // Reload with a known private state but delay identification of the page's profile.
    const snapshot = await state(owner)
    const gate = Promise.withResolvers()
    let waiting = false
    page.ipc.handle('action', async (_, action) => {
      if (action === 'state.get') return snapshot
      if (action === 'browser.info') {
        waiting = true
        await gate.promise
        throw Error('Simulated settings failure')
      }
      if (action === 'browser.permissions') return []
    })
    try {
      await page.loadURL(url)
      await until(() => waiting && read('!!document.querySelector("main")'), 'pending privacy settings')
      checks.noRegularControlsWhileLoading = await read('!document.querySelector("main [role=radio], main select") && !document.querySelector("main").innerText.includes("Open macOS settings")')
    } finally {
      page.ipc.removeHandler('action')
      gate.resolve()
    }
    await until(() => read('document.querySelector("main [role=status] button")?.innerText === "Try again"'), 'retry failed profile lookup')
    checks.noFallbackControls = await read(radios + '.length === 0')
    await read('document.querySelector("main [role=status] button").click()')
    checks.privateAfterRetry = await until(() => read('document.querySelector("main")?.innerText.includes("Notifications are blocked in Incognito")'), 'private controls after retry')
    await invoke(page, 'settings.update', { blockedPermissions: ['notifications'] })
    checks.regularStillAsks = !(await regularDefault())
    await invoke(shell, 'settings.update', { blockedPermissions: ['notifications'] })
    await until(async () => await status(regular.wc) === 'denied/denied', 'ordinary block')
    await invoke(owner, 'settings.update', { blockedPermissions: [] })
    checks.regularStillBlocks = await regularDefault()
    await invoke(shell, 'settings.update', { blockedPermissions: [] })
    await until(async () => await status(regular.wc) === 'default/prompt', 'ordinary reset')
    await invoke(regularSettings, 'browser.setPermission', { origin, permission: 'notifications', setting: 'allow' })
    await until(async () => await status(regular.wc) === 'granted/granted', 'ordinary allow')
    for (const setting of ['allow', 'block']) {
      await invoke(page, 'browser.setPermission', { origin, permission: 'notifications', setting })
      await invoke(owner, 'site.setPermission', { tabId: first.id, permission: 'notifications', setting })
      checks[setting + 'Ignored'] = !(await entries(page)).length && !(await entries(owner)).length
    }
    checks.stillDenied = await status(first.wc) === 'denied/denied'
    checks.noPrivateControl = !(await invoke(owner, 'site.permissions', { tabId: first.id })).some(p => p.permission === 'notifications')
    checks.regularRuleHidden = !(await invoke(owner, 'site.permissions', { tabId: regular.id })).length
    checks.privateRuleHidden = !(await invoke(shell, 'site.permissions', { tabId: first.id })).length
    await invoke(owner, 'site.setPermission', { tabId: regular.id, permission: 'notifications', setting: 'block' })
    checks.regularRuleUntouched = (await entries(regularSettings))[0]?.setting === 'allow' && await status(regular.wc) === 'granted/granted'
    const other = await newPrivate()
    const second = await open(other, origin + '/second')
    const session = first.wc.session
    checks.sharedSession = second.wc.session === session && owner.session !== other.session
    checks.secondDenied = await status(second.wc) === 'denied/denied' && !(await entries(other)).length
    await invoke(other, 'site.setPermission', { tabId: second.id, permission: 'popups', setting: 'allow' })
    checks.sharedRule = (await entries(owner, 'popups'))[0]?.setting === 'allow' && (await entries(page, 'popups'))[0]?.setting === 'allow'
    checks.ownTabAllowed = (await invoke(owner, 'site.permissions', { tabId: first.id })).some(p => p.permission === 'popups' && p.setting === 'allow')
    checks.otherTabHidden = !(await invoke(owner, 'site.permissions', { tabId: second.id })).length
    await invoke(owner, 'site.setPermission', { tabId: second.id, permission: 'popups', setting: 'block' })
    checks.windowBoundary = (await entries(other, 'popups'))[0]?.setting === 'allow'
    await closePrivate(owner)
    checks.remainingOwner = (await entries(other, 'popups'))[0]?.setting === 'allow' && await status(second.wc) === 'denied/denied'
    await invoke(other, 'site.setPermission', { tabId: second.id, permission: 'notifications', setting: 'allow' })
    checks.remainingDenied = !(await entries(other)).length && await status(second.wc) === 'denied/denied'
    await closePrivate(other)
    const fresh = await newPrivate()
    const reopened = await open(fresh, origin + '/reopened')
    checks.reset = reopened.wc.session !== session && !reopened.wc.session.isPersistent() && !(await entries(fresh, 'popups')).length
    checks.freshUndecided = !(await entries(fresh)).length && await status(reopened.wc) === 'default/prompt'
    await reopened.wc.executeJavaScript('void Notification.requestPermission()', true)
    await reopened.wc.loadURL(origin + '/after-navigation')
    await wait(2100)
    checks.abandoned = await status(reopened.wc) === 'default/prompt'
    const push = await reopened.wc.executeJavaScript(`(async () => {
      await navigator.serviceWorker.register('/worker.js')
      const manager = (await navigator.serviceWorker.ready).pushManager
      const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
      const applicationServerKey = await crypto.subtle.exportKey('raw', key.publicKey)
      const request = userVisibleOnly => manager.subscribe({ applicationServerKey, userVisibleOnly }).then(() => 'unexpected', e => e.name)
      const silent = await request(false)
      const before = Notification.permission
      const start = performance.now()
      const result = await request(true)
      const elapsed = performance.now() - start
      const repeated = await request(true)
      return { silent, before, elapsed, result, repeated, after: Notification.permission, empty: await manager.getSubscription() === null }
    })()`, true)
    checks.noSilentPush = push.silent === 'AbortError' && push.before === 'default'
    checks.pushDenied = push.result === 'AbortError' && push.repeated === 'AbortError' && push.empty && push.after === 'denied'
    checks.visibleDelay = push.elapsed >= 975 && push.elapsed < 3500
    checks.regularPreserved = !(await entries(regularSettings, 'popups')).length && await status(regular.wc) === 'granted/granted'
    checks.noDelivery = !globalThis.__notifications.length && !globalThis.__prompts.length
    return { checks, beforeWorker, afterWorker, push, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
  }
}
