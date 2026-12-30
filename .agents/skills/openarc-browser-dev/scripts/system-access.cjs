// Real web requests with simulated macOS authorization and a synthetic position only.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, shell, systemPreferences } = req('electron')
  const access = globalThis.__systemAccess
  if (process.platform !== 'darwin' || app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir') || !access) {
    throw Error('Requires the isolated development launcher with macOS access mocks')
  }
  const view = name => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + name))
  const invoke = (...args) => view('shell').executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const before = await state()
  if (Object.keys(before.tabs).length) throw Error('Requires an empty test profile')
  const checks = {}
  const samples = {}
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await fn()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const ui = expr => view('overlay').executeJavaScript(expr)
  const click = async label => {
    await until(() => ui(`(() => {
      const b = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === ${JSON.stringify(label)} && !b.disabled)
      b?.click()
      return !!b
    })()`), label)
    await wait(300)
  }
  const recovery = async (title, name) => {
    const body = await until(async () => {
      const text = await ui('document.body.innerText')
      return text.includes(title) && text.includes('Retry') && text
    }, name)
    checks[name] = ['Open System Settings', 'Restart OpenArc', 'Cancel'].every(text => body.includes(text))
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await require('./capture-view.cjs')(view('overlay')))
  }
  const opened = []
  const record = async url => { opened.push(url) }
  const openExternal = shell.openExternal
  const mediaStatus = systemPreferences.getMediaAccessStatus
  const devices = { camera: 'granted', microphone: 'granted' }
  const status = kind => devices[kind] ?? 'denied'
  const previous = { location: access.location, notifications: access.notifications }
  const server = req('node:http').createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>System access test</title>'))
  let page
  try {
    shell.openExternal = record
    if (shell.openExternal !== record) throw Error('Cannot isolate System Settings')
    systemPreferences.getMediaAccessStatus = status
    if (systemPreferences.getMediaAccessStatus !== status) throw Error('Cannot isolate media status')
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    const base = 'http://127.0.0.1:' + server.address().port
    access.location = 'denied'
    access.notifications = 'denied'
    const settingsId = await invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/notifications' })
    const settings = await until(async () => webContents.fromId((await state()).tabs[settingsId].webContentsId), 'settings tab')
    await until(() => settings.getURL().startsWith('openarc://browser-settings/') && !settings.isLoading(), 'settings loaded')
    const change = (...args) => settings.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
    const tabId = await invoke('tab.new', { url: base + '/' })
    page = await until(async () => webContents.fromId((await state()).tabs[tabId].webContentsId), 'local tab')
    await until(() => page.getURL().startsWith(base) && !page.isLoading(), 'local page')
    page.debugger.attach('1.3')
    await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await page.debugger.sendCommand('Emulation.setGeolocationOverride', { latitude: 1, longitude: 2, accuracy: 3 })
    const run = expr => page.executeJavaScript(expr, true)
    const answer = () => until(() => run('window.answer'), 'site response')
    const position = () => run(`(() => {
      window.answer = null
      navigator.geolocation.getCurrentPosition(
        p => { window.answer = p.coords.latitude === 1 && p.coords.longitude === 2 ? 'synthetic' : 'unexpected' },
        e => { window.answer = 'code ' + e.code }
      )
    })()`)
    const notify = () => run(`(() => {
      window.answer = null
      Notification.requestPermission().then(result => { window.answer = result })
    })()`)
    const permissions = () => invoke('site.permissions', { tabId })
    const reset = permission => invoke('site.setPermission', { tabId, permission, setting: 'ask' })
    await run(`(async () => {
      window.locationStates = await Promise.all(['permitted', 'restricted'].map(async name => {
        const frame = document.createElement('iframe')
        if (name === 'restricted') frame.allow = "geolocation 'none'"
        frame.src = '/' + name
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }))
        document.body.append(frame)
        await loaded
        return frame.contentWindow.navigator.permissions.query({ name: 'geolocation' })
      }))
      window.locationChanges = []
      locationStates[0].onchange = () => locationChanges.push(locationStates[0].state)
    })()`)
    const frameState = expected => until(() => run(`locationStates[0].state === '${expected}' && locationStates[1].state === 'denied'`), 'frame location ' + expected)
    checks.locationFrameInitial = await frameState('prompt')
    await invoke('settings.update', { blockedPermissions: ['geolocation', 'notifications'] })
    checks.locationFrameBlocked = await frameState('denied')
    const blocked = await permissions()
    for (const permission of ['geolocation', 'geolocation-approximate', 'notifications']) {
      checks[permission + 'DefaultBlock'] = blocked.some(row => row.permission === permission && row.setting === 'block')
    }
    await position()
    checks.locationBlocked = await answer() === 'code 1'
    await notify()
    checks.notificationsBlocked = await answer() === 'denied'
    await invoke('settings.update', { blockedPermissions: [] })
    checks.locationFrameUnblocked = await frameState('prompt')

    await position()
    await click('Allow')
    await recovery('Location Services', 'locationDenied')
    checks.locationSiteChoice = (await permissions()).some(row => row.permission === 'geolocation' && row.setting === 'allow')
    checks.locationDeniedState = await run('navigator.permissions.query({name:"geolocation"}).then(p=>p.state)') === 'denied'
    await click('Open System Settings')
    checks.locationTarget = opened.length === 1 && opened[0] === 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices'
    access.location = 'disabled'
    await click('Retry')
    await recovery('Location Services', 'locationDisabled')
    checks.locationPending = await run('window.answer === null')
    await click('Cancel')
    checks.locationCancel = await answer() === 'code 1'
    access.location = 'denied'
    await position()
    await recovery('Location Services', 'locationSaved')
    access.location = 'granted'
    await click('Retry')
    samples.position = await answer()
    checks.locationRetry = samples.position === 'synthetic'
    checks.locationGrantedState = await run('navigator.permissions.query({name:"geolocation"}).then(p=>p.state)') === 'granted'
    checks.locationFrameGranted = await frameState('granted')
    await reset('geolocation')
    checks.locationFrameReset = await frameState('prompt') && await run("locationChanges.includes('granted') && locationChanges.at(-1) === 'prompt'")

    await notify()
    await click('Allow')
    await recovery('Notifications', 'notificationsDenied')
    await click('Open System Settings')
    checks.notificationsTarget = opened.length === 2 && opened[1] === 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
    await click('Cancel')
    samples.notificationCancel = await answer()
    checks.notificationCancel = samples.notificationCancel === 'denied'
    const recoveryVisible = () => BaseWindow.getAllWindows().some(win => win.contentView.children.some(v => v.webContents === view('overlay')))
    for (const action of ['block', 'reset']) {
      await reset('notifications')
      await notify()
      await click('Allow')
      await recovery('Notifications', action + 'DuringRecovery')
      await change('browser.setPermission', { origin: 'https://other.example', permission: 'notifications', setting: 'block' })
      await change('browser.setPermission', { origin: base, permission: 'camera', setting: 'block' })
      await wait(220)
      checks[action + 'UnrelatedChange'] = recoveryVisible() && await run('window.answer === null')
      if (action === 'block') await change('browser.setPermission', { origin: base, permission: 'notifications', setting: 'block' })
      else await change('browser.resetPermissions', { origin: base })
      for (let n = 0; n < 30 && (recoveryVisible() || !await run('window.answer')); n++) await wait(50)
      samples[action + 'AfterRevocation'] = await run('[window.answer, Notification.permission]')
      const expected = action === 'block' ? 'denied' : 'default'
      checks[action + 'CancelsRecovery'] = !recoveryVisible() && samples[action + 'AfterRevocation'].every(value => value === expected) && opened.length === 2
      if (recoveryVisible()) await click('Cancel')
    }
    await reset('notifications')
    await notify()
    await click('Allow')
    await recovery('Notifications', 'notificationsDeniedAgain')
    checks.notificationsPending = await run('window.answer === null')
    access.notifications = 'granted'
    await click('Retry')
    samples.notificationRetry = await answer()
    checks.notificationRetry = samples.notificationRetry === 'granted' && await run('Notification.permission === "granted"')

    for (const permission of ['camera', 'microphone', 'geolocation']) {
      await invoke('site.setPermission', { tabId, permission, setting: 'allow' })
    }
    await invoke('overlay.open', { kind: 'siteControls', tabId, anchor: { x: 200, y: 62, width: 26, height: 28 } })
    const rows = ['Camera', 'Microphone', 'Location', 'Notifications']
    const expectRows = (statuses = {}) => until(() => ui(`(() => {
      const buttons = [...document.querySelectorAll('button')]
      const rows = ${JSON.stringify(rows)}.map(label => buttons.find(b => b.innerText.trim().split('\\n')[0] === label))
      return rows.every((b, i) => b && b.innerText.trim().split('\\n').at(-1) === ${JSON.stringify(rows.map(label => statuses[label] ?? 'Allowed'))}[i])
    })()`), 'site controls ' + JSON.stringify(statuses))
    await expectRows()
    await ui('Boolean(window.originalCard = document.querySelector("[data-scroll-behind]"))')
    access.notifications = 'not-determined'
    app.emit('did-become-active')
    await until(() => run('Notification.permission === "default"'), 'notification system prompt state')
    await expectRows({ Notifications: 'Allowed here · Needs macOS permission' })
    checks.notificationPendingInCard = await ui('originalCard.isConnected') &&
      (await permissions()).some(row => row.permission === 'notifications' && row.systemStatus === 'not-determined' && row.setting === 'allow')
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'notificationsPending.png'), await require('./capture-view.cjs')(view('overlay')))
    access.notifications = 'denied'
    app.emit('did-become-active')
    const denied = 'Allowed here · Blocked by macOS'
    await expectRows({ Notifications: denied })
    checks.notificationRevokedInCard = await run('Notification.permission === "denied"')
    devices.camera = 'denied'
    devices.microphone = 'restricted'
    access.location = 'disabled'
    app.emit('did-become-active')
    const affected = { Microphone: 'Allowed here · Restricted by macOS', Location: 'Allowed here · Location Services off', Notifications: denied }
    await expectRows({ ...affected, Camera: denied })
    checks.systemBlocksKeepSiteGrants = (await permissions()).filter(row => row.systemStatus && row.setting === 'allow').length === 4
    // The web answer stays denied. The same open card still needs to show the new reason.
    devices.camera = 'unknown'
    app.emit('did-become-active')
    await expectRows({ ...affected, Camera: 'Allowed here · Couldn’t verify macOS access' })
    checks.unavailableStillDenied = await run('navigator.permissions.query({name:"camera"}).then(p => p.state === "denied")')
    await change('browser.setPermission', { origin: base, permission: 'camera', setting: 'block' })
    await expectRows({ ...affected, Camera: 'Blocked' })
    checks.siteBlockRemovesSystemStatus = (await permissions()).some(row => row.permission === 'camera' && row.setting === 'block' && !row.systemStatus)
    await change('browser.setPermission', { origin: base, permission: 'camera', setting: 'allow' })
    await expectRows({ ...affected, Camera: 'Allowed here · Couldn’t verify macOS access' })
    if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, 'systemAccessStates.png'), await require('./capture-view.cjs')(view('overlay')))
    devices.camera = devices.microphone = access.location = access.notifications = 'granted'
    app.emit('did-become-active')
    await expectRows()
    checks.cardRefreshedInPlace = await ui('originalCard.isConnected') && await run('Notification.permission === "granted"')
    await invoke('overlay.close')
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    shell.openExternal = openExternal
    systemPreferences.getMediaAccessStatus = mediaStatus
    Object.assign(access, previous)
    server.close()
    server.closeAllConnections()
  }
}
