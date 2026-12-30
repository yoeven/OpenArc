// Synthetic pages in a disposable macOS profile, with no OS appearance changes.
module.exports = async (req, dir) => {
  const { app, webContents, nativeTheme, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires a fresh isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const shot = async (wc, name) => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(wc))
  }
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires a blank profile')
  const checks = {}
  const samples = {}
  const host = '127.0.0.1'
  const server = req('node:http').createServer((q, r) => q.url === '/failed' ? q.socket.destroy() : r.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Scale test</title><main>Body text</main>'))
  await new Promise(resolve => server.listen(0, host, resolve))
  const base = 'http://' + host + ':' + server.address().port
  const add = async (path, wc = shell) => {
    const url = path.startsWith('/') ? base + path : path
    const id = await invoke(wc, 'tab.new', { url })
    const page = await until(async () => webContents.fromId((await invoke(wc, 'state.get')).tabs[id]?.webContentsId ?? -1), 'tab')
    page.setBackgroundThrottling(false)
    await until(() => !page.isLoadingMainFrame() && page.getURL() === url, url)
    await wait(150)
    return { id, page, wc }
  }
  const command = (id, wc = shell) => invoke(wc, 'command.run', { id })
  const measure = async (name, tab, expected) => {
    await wait(130)
    const fact = tab.page.getZoomFactor()
    const stored = (await invoke(tab.wc, 'state.get')).tabs[tab.id].zoom
    samples[name] = [expected, fact, stored].map(x => typeof x === 'number' ? +x.toFixed(4) : x)
    checks[name] = Math.abs(fact - expected) < 0.001 && Math.abs(stored - expected) < 0.001
  }
  try {
    const first = await add('/first')
    await measure('initial', first, 1)
    await command('zoom.in')
    await measure('zoom110', first, 1.1)
    await command('zoom.in')
    await measure('zoom125', first, 1.25)
    await command('zoom.reset')
    await measure('reset', first, 1)
    await act('settings.update', { defaultZoom: 1.1 })
    await measure('liveDefault', first, 1.1)
    const same = await add('/second')
    await measure('newDefault', same, 1.1)
    await act('settings.update', { defaultZoom: 1.25 })
    await measure('liveDefaultTwice', same, 1.25)
    await measure('liveDefaultBackground', first, 1.25)
    await command('zoom.reset')
    await measure('returnDefault', first, 1.25)
    await act('settings.update', { defaultZoom: 1.1 })
    await command('zoom.reset')
    await command('zoom.out')
    await measure('explicit100', first, 1)
    await act('settings.update', { defaultZoom: 1.25 })
    await measure('keepExplicit100', first, 1)
    const profileId = await act('profile.new', { name: 'Other profile' })
    const otherSpace = await act('space.new', { name: 'Other Space', profileId })
    const other = await add('/third')
    await measure('differentProfileDefault', other, 1.25)
    await command('zoom.in')
    await measure('differentProfileZoom', other, 1.5)
    await measure('differentProfileIsolation', first, 1)
    await act('space.activate', { spaceId: initial.spaces[0].id })
    await command('zoom.reset')
    await measure('resetIsolation', other, 1.5)
    await measure('sameHostReset', same, 1.25)
    await command('zoom.in')
    await act('browser.resetSettings')
    await measure('settingsReset', first, 1)
    await measure('resetPreservesOtherProfile', other, 1.5)
    await act('space.activate', { spaceId: otherSpace })
    await command('zoom.out')
    await measure('otherProfileStepDown', other, 1.25)
    await act('space.activate', { spaceId: initial.spaces[0].id })
    await command('zoom.in')
    await measure('anotherProfileUnchanged', other, 1.25)
    await act('space.activate', { spaceId: otherSpace })
    await act('browser.resetSettings')
    await measure('otherProfileReset', other, 1)
    await measure('resetPreservesDefault', first, 1.1)
    await act('space.activate', { spaceId: initial.spaces[0].id })
    const alt = await add(base.replace(host, 'localhost') + '/split')
    await act('split.add', { tabId: first.id, withTabId: alt.id, direction: 'row' })
    await wait(350)
    await act('tab.activate', { tabId: alt.id })
    await command('zoom.out')
    await measure('splitFocusedHost', alt, 0.9)
    await measure('splitUnfocusedHost', first, 1.1)
    await act('tab.activate', { tabId: first.id })
    await command('zoom.reset')
    await measure('splitOtherFocused', first, 1)
    await measure('splitBackgroundOther', alt, 0.9)
    await measure('sameHostUpdated', same, 1)
    await act('settings.update', { defaultZoom: 1.2 })
    await measure('customDefault', first, 1.2)
    await command('zoom.in')
    await measure('customNext', first, 1.25)
    await command('zoom.out')
    await measure('customDown', first, 1.2)
    await act('settings.update', { defaultZoom: 1 })
    await measure('customBackToDefault', first, 1)
    await act('settings.update', { fontSize: 20 })
    await wait(300)
    checks.liveFont = await first.page.executeJavaScript('getComputedStyle(document.body).fontSize') === '20px'
    await act('settings.update', { fontSize: 16 })
    await wait(300)
    checks.restoreFont = await first.page.executeJavaScript('getComputedStyle(document.body).fontSize') === '16px'
    const palette = (page = first.page) => page.executeJavaScript('getComputedStyle(document.documentElement).getPropertyValue("--arc-palette-maxContrastColor").trim()')
    await command('appearance.light')
    await wait(300)
    const light = await palette()
    await command('appearance.dark')
    await wait(300)
    const dark = await palette()
    samples.palette = [light, dark]
    checks.spacePaletteCommands = light === '#000000' && dark === '#ffffff'
    await act('settings.update', { shareThemeData: false })
    await wait(300)
    checks.stopsSharingPalette = !await palette()
    await act('settings.update', { shareThemeData: true })
    await wait(300)
    checks.resumesSharingPalette = await palette() === '#ffffff'
    await act('app.newWindow', { incognito: true })
    const privateShell = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoadingMainFrame()), 'private window')
    await wait(550)
    await command('appearance.light', privateShell)
    await wait(160)
    checks.privateLeavesSpaceTheme = (await state()).spaces[0].theme.mode === 'dark'
    const inc = await add('/private', privateShell)
    await command('zoom.in', privateShell)
    const incTwin = await add('/private-twin', privateShell)
    await measure('privateShared', incTwin, 1.1)
    await measure('privateIsolated', first, 1)
    await command('zoom.in')
    await command('zoom.in')
    await measure('regularSeparate', first, 1.25)
    await measure('privateUnaffected', inc, 1.1)
    await invoke(privateShell, 'browser.resetSettings')
    await measure('privateReset', incTwin, 1)
    await measure('preservedRegular', first, 1.25)
    await command('zoom.reset')
    await act('space.update', { spaceId: initial.spaces[0].id, theme: { ...initial.spaces[0].theme, mode: 'system' } })
    const settings = await add('openarc://browser-settings/appearance')
    await until(() => settings.page.executeJavaScript('!!document.querySelector("select")'), 'appearance')
    const failed = await add('/failed')
    await until(() => failed.page.executeJavaScript('!!document.querySelector(".code")'), 'network error controls')
    for (const appearance of ['dark', 'light', 'system']) {
      await act('settings.update', { appearance })
      await wait(350)
      const expected = nativeTheme.shouldUseDarkColors
      const modes = await Promise.all([first.page, settings.page, shell].map(view => view.executeJavaScript('matchMedia("(prefers-color-scheme: dark)").matches')))
      const error = await failed.page.executeJavaScript(`(() => {
        const button = document.querySelector('button')
        button.focus()
        const style = getComputedStyle(document.body)
        return { fg: style.color, bg: style.backgroundColor, focused: document.activeElement === button }
      })()`)
      if (appearance !== 'system') await shot(failed.page, 'error-' + appearance)
      samples['error' + appearance] = error
      checks['error' + appearance] = error.focused && error.bg === (expected ? 'rgb(32, 33, 36)' : 'rgb(255, 255, 255)')
      samples['systemPalette' + appearance] = await palette()
      checks['systemPalette' + appearance] = samples['systemPalette' + appearance] === (expected ? '#ffffff' : '#000000')
      samples[appearance] = [expected, ...modes]
      checks[appearance] = nativeTheme.themeSource === appearance && modes.every(dark => dark === expected)
    }
    const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
    win.setSize(...win.getMinimumSize())
    await act('settings.update', { defaultZoom: 5 })
    await measure('maxZoom', failed, 5)
    await command('zoom.in')
    await measure('maxLimit', failed, 5)
    await wait(450)
    samples.errorDimensions = await failed.page.executeJavaScript('[innerWidth, document.documentElement.scrollWidth]')
    samples.errorButtons = await failed.page.executeJavaScript(`(() => {
      const button = document.querySelector('button')
      button.focus()
      button.scrollIntoView({ block: 'center' })
      const r = button.getBoundingClientRect()
      return [r.x, r.right, innerWidth, r.width]
    })()`)
    await shot(failed.page, 'error-500')
    checks.buttonFits = samples.errorButtons[0] >= -0.5 && samples.errorButtons[1] <= samples.errorButtons[2] + 0.5
    checks.errorFits = samples.errorDimensions[0] === samples.errorDimensions[1]
    await act('settings.update', { defaultZoom: 0.25 })
    await command('zoom.out')
    await measure('minLimit', failed, 0.25)

    await command('appearance.dark')
    await act('space.activate', { spaceId: otherSpace })
    await act('tab.activate', { tabId: other.id })
    await command('appearance.light')
    await act('app.newWindow', { incognito: false })
    const twin = await until(() => webContents.getAllWebContents().find(w => w !== shell && w !== privateShell && w.getURL().includes('view=shell') && !w.isLoadingMainFrame()), 'second regular window')
    await wait(550)
    await invoke(twin, 'space.activate', { spaceId: otherSpace })
    await invoke(twin, 'tab.activate', { tabId: other.id })
    const copy = await until(() => webContents.getAllWebContents().find(w => w !== other.page && w.getURL() === base + '/third' && !w.isLoadingMainFrame()), 'second regular document')
    await until(() => palette(copy), 'copy palette')
    checks.regularCopyPalette = await palette(copy) === '#000000' && await palette(inc.page) === '#ffffff'
    for (const mode of ['dark', 'light']) {
      await command('appearance.' + mode)
      await wait(300)
      checks['bothCopies' + mode] = await palette(other.page) === (mode === 'dark' ? '#ffffff' : '#000000') && await palette(copy) === await palette(other.page)
    }
    const fav = await add('/favorite')
    await act('tab.favorite', { tabId: fav.id })
    await fav.page.loadURL(base + '/favorite-reload')
    await until(() => palette(fav.page), 'favorite palette')
    checks.favoriteProfilePalette = await palette(fav.page) === '#000000'
    await act('space.new', { name: 'Sibling', profileId })
    await command('appearance.dark')
    await act('tab.activate', { tabId: fav.id })
    await wait(300)
    checks.favoriteSiblingPalette = await palette(fav.page) === '#ffffff'
    await act('space.activate', { spaceId: otherSpace })
    await act('tab.activate', { tabId: fav.id })
    await wait(300)
    checks.favoriteReturnPalette = await palette(fav.page) === '#000000'
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
  }
}
