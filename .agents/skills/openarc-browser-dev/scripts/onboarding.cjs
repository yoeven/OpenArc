// Run via main-eval in an isolated, fresh profile with onboarding still enabled.
// Import and default-browser actions must be intercepted before clicking either control.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  const fs = req('node:fs')
  const file = req('node:path').join(app.getPath('userData'), 'state.json')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Must isolate')
  const find = view => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + view))
  const owner = wc => BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const delay = ms => new Promise(done => setTimeout(done, ms))
  const until = async (check, name) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return true
      await delay(60)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const ready = async view => {
    const wc = find(view)
    return wc && !wc.isLoading() && wc.executeJavaScript('!!window.openarc?.invoke')
  }
  await until(async () => await ready('shell') && await ready('overlay'), 'onboarding shell and overlay')
  const shell = find('shell')
  const overlay = find('overlay')
  const win = owner(shell)
  const state = () => invoke(shell, 'state.get')
  const command = id => invoke(shell, 'command.run', { id })
  const ui = async code => {
    // Electron replaces uncaught renderer errors with the generic "Script failed to execute".
    const result = await shell.executeJavaScript(`(() => {
      try { return { value: (${code}) } }
      catch (error) { return { error: error.message } }
    })()`)
    if (result.error) throw Error('Onboarding renderer failed: ' + result.error)
    return result.value
  }
  const before = await state()
  if (before.settings.onboarded || before.settings.onboarding || Object.keys(before.tabs).length) throw Error('Must start fresh')
  const checks = {}
  const capture = async name => {
    if (dir) fs.writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(shell))
  }
  const click = async label => {
    await ui(`(() => {
      const label = ${JSON.stringify(label)}
      const dialog = document.querySelector('dialog:modal')
      const button = label === 'theme'
        ? dialog.querySelector('button[aria-label^="Theme "][aria-pressed="false"]')
        : [...dialog.querySelectorAll('button')].find(b => b.textContent.trim() === label && !b.closest('[inert]'))
      if (!button || button.disabled) throw Error('Unavailable ' + label)
      button.scrollIntoView({ block: 'nearest', behavior: 'instant' })
      const r = button.getBoundingClientRect()
      const stop = dialog.querySelector('[role=progressbar]').getBoundingClientRect()
      const clip = button.closest('section')?.getBoundingClientRect()
      if (r.bottom + 8 > stop.top || (clip && (r.top < clip.top + 4 || r.bottom > clip.bottom - 4))) throw Error('Missing focus margin on ' + label)
      if (!button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) throw Error('Clipped ' + label)
      button.click()
    })()`)
    await delay(380)
  }
  const key = async (keyCode, modifiers = []) => {
    shell.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter') shell.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
    shell.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await delay(120)
  }
  const heading = text => ui('document.querySelector("dialog:modal h1")?.textContent.includes(' + JSON.stringify(text) + ')')
  const layout = () => ui(`(() => {
    const dialog = document.querySelector('dialog:modal')
    const drag = dialog.querySelector('.drag').getBoundingClientRect()
    const heading = dialog.querySelector('h1').parentElement.getBoundingClientRect()
    const body = dialog.querySelector('section')?.getBoundingClientRect()
    const progress = dialog.querySelector('[role=progressbar]').getBoundingClientRect()
    const actions = [...dialog.querySelectorAll('button')].filter(button => !button.closest('section'))
    return heading.top > drag.bottom && (!body || body.top > heading.bottom) && actions.length > 0 && actions.every(button => {
      const r = button.getBoundingClientRect()
      return r.top > (body ?? heading).bottom && r.bottom + 8 <= progress.top && r.left >= 0 && r.right <= innerWidth
    })
  })()`)
  const visibleInStep = selector => ui(`(() => {
    const body = document.querySelector('dialog:modal section')
    const clip = body.getBoundingClientRect()
    const targets = [...body.querySelectorAll(${JSON.stringify(selector)})]
    return targets.length > 0 && targets.every(target => {
      const r = target.getBoundingClientRect()
      return r.top >= clip.top + 4 && r.bottom <= clip.bottom - 4 && r.left >= clip.left + 4 && r.right <= clip.right - 4
    })
  })()`)
  const saved = check => until(() => fs.existsSync(file) && check(JSON.parse(fs.readFileSync(file)).settings), 'saved onboarding progress')
  const size = win.getSize()
  let intercepted = false
  let completeImport
  try {
    win.setSize(...win.getMinimumSize())
    await until(() => heading('Welcome'), 'welcome')
    if (!await ui('!!document.querySelector("dialog:modal [role=progressbar]")')) throw Error('Missing onboarding progress bar. Verify out/ was rebuilt with the current onboarding renderer.')
    await delay(450)
    checks.welcomeLayout = await layout()
    checks.welcomeIcon = await ui('[...document.querySelectorAll("dialog:modal img")].every(i => i.complete && i.naturalWidth === 1024) && !!document.querySelector("dialog:modal [data-foil]")')
    checks.welcome = await ui('document.querySelector("dialog:modal").contains(document.activeElement)')
    await key('Escape')
    checks.stillWelcome = await heading('Welcome')
    await key('T', ['meta'])
    await key('L', ['meta'])
    await command('tab.new')
    await command('tab.openLocation')
    checks.noSetupPicker = !owner(overlay) && await heading('Welcome')
    for (const mods of [[], ['shift']]) {
      await key('Tab', mods)
      checks[mods.length ? 'reverseTab' : 'tab'] = await ui('document.activeElement.closest("dialog:modal") !== null && document.activeElement.innerText.trim() === "Get started"')
    }
    await key('Enter')
    await until(() => heading('Pick a color'), 'keyboard start')
    await delay(300)
    checks.themeAdvice = await ui('document.querySelector("dialog:modal").innerText.includes("right-click the Space and choose Edit Theme Color")')
    checks.themeChoicesVisible = await visibleInStep('button[aria-pressed]')
    shell.sendInputEvent({ type: 'mouseWheel', x: 320, y: 160, deltaX: 0, deltaY: -460, canScroll: true })
    checks.scrolled = await until(() => ui('document.querySelector("dialog:modal section").scrollTop > 0'), 'scrollable theme picker')
    checks.scrolledLayout = await layout()
    await key('Escape')
    await until(() => heading('Welcome'), 'Escape to go back')
    await click('Get started')
    await click('theme')
    const selection = () => ui('document.querySelector(\'dialog:modal button[aria-pressed="true"]\')?.getAttribute("aria-label")')
    const chosen = await selection()
    const theme = (await state()).spaces[0].theme
    checks.themeChanged = JSON.stringify(theme) !== JSON.stringify(before.spaces[0].theme)
    checks.themeLayout = await layout()
    checks.themeChoicesSelected = await visibleInStep('button[aria-pressed]')
    await capture('onboarding-theme')
    checks.savedTheme = await saved(s => s.onboarding?.step === 'theme')
    shell.reload()
    await until(() => !shell.isLoading() && heading('Pick a color'), 'resume theme')
    checks.themeRestored = !!chosen && await selection() === chosen
    await click('Continue')
    checks.importLayout = await layout()
    await click('Skip')
    checks.skippedImport = await heading('default browser') && !(await state()).settings.onboarding.imported.length

    let importCount = 0
    let keychainDenied = true
    let defaultCount = 0
    shell.ipc.handle('action', async (_, action, payload) => {
      if (action === 'onboarding.probe') return 'intercepted'
      if (action === 'app.importAccess') return { granted: true }
      if (action === 'app.importProfiles') return [{ id: 'Default', name: 'Default' }]
      if (action === 'app.importBackup') return null
      if (action === 'app.importPreview') {
        const isArc = payload.source === 'arc' || payload.source === 'arcmod'
        return {
          found: true,
          source: payload.source,
          sourceRunning: false,
          keychainService: isArc ? 'Arc Safe Storage' : 'Chrome Safe Storage',
          spaces: isArc ? 1 : 0,
          pinnedTabs: isArc ? 3 : 0,
          todayTabs: isArc ? 1 : 0,
          bookmarks: isArc ? 0 : 3,
          history: true,
          cookies: 2,
          passwords: 1,
          siteData: false,
          settings: isArc
        }
      }
      if (action === 'app.setDefaultBrowser') {
        defaultCount++
        return false
      }
      if (action === 'app.import') {
        if (payload.source === 'chrome' && keychainDenied) return { bookmarks: 3, history: 1, keychainDenied, error: 'Fixture Keychain access declined' }
        if (payload.source === 'chrome') return { bookmarks: 3, error: 'Fixture history failed' }
        importCount++
        if (importCount === 1) return { error: 'Fixture import failed' }
        return new Promise(resolve => { completeImport = resolve })
      }
      if (action === 'state.get' || (action === 'settings.update' && payload?.onboarding)) return invoke(overlay, action, payload)
      throw Error('Unexpected onboarding action ' + action)
    })
    intercepted = true
    if (await invoke(shell, 'onboarding.probe') !== 'intercepted') throw Error('Refusing real browser operations')
    if (!before.isDefaultBrowser) {
      await click('Set as default')
      checks.declinedDefault = defaultCount === 1 && await heading('default browser') && await ui('!!document.querySelector("dialog:modal [role=alert]")')
      checks.defaultLayout = await layout()
    }
    await click('Not now')
    checks.skippedDefault = await heading('shortcuts') && (await state()).isDefaultBrowser === before.isDefaultBrowser
    checks.shortcutLayout = await layout()
    await click('Back')
    await click('Back')
    await click('Arc')
    await click('Import')
    checks.retry = await ui('document.querySelector("dialog:modal [role=status]")?.innerText.includes("Fixture import failed")')
    await click('Arc')
    await click('Import')
    await until(() => !!completeImport, 'mocked import')
    await key('Escape')
    checks.busy = await ui('document.querySelector("dialog:modal h2")?.textContent.includes("Bring your Arc to OpenArc")') && await ui('!document.querySelector("dialog:modal button:enabled")')
    completeImport({ bookmarks: 3, spaces: 1, tabs: 1, settings: 1, history: 2 })
    await until(() => ui('document.querySelector("dialog:modal [role=status]")?.innerText.includes("3 pinned tabs")'), 'mocked import report')
    checks.noDuplicate = importCount === 2 && await ui('[...document.querySelectorAll("dialog:modal button:disabled")].some(b => b.innerText === "Arc imported")')
    await click('Chrome')
    await click('Import')
    await until(() => ui('document.querySelector("dialog:modal [role=status]")?.innerText.includes("Keychain access declined")'), 'declined Keychain report')
    // Skipped sign-ins must stay available to try again.
    checks.keychainRetry = await ui('[...document.querySelectorAll("dialog:modal button:enabled")].some(b => b.innerText === "Chrome")')
    keychainDenied = false
    await click('Chrome')
    await click('Import')
    checks.partialImport = await ui('document.querySelector("dialog:modal [role=status]")?.innerText.includes("Fixture history failed") && [...document.querySelectorAll("dialog:modal button:disabled")].some(b => b.innerText === "Chrome imported")')
    checks.statusLayout = await layout()
    checks.statusVisible = await visibleInStep('[role=status]')
    shell.ipc.removeHandler('action')
    intercepted = false
    checks.savedImport = await saved(s => s.onboarding?.step === 'import' && s.onboarding.imported.join() === 'arc,chrome')
    await invoke(shell, 'settings.update', { searchSuggestions: !before.settings.searchSuggestions })
    await invoke(shell, 'browser.resetSettings')
    const reset = (await state()).settings
    checks.resetKeepsProgress = reset.searchSuggestions === before.settings.searchSuggestions && !reset.onboarded && reset.onboarding?.step === 'import' && reset.onboarding.imported.join() === 'arc,chrome'
    shell.reload()
    await until(() => !shell.isLoading() && heading('Bring your stuff'), 'resume completed import')
    checks.importRestored = await ui('[...document.querySelectorAll("dialog:modal button:disabled")].some(b => b.innerText === "Arc imported")')
    const folderId = await invoke(shell, 'folder.new', { spaceId: before.spaces[0].id, name: 'Imported bookmarks', tabIds: [] })
    await key('Z', ['meta'])
    await command('tab.undo')
    await command('space.new')
    const resumed = await state()
    checks.importProtected = !!resumed.folders[folderId] && resumed.canUndo && resumed.spaces.length === 1 && !owner(overlay) && await heading('Bring your stuff')
    await click('Continue')
    await click('Not now')

    await command('window.incognito')
    const privateShell = () => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell'))
    await until(async () => privateShell() && !privateShell().isLoading() && await privateShell().executeJavaScript('!!window.openarc'), 'Incognito')
    const incognito = privateShell()
    await invoke(incognito, 'overlay.close')
    const id = await invoke(incognito, 'tab.new', { url: 'openarc://history/' })
    const visible = async () => {
      const tab = (await invoke(incognito, 'state.get')).tabs[id]
      return owner(incognito).contentView.children.some(v => v.webContents?.id === tab?.webContentsId && v.getVisible() && v.getBounds().width > 1)
    }
    checks.privateBeforeFinish = await until(visible, 'visible Incognito page during setup')
    await click('Start browsing')
    const after = await state()
    checks.finished = after.settings.onboarded && !after.settings.onboarding && after.isDefaultBrowser === before.isDefaultBrowser && after.spaces.length === 1
    checks.savedFinish = await saved(s => s.onboarded && !s.onboarding)
    checks.commandBar = await until(() => overlay.executeJavaScript('!!document.querySelector("input")'), 'Command Bar after setup')
    checks.privateAfterFinish = await visible()
    checks.noHiddenDialog = await ui('!document.querySelector("dialog:modal")')
    await invoke(shell, 'overlay.close')
    await until(() => !owner(overlay), 'dismiss first picker')
    await command('tab.undo')
    checks.undoAfterSetup = await until(async () => !(await state()).folders[folderId], 'Undo after setup')
    await command('tab.new')
    checks.newTabAfterSetup = await until(() => owner(overlay) === win && overlay.executeJavaScript('!!document.querySelector("input")'), 'new tab after setup')
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), minimumSize: win.getSize() }
  } finally {
    completeImport?.({ error: 'Test stopped' })
    if (intercepted) shell.ipc.removeHandler('action')
    if (!win.isDestroyed()) win.setSize(...size)
  }
}
