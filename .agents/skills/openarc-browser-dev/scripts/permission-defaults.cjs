const waitForStartup = require('./wait-for-startup.cjs')

// Disposable loopback origins only. Change site defaults without requesting the device.
module.exports = async (req) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('oa-isolated-test')) throw Error('Isolated development instance required')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (wc = shell) => invoke(wc, 'state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length || initial.settings.allowPopups || initial.settings.blockedPermissions.length) throw Error('Fresh profile required')
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await fn()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const loadedSessions = new WeakSet()
  const open = async (owner, url) => {
    const id = await invoke(owner, 'tab.new', { url })
    const page = await until(async () => webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1), 'tab')
    const loaded = () => !page.isLoading() && page.getURL() === url && (url.startsWith(settings) || page.getTitle() === 'Permission defaults')
    if (loadedSessions.has(page.session)) await until(loaded, url)
    else {
      await waitForStartup(url, loaded)
      loadedSessions.add(page.session)
    }
    return page
  }
  const privateShell = async () => {
    const prior = new Set(webContents.getAllWebContents())
    await invoke(shell, 'command.run', { id: 'window.incognito' })
    const owner = await until(() => webContents.getAllWebContents().find(w => !prior.has(w) && w.getURL().includes('view=shell') && !w.isLoading()), 'private window')
    await until(() => owner.executeJavaScript('!!window.openarc'), 'private bridge')
    await invoke(owner, 'overlay.close')
    return owner
  }
  const closePrivate = async owner => {
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === owner))
    win.close()
    await until(() => owner.isDestroyed(), 'private window close')
  }
  const imagesBlocked = async (owner, page) => {
    const tabId = Object.values((await state(owner)).tabs).find(t => t.webContentsId === page.id).id
    return (await invoke(owner, 'site.permissions', { tabId })).some(p => p.permission === 'images' && p.setting === 'block' && p.inherited)
  }
  const zoomed = (page, factor) => Math.abs(page.getZoomFactor() - factor) < 0.001
  const camera = page => page.executeJavaScript('navigator.permissions.query({name:"camera"}).then(p=>p.state)')
  const popup = (page, path) => page.executeJavaScript('!!window.open(' + JSON.stringify(path) + ')', false)
  const choose = async (page, index) => {
    const radios = 'document.querySelectorAll("main [role=radio]")'
    await until(() => page.executeJavaScript(radios + '.length === 2'), 'radio options')
    await page.executeJavaScript(radios + '[' + index + '].click()')
    await until(() => page.executeJavaScript(radios + '[' + index + '].getAttribute("aria-checked") === "true"'), 'choice')
  }
  const server = req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Permission defaults</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const settings = 'openarc://browser-settings/privacy/content/'
  const checks = {}
  try {
    const regular = await open(shell, base + '/regular')
    const owner = await privateShell()
    const incognito = await open(owner, base + '/private')
    const session = incognito.session
    const normalZoom = regular.getZoomFactor()
    await invoke(owner, 'command.run', { id: 'zoom.in' })
    const privateZoom = incognito.getZoomFactor()
    const card = await open(owner, settings + 'camera')
    await choose(card, 1)
    await until(async () => await camera(incognito) === 'denied', 'private camera block')
    checks.regularUnchanged = await camera(regular) === 'prompt' && !(await state()).settings.blockedPermissions.length
    const second = await privateShell()
    const shared = await open(second, base + '/second')
    checks.sharedDefaults = shared.session === session && await camera(shared) === 'denied'
    checks.sharedZoom = privateZoom > normalZoom && zoomed(shared, privateZoom) && zoomed(regular, normalZoom)
    await invoke(card, 'browser.setContentDefault', { key: 'images', blocked: true })
    checks.sharedImages = await imagesBlocked(second, shared) && !await imagesBlocked(shell, regular)
    await card.loadURL(settings + 'popups')
    await choose(card, 0)
    checks.privatePopup = await popup(incognito, '/private-allowed') && await popup(shared, '/second-allowed')
    checks.regularPopup = !(await state()).settings.allowPopups && !await popup(regular, '/regular-blocked')
    await closePrivate(owner)
    const remaining = await open(second, base + '/remaining')
    checks.remainingOwner = remaining.session === session && await camera(remaining) === 'denied' && await popup(remaining, '/remaining-allowed')
    checks.remainingSettings = await imagesBlocked(second, remaining) && zoomed(remaining, privateZoom)
    await closePrivate(second)
    checks.closed = !(await state()).settings.allowPopups && !(await state()).settings.blockedPermissions.length
    const fresh = await privateShell()
    const separate = await open(fresh, base + '/fresh')
    checks.freshSession = separate.session !== session && !separate.session.isPersistent() && await camera(separate) === 'prompt' && !await popup(separate, '/fresh-blocked')
    checks.freshSettings = !await imagesBlocked(fresh, separate) && zoomed(separate, normalZoom)
    const other = await invoke(shell, 'profile.new', { name: 'Separate' })
    await invoke(shell, 'space.new', { name: 'Separate', profileId: other })
    const alternate = await open(shell, base + '/alternate')
    checks.alternateSession = alternate.session.isPersistent() && alternate.session !== regular.session &&
      Object.values((await state()).tabs).some(t => t.webContentsId === alternate.id && t.profileId === other)
    const prefs = await open(shell, settings + 'camera')
    checks.settingsSession = prefs.session === alternate.session
    await choose(prefs, 1)
    await until(async () => await camera(alternate) === 'denied', 'profile block')
    await prefs.loadURL(settings + 'popups')
    await choose(prefs, 0)
    checks.otherProfile = await popup(alternate, '/alternate-allowed') && (await state()).profiles.find(p => p.id === other)?.allowPopups
    checks.primary = await camera(regular) === 'prompt' && !(await state()).settings.allowPopups && !(await state()).settings.blockedPermissions.length
    const inherited = await privateShell()
    const fromAlternate = await open(inherited, base + '/inherited')
    checks.privateUsesSource = fromAlternate.session !== separate.session && fromAlternate.session !== alternate.session && await camera(fromAlternate) === 'denied' && await popup(fromAlternate, '/inherited-allowed')
    checks.privateStillUnchanged = await camera(separate) === 'prompt' && !await popup(separate, '/still-blocked')
    await prefs.loadURL(settings + 'camera')
    await choose(prefs, 0)
    checks.reset = await until(async () => await camera(alternate) === 'prompt', 'profile reset')

    // Leave a card open in a second regular window while the first changes the same profile.
    await prefs.loadURL(settings + 'popups')
    await choose(prefs, 1)
    const before = new Set(webContents.getAllWebContents())
    await invoke(shell, 'app.newWindow', {})
    const peer = await until(() => webContents.getAllWebContents().find(w => !before.has(w) && w.getURL().includes('view=shell') && !w.isLoading()), 'second regular window')
    await invoke(peer, 'overlay.close')
    const live = await open(peer, base + '/live-card')
    if (live.session !== prefs.session) throw Error('Card opened in another profile')
    const tabId = Object.values((await state(peer)).tabs).find(t => t.webContentsId === live.id).id
    checks.cardBlockedPopup = !await popup(live, '/blocked-before-settings')
    const controls = () => invoke(peer, 'overlay.open', { kind: 'siteControls', tabId, anchor: { x: 200, y: 62, width: 26, height: 28 } })
    await controls()
    const overlay = await until(() => webContents.getAllWebContents().find(w => !before.has(w) && w.getURL().includes('view=overlay') && !w.isLoading()), 'second regular overlay')
    const ui = js => overlay.executeJavaScript(js)
    const popups = 'Pop-ups and Redirects'
    await ui(`Boolean(window.row = label => [...document.querySelectorAll('button')].find(b => b.innerText.trim().split('\\n')[0] === label))`)
    const status = (label, value) => until(() => ui('row(' + JSON.stringify(label) + ')?.innerText.trim().split("\\n").at(-1) === ' + JSON.stringify(value)), label + ' ' + value)
    await status(popups, 'Blocked by default')
    await ui('Boolean(window.originalPopup = row(' + JSON.stringify(popups) + '))')
    await choose(prefs, 0)
    await status(popups, 'Allowed')
    checks.defaultChangedInPlace = await ui('originalPopup.isConnected')
    const save = (permission, setting) => invoke(prefs, 'browser.setPermission', { origin: base, permission, setting })
    await save('popups', 'block')
    await status(popups, 'Blocked')
    await save('popups', 'ask')
    await status(popups, 'Allowed')
    await save('automaticDownloads', 'block')
    await status('Automatic Downloads', 'Blocked')
    await ui(`(window.downloadRow = row('Automatic Downloads')).focus()`)
    await save('automaticDownloads', 'ask')
    await status('Automatic Downloads', 'Ask')
    checks.rowRetained = await ui('downloadRow.isConnected && document.activeElement === downloadRow')
    await prefs.loadURL(settings + 'camera')
    await choose(prefs, 1)
    await status('Camera', 'Blocked by default')
    checks.cameraDefaultScoped = await camera(live) === 'denied' && await camera(regular) === 'prompt' && await camera(separate) === 'prompt'
    await choose(prefs, 0)
    await status('Camera', 'Ask')
    await controls()
    await until(() => ui('!originalPopup.isConnected'), 'fresh card')
    await status(popups, 'Allowed')
    checks.freshPopupAgrees = await popup(live, '/allowed-after-settings')
    checks.privateSnapshot = await camera(fromAlternate) === 'denied' && await camera(separate) === 'prompt'
    const alternateSession = fromAlternate.session
    await closePrivate(inherited)
    const reopened = await open(await privateShell(), base + '/reopened')
    checks.alternateReset = reopened.session !== alternateSession && reopened.session !== separate.session && await camera(reopened) === 'prompt'
    const primaryPeer = await open(fresh, base + '/primary-peer')
    checks.primaryStillOpen = primaryPeer.session === separate.session && !await popup(primaryPeer, '/primary-blocked')
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
  }
}
