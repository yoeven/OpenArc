// Synthetic loopback pages in one empty bg-instance.mjs profile.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Requires an isolated development instance')
  const fs = req('node:fs')
  const path = req('node:path')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (wc = shell) => invoke(wc, 'state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length || Object.keys(initial.settings.siteZoom).length) throw Error('Requires a fresh profile')
  const until = async (test, label) => {
    for (let i = 0; i < 140; i++) {
      const result = await test()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const host = '127.0.0.1'
  const server = req('node:http').createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Zoom fixture</title>'))
  await new Promise(resolve => server.listen(0, host, resolve))
  const base = 'http://' + host + ':' + server.address().port
  const url = 'chrome://settings/content/zoomLevels'
  const open = async (address, owner = shell) => {
    const id = await invoke(owner, 'tab.new', { url: address })
    const wc = await until(async () => {
      const page = webContents.fromId((await state(owner)).tabs[id]?.webContentsId ?? -1)
      return page && (address === url ? page.getURL().startsWith('openarc://browser-settings/') : page.getURL() === address) && !page.isLoadingMainFrame() && page
    }, address)
    wc.setBackgroundThrottling(false)
    return { id, wc, owner }
  }
  const command = (id, owner = shell) => invoke(owner, 'command.run', { id })
  const levels = page => invoke(page, 'browser.zoomLevels')
  const zoom = async (tab, expected) => Math.abs(tab.wc.getZoomFactor() - expected) < 0.001 && (await state(tab.owner)).tabs[tab.id].zoom === expected
  const button = label => '[...document.querySelectorAll("button")].find(b => (b.title || b.innerText.trim()) === ' + JSON.stringify(label) + ')'
  const press = async (page, label) => {
    await until(() => page.executeJavaScript('!!' + button(label) + '?.getClientRects().length'), label)
    await page.executeJavaScript(button(label) + '.click()')
  }
  const empty = page => page.executeJavaScript('document.body.innerText.includes("No sites have been zoomed in or out")')
  const row = (page, factor) => page.executeJavaScript(button('Remove zoom level for ' + host) + '?.parentElement.parentElement.innerText.includes(' + JSON.stringify(factor + '%') + ')')
  const saved = () => {
    const file = path.join(app.getPath('userData'), 'state.json')
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  try {
    await invoke(shell, 'settings.update', { defaultZoom: 1.1 })
    const first = await open(base + '/first')
    await command('zoom.in')
    const twin = await open(base + '/sibling')
    const source = await open('view-source:' + base + '/first')
    checks.sourceInitial = await zoom(source, 1.25)
    await invoke(shell, 'settings.update', { defaultZoom: 0.9 })
    checks.sourceKeepsOverride = await zoom(source, 1.25) && await zoom(first, 1.25)
    await invoke(shell, 'settings.update', { defaultZoom: 1.1 })
    await command('zoom.in')
    checks.sourceUpdatesSite = await zoom(source, 1.5) && await zoom(first, 1.5) && await zoom(twin, 1.5)
    await command('zoom.out')
    const closed = await open(base.replace(host, 'localhost') + '/closed')
    await command('zoom.out')
    await invoke(shell, 'tab.close', { tabId: closed.id })
    await until(async () => !(await state()).tabs[closed.id], 'closed site')
    const prefs = await open(url)
    const page = prefs.wc
    await until(() => row(page, 125), 'deep link to zoom levels')
    checks.deepLink = page.session === first.wc.session && await page.executeJavaScript('document.querySelector("h3")?.innerText === "Zoom levels"')
    checks.closedSite = JSON.stringify(await levels(page)) === JSON.stringify([{ host, zoom: 1.25 }, { host: 'localhost', zoom: 1 }])
    if (dir) fs.writeFileSync(path.join(dir, 'zoom-levels.png'), await require('./capture-view.cjs')(page))
    await press(page, 'Back')
    await press(page, 'Additional content settings')
    await press(page, 'Zoom levels')
    await until(() => row(page, 125), 'site settings link')
    checks.contentRow = page.getURL().endsWith('/privacy/content/zoomLevels')
    await page.loadURL('openarc://browser-settings/privacy?search=zoom%20levels')
    await press(page, 'Zoom levels')
    await until(() => row(page, 125), 'settings search')
    checks.search = page.getURL().endsWith('/privacy/content/zoomLevels')
    await invoke(shell, 'tab.activate', { tabId: first.id })
    await command('zoom.in')
    await until(() => row(page, 150), 'live refresh in background settings tab')
    checks.live = await zoom(twin, 1.5)
    checks.siteUpdatesSource = await zoom(source, 1.5)
    await invoke(shell, 'tab.activate', { tabId: prefs.id })
    await page.loadURL(page.getURL())
    await until(() => row(page, 150), 'reloaded settings')
    for (const invalid of [null, {}, { host: '' }, { host: ['localhost'] }, { host: '__proto__' }, { host: host + ':80' }]) await invoke(page, 'browser.resetZoom', invalid)
    checks.invalidResets = (await levels(page)).length === 2 && await zoom(first, 1.5)
    await page.executeJavaScript(button('Remove zoom level for localhost') + '.focus()')
    await press(page, 'Remove zoom level for localhost')
    await until(async () => (await levels(page)).length === 1, 'remove closed site')
    checks.focus = await page.executeJavaScript('document.activeElement === ' + button('Remove zoom level for ' + host))
    checks.onlyClosed = await zoom(first, 1.5) && await row(page, 150)
    const profileId = await invoke(shell, 'profile.new', { name: 'Other zoom profile' })
    await invoke(shell, 'space.new', { name: 'Other zoom space', profileId })
    const other = await open(base + '/other')
    await command('zoom.out')
    const secondary = (await open(url)).wc
    await until(() => row(secondary, 100), 'second profile zoom')
    await invoke(secondary, 'settings.update', { siteZoom: {} })
    const hidden = async wc => {
      const value = await state(wc)
      return !Object.keys(value.settings.siteZoom).length && value.profiles.every(profile => !profile.siteZoom)
    }
    checks.hiddenHosts = await hidden(shell) && await hidden(secondary)
    checks.noLegacyOverwrite = (await levels(page))[0]?.zoom === 1.5 && (await levels(secondary))[0]?.zoom === 1
    await invoke(secondary, 'browser.resetZoom', { host, profileId: initial.profiles[0].id })
    await until(() => empty(secondary), 'second profile reset')
    checks.otherProfile = await zoom(other, 1.1) && await zoom(first, 1.5) && await row(page, 150)
    await invoke(shell, 'space.activate', { spaceId: initial.spaces[0].id })
    await invoke(shell, 'app.newWindow', { incognito: true })
    const privateShell = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoadingMainFrame()), 'private shell')
    const inc = await open(base + '/private', privateShell)
    await command('zoom.in', privateShell)
    const privatePage = (await open(url, privateShell)).wc
    await until(() => row(privatePage, 125), 'private zoom')
    checks.noPrivateHosts = await hidden(privateShell) && await hidden(privatePage)
    await until(() => saved()?.settings?.siteZoom?.[host] === 1.5, 'persistent profile zoom')
    checks.private = !privatePage.session.isPersistent() && await zoom(inc, 1.25) && await row(page, 150)
    await press(privatePage, 'Remove zoom level for ' + host)
    await until(() => empty(privatePage), 'empty private zoom levels')
    checks.privateReset = await zoom(inc, 1.1) && await zoom(twin, 1.5)
    checks.sourceIsolated = await zoom(source, 1.5)
    await press(page, 'Remove zoom level for ' + host)
    await until(() => empty(page), 'empty default zoom levels')
    await until(() => {
      const overrides = saved()?.settings?.siteZoom
      return overrides && !Object.hasOwn(overrides, host)
    }, 'removed saved zoom')
    checks.restored = await zoom(first, 1.1) && await zoom(twin, 1.1) && await zoom(inc, 1.1) && await zoom(other, 1.1)
    checks.sourceReset = await zoom(source, 1.1)
    checks.newTabDefault = await zoom(await open(base + '/after'), 1.1)
    return { checks, failed: Object.keys(checks).filter(k => checks[k] !== true) }
  } finally {
    server.close()
  }
}
