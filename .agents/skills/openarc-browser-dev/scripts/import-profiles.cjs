// Development only. All three import screens with mocked source aliases, ArcMod preview/consent, restart/backup and no OS actions.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(overlay, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.settings.onboarding || initial.profiles.length !== 1) throw Error('Requires a blank profile')
  const checks = {}
  const imports = []
  const previews = []
  const quits = []
  let relaunched = 0
  let showedBackup = 0
  let runningSource = null
  let storageFailure = false
  let signInsImported = false
  const retries = []
  const imported = (count, source, sourceProfile, what) => {
    const last = imports.at(-1)
    return imports.length === count && last.source === source && last.sourceProfile === sourceProfile &&
      (!what || (last.what.length === what.length && what.every(item => last.what.includes(item))))
  }
  let sourceChecks = 0
  let accessChecks = 0
  let accessDenied = false
  const privateImports = []
  let removal = 0
  const intercepted = []
  const browsers = {
    chrome: [{ id: 'Default', name: 'Personal' }, { id: 'Profile 2', name: 'Work' }, { id: 'Profile 4', name: 'Sample '.repeat(40) }],
    edge: [{ id: 'Default', name: 'Personal' }],
    brave: [{ id: 'Profile 1', name: 'Second' }]
  }
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await fn()
      if (result) return result
      await wait(55)
    }
    throw Error('Timed out waiting for ' + label)
  }
  let page = shell
  const ui = expr => page.executeJavaScript(expr)
  const probe = async () => {
    if (await invoke(page, 'fixture.import') !== 'mocked') throw Error('Refusing live imports')
  }
  const mock = async () => {
    page.ipc.handle('action', async (_event, action, payload) => {
      if (action === 'fixture.import') return 'mocked'
      if (action === 'history.list') return []
      if (action === 'browser.info') return { profileId: 'default', profileName: 'Fixture' }
      if (action === 'settings.context') return { profileId: 'default' }
      if (action === 'app.importBackup') return { path: '/tmp/pre-import-20261227-190000' }
      if (action === 'app.importShowBackup') {
        showedBackup++
        return true
      }
      if (action === 'app.retryStorageImport') {
        retries.push(payload.token)
        return { staged: payload.token === 'site-two' }
      }
      if (action === 'app.importRelaunch') {
        relaunched++
        return
      }
      if (action === 'app.importQuitSource') {
        quits.push(payload.source)
        runningSource = null
        return { closed: true, wasRunning: true }
      }
      if (action === 'app.importPreview') {
        previews.push(payload)
        const arc = payload.source === 'arc' || payload.source === 'arcmod'
        return {
          found: true,
          spaces: arc ? 3 : undefined,
          bookmarks: 5,
          tabs: arc ? 2 : payload.source === 'safari' ? undefined : 4,
          archivedTabs: arc ? 34 : undefined,
          extensions: arc ? 3 : undefined,
          profiles: arc ? 2 : 1,
          profileMatches: arc ? [
            { sourceName: 'Default', targetName: 'Default', isNew: false },
            { sourceName: 'Work', targetName: 'Work', isNew: true }
          ] : undefined,
          hasHistory: true,
          hasSettings: arc,
          cookies: 42,
          passwords: 7,
          hasSiteData: true,
          signInsImported,
          sourceRunning: runningSource === payload.source,
          keychainLabel: arc ? 'Arc Safe Storage' : 'Chrome Safe Storage'
        }
      }
      if (action === 'app.importAppearance') {
        privateImports.push([action, payload.profileId])
        return { added: 3 }
      }
      if (action === 'passwords.list') return { items: [{ id: 'entry', origin: 'https://display.test', username: 'Example user' }] }
      if (action === 'passwords.edit') return { item: { id: 'entry', origin: 'https://display.test', username: 'Updated user' } }
      if (action === 'passwords.remove') return payload.id === 'entry' && ++removal === 2
      if (action === 'app.importSources') {
        sourceChecks++
        return [...Object.keys(browsers), 'arc', 'arcmod']
      }
      if (action === 'app.importAccess') {
        accessChecks++
        return accessDenied ? { granted: false, error: 'Fixture access needed' } : { granted: true }
      }
      if (action === 'app.importProfiles') return browsers[payload.source]
      if (action === 'app.import') {
        imports.push(payload)
        if (storageFailure === 'partial') return {
          bookmarks: 0, history: 0, siteDataProfiles: 2, restartRequired: true,
          storageFailures: [
            { token: 'site-one', label: 'https://photos.example.test', profile: 'Default', reason: 'Could not copy' },
            { token: 'site-two', label: 'https://files.example.test', profile: 'Work', reason: 'Could not copy' }
          ]
        }
        if (storageFailure && payload.what.includes('siteData')) return { bookmarks: 0, history: 0, error: 'Could not copy website data. Close ArcMod, check available disk space and try again.' }
        const extras = {
          ...(payload.what.includes('cookies') ? { cookies: 42 } : {}),
          ...(payload.what.includes('passwords') ? { passwords: 7, passwordsSkipped: 2 } : {}),
          ...(payload.what.includes('archive') ? { archivedTabs: 34 } : {}),
          ...(payload.what.includes('extensions') ? { extensions: 2, extensionsSkipped: 1 } : {}),
          ...(payload.what.includes('siteData') ? { siteDataProfiles: payload.source === 'arcmod' ? 2 : 1, restartRequired: true } : {})
        }
        if (payload.source === 'arc' || payload.source === 'arcmod') return { spaces: 1, mergedSpaces: 2, bookmarks: 3, tabs: 1, history: 1, settings: 1, shortcuts: 1, ...extras }
        return { bookmarks: 2, history: 1, ...(payload.what.includes('tabs') ? { tabs: 4 } : {}), ...extras }
      }
      if (action === 'state.get' || action === 'layout.slots' || (action === 'settings.update' && payload.onboarding)) return act(action, payload)
      throw Error('Unexpected action ' + action)
    })
    intercepted.push(page)
    await probe()
  }
  const dialog = 'document.querySelector("dialog:modal")'
  const chooser = dialog + '?.querySelector(\'select[aria-label$=" profile"]\')'
  const browser = dialog + '?.querySelector(\'select[aria-label="Browser"]\')'
  const status = dialog + '?.querySelector("[role=status]")?.textContent'
  const button = label => '[...(' + dialog + '?.querySelectorAll("button") ?? [])].find(b=>b.offsetWidth && (b.getAttribute("aria-label") ?? b.textContent.trim())===' + JSON.stringify(label) + ')'
  const checked = label => ui(button(label) + '?.getAttribute("aria-checked") === "true"')
  const click = async label => {
    await probe()
    await until(() => ui(button(label) + '?.disabled === false'), label)
    await ui('((el)=>{el.focus();el.click()})(' + button(label) + ')')
    await wait(170)
  }
  const select = async (id, field = chooser) => {
    await until(() => ui('[...(' + field + '?.options ?? [])].some(o=>o.value===' + JSON.stringify(id) + ')'), id + ' option')
    await ui('((el)=>{el.value=' + JSON.stringify(id) + ';el.dispatchEvent(new Event("change",{bubbles:true}))})(' + field + ')')
    await wait(60)
  }
  const escape = async () => {
    await ui('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}))')
    await wait(120)
  }
  const capture = async name => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(page))
  }
  const field = async name => {
    await until(() => ui('!!' + chooser), name)
    checks[name + 'Focus'] = await ui('document.activeElement === ' + chooser)
    checks[name + 'Fits'] = await ui('((el)=>{const r=el.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && document.elementFromPoint(r.x+4,r.y+4)===el})(' + chooser + ')')
    await capture(name)
  }
  const progress = async () => (await state()).settings.onboarding?.imported ?? []
  const extraFiles = async prefix => {
    checks[prefix + 'NoPasswordFiles'] = await ui(`!document.querySelector('[data-password-import]') && !document.body.innerText.includes('CSV')`)
    await click('Import site settings…')
    checks[prefix + 'Preferences'] = await ui(status + '?.includes("Added 3 site settings")') && privateImports.at(-1)?.join(':') === 'app.importAppearance:default'
  }
  try {
    win.setSize(...win.getMinimumSize())
    await mock()
    await act('settings.update', { onboarded: false, onboarding: { step: 'import', imported: [] } })
    await until(() => ui('!!' + dialog + '?.querySelector("h1")?.textContent.includes("Bring your stuff")'), 'setup')
    await wait(450)
    await capture('setupSources')
    await extraFiles('setup')
    checks.separate = !imports.length && !(await progress()).length
    await click('Chrome')
    await select('Profile 4')
    await field('setup')
    await escape()
    checks.setupCancel = !imports.length && await ui('document.activeElement.textContent === "Chrome"')
    await click('Chrome')
    await select('Profile 2')
    await click('Continue')
    await until(() => ui(dialog + '?.innerText.includes("Bring your Chrome · Work to OpenArc")'), 'setup confirm')
    await capture('setupConfirm')
    await click('Import')
    checks.setupTarget = imported(1, 'chrome', 'Profile 2', ['bookmarks', 'tabs', 'history', 'cookies', 'siteData', 'passwords']) && (await progress()).includes('chrome:Profile 2')
    checks.setupStatus = await ui(status + '?.includes("Chrome · Work") && ' + status + '?.includes("2 bookmarks, 4 open tabs, 1 history entry, 42 active login cookies")')
    await click('Chrome')
    checks.individual = await ui('((el)=>el.value === "Default" && el.options[1].disabled && !el.options[2].disabled)(' + chooser + ')')
    await click('Back')
    await click('Microsoft Edge')
    await until(() => ui(dialog + '?.innerText.includes("Bring your Microsoft Edge to OpenArc")'), 'edge confirm')
    await click('Import')
    checks.onlyDefault = imported(2, 'edge', 'Default') && (await progress()).includes('edge')
    await click('Brave')
    checks.onlyNamed = imports.length === 2 && await ui(chooser + '?.value === "Profile 1"')
    await escape()
    runningSource = 'arcmod'
    await click('ArcMod')
    await until(() => ui(dialog + '?.innerText.includes("ArcMod is open.")'), 'arcmod running prompt')
    await capture('setupArcModRunning')
    checks.setupArcExtras = await ui(`['Archived tabs', 'Extensions'].every(text => {
      const row = [...document.querySelectorAll('dialog:modal label')].find(l => l.textContent.includes(text))
      const input = row?.querySelector('input[type=checkbox]')
      if (!input || input.checked) return false
      input.click()
      return true
    })`)
    await click('Quit ArcMod & Import')
    checks.setupQuitArcMod = quits.length === 1 && quits[0] === 'arcmod'
    checks.setupArcMod = imported(3, 'arcmod', undefined, ['bookmarks', 'history', 'settings', 'cookies', 'siteData', 'passwords', 'archive', 'extensions']) && (await progress()).includes('arcmod')
    checks.setupIndependent = await ui(button('Arc') + '?.disabled === false && ' + button('ArcMod imported') + '?.disabled === true')
    const report = await ui(status)
    checks.setupArcExtrasReport = ['34 archived tabs', '2 extensions', 'Skipped 1 extension'].every(text => report?.includes(text))
    checks.setupArcModReport = ['1 new Space', '2 merged Spaces', '3 pinned tabs and favorites', '1 Today tab', '42 active login cookies', '7 saved passwords', 'Skipped 2 passwords', 'website data for 2 profiles', 'Restart OpenArc', 'from ArcMod'].every(text => report?.includes(text))
    checks.setupRestartButton = await ui('!!' + button('Restart OpenArc'))
    await act('settings.update', { onboarded: true, onboarding: undefined })
    await until(() => ui('!' + dialog), 'setup closed')
    intercepted.pop().ipc.removeHandler('action')
    const tabId = await act('tab.new', { url: 'openarc://history/' })
    page = await until(async () => webContents.fromId((await state()).tabs[tabId]?.webContentsId ?? -1), 'settings tab')
    await until(() => !page.isLoading() && ui('!!window.openarc'), 'internal page')
    await mock()
    await page.loadURL('openarc://settings/#import')
    await click('Chrome')
    await select('Profile 4')
    await field('preferences')
    await escape()
    checks.preferencesCancel = imports.length === 3 && await ui('document.activeElement.textContent.trim() === "Chrome"')
    await capture('preferencesSources')
    await click('Show previous backup…')
    checks.preferencesBackup = showedBackup === 1
    await extraFiles('general')
    await click('Brave')
    await click('Continue')
    await until(() => ui(dialog + '?.innerText.includes("Bring your Brave · Second to OpenArc")'), 'brave confirm')
    await click('Import')
    checks.preferencesTarget = imported(4, 'brave', 'Profile 1', ['bookmarks', 'tabs', 'history', 'cookies', 'siteData', 'passwords']) && await ui(status + '?.includes("Brave · Second")')
    await click('Restart OpenArc to Finish')
    checks.preferencesRelaunch = relaunched === 1
    await click('ArcMod')
    await until(() => ui(dialog + '?.innerText.includes("2 profiles — each imports into its own OpenArc profile")'), 'arcmod confirm profiles')
    await capture('preferencesArcModConfirm')
    checks.passwordTarget = await ui(`(() => {
      const row = [...document.querySelectorAll('dialog:modal label')].find(el => el.textContent.includes('Saved passwords'))
      row?.scrollIntoView({ block: 'center' })
      return row?.innerText.includes('OpenArc Password Manager') && row.innerText.includes('Existing logins stay unchanged')
    })()`)
    await wait(100)
    await capture('passwordImport')
    for (const label of ['Spaces, folders and tabs', 'Browsing history', 'Active logins and cookies', 'Website data', 'Saved passwords']) {
      await ui(`(() => { const row = [...document.querySelectorAll('dialog:modal label')].find(l => l.textContent.includes(${JSON.stringify(label)})); row?.querySelector('input[type=checkbox]')?.click() })()`)
    }
    await wait(80)
    await click('Import')
    const settingsReport = await ui(status)
    checks.preferencesArcMod = imported(5, 'arcmod', undefined, ['settings']) && settingsReport?.includes('from ArcMod') && settingsReport.includes('1 setting') && !settingsReport.includes('Space')
    await page.loadURL('openarc://browser-settings/people')
    await until(() => ui('document.body.innerText.includes("Manage profiles")'), 'profile settings')
    checks.noDiscoveryUntilImport = sourceChecks === 0
    await page.loadURL('openarc://browser-settings/people/importData')
    await select('chrome', browser)
    checks.browserChromeOptions = await ui('!' + button('Settings')) && await checked('Active logins and cookies') && await checked('Open tabs')
    await click('Import')
    checks.discoveryOnImport = sourceChecks === 1
    await field('browserSettings')
    await escape()
    checks.browserCancel = imports.length === 5 && await ui('document.activeElement.textContent.trim() === "Import"')
    await click('Import')
    await select('Profile 2')
    await click('Import')
    await until(() => ui(dialog + '?.innerText.includes("Bring your Google Chrome · Work to OpenArc")'), 'browser confirm')
    await click('Import')
    checks.browserTarget = imported(6, 'chrome', 'Profile 2', ['bookmarks', 'tabs', 'history', 'cookies', 'siteData', 'passwords']) && await ui(status + '?.includes("Google Chrome · Work")')
    await click('Done')
    await page.loadURL('openarc://browser-settings/people/importData')
    await select('arc', browser)
    checks.browserArc = await ui(browser + '?.selectedOptions[0]?.textContent === "Arc"') && await checked('Settings')
    await select('arcmod', browser)
    checks.browserArcModOptions = await ui(browser + '?.selectedOptions[0]?.textContent === "ArcMod"') && await checked('Settings') && await checked('Spaces, tabs and favorites') && await checked('Active logins and cookies')
    await capture('browserArcMod')
    await click('Settings')
    await click('Active logins and cookies')
    await click('Website data')
    await click('Saved passwords')
    await click('Import')
    const browserReport = await ui(status)
    checks.browserArcMod = imported(7, 'arcmod', undefined, ['bookmarks', 'history']) && browserReport?.includes('from ArcMod') && !browserReport.includes('setting')
    await extraFiles('browser')
    checks.independentImports = privateImports.length === 3 && imports.length === 7
    await click('Done')
    await page.loadURL('openarc://browser-settings/autofill')
    const manage = '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Manage saved passwords")'
    await until(() => ui('!!' + manage), 'saved password manager')
    await ui(manage + '.click()')
    await until(() => ui(dialog + '?.innerText.includes("Example user")'), 'test entry')
    await capture('savedPasswords')
    const search = async value => {
      await ui(`(() => {
        const input = document.querySelector('[aria-label="Search passwords"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await wait(80)
      return ui(dialog + '?.innerText.includes("Example user")')
    }
    checks.passwordSearch = !await search('missing') && await search('DISPLAY') && await search('user') && await search('')
    await click('Add')
    checks.passwordAdd = await ui(`!!document.querySelector('[aria-label="Website"]')`)
    checks.manualAppleLookup = await ui(dialog + '?.innerText.includes("Open Apple Passwords")')
    await capture('addPassword')
    await click('Back')
    checks.noPasswordExport = await ui(`!document.querySelector('[aria-label^="Export for Apple Passwords"]') && !document.body.innerText.includes('CSV')`)
    await click('Remove password for https://display.test')
    checks.removeCancel = await ui(dialog + '?.innerText.includes("Example user")')
    await click('Edit password for https://display.test')
    checks.passwordEdit = await ui(dialog + '?.innerText.includes("Updated user")')
    await click('Remove password for https://display.test')
    checks.removeConfirmed = await ui(dialog + '?.innerText.includes("No saved passwords")')
    await click('Done')
    storageFailure = true
    await page.loadURL('openarc://settings/#import')
    await click('ArcMod')
    await until(() => ui(dialog + '?.innerText.includes("Website data")'), 'storage confirmation')
    await ui(`[...document.querySelectorAll('dialog:modal label')].find(row => row.innerText.includes('Website data')).scrollIntoView({block: 'center'})`)
    await wait(130)
    await capture('websiteData')
    await click('Import')
    checks.storageError = await ui(status + '?.includes("Could not copy website data")') && await ui('!' + button('Restart OpenArc to Finish'))
    await capture('websiteDataFailure')
    storageFailure = 'partial'
    await click('ArcMod')
    await until(() => ui(dialog + '?.innerText.includes("Website data")'), 'partial storage confirmation')
    await click('Import')
    checks.partialReport = await ui(dialog + '?.innerText.includes("Skipped website data (2)")') && await ui('!!' + button('Restart OpenArc to Finish'))
    checks.retryVisible = await ui('((el) => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.x + 4, r.y + 4) === el })(' + button('Retry https://files.example.test in Work') + ')')
    checks.retryGutter = await ui(`((el) => {
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        if (parent.scrollHeight > parent.clientHeight && getComputedStyle(parent).overflowY === 'auto' &&
            parent.getBoundingClientRect().right - el.getBoundingClientRect().right < 14) return false
      }
      return true
    })(${button('Retry https://files.example.test in Work')})`)
    await capture('websiteDataPartial')
    await click('Retry https://files.example.test in Work')
    checks.retrySite = retries.join() === 'site-two' && await ui(dialog + '?.innerText.includes("Skipped website data (1)")') && await ui('!' + button('Retry https://files.example.test in Work'))
    await click('Retry https://photos.example.test in Default')
    checks.retryFailed = retries.join() === 'site-two,site-one' && await ui(dialog + '?.innerText.includes("Retry failed")')
    storageFailure = false
    const row = label => `[...document.querySelectorAll('dialog:modal label')].find(el => el.textContent.includes('${label}'))`
    const marked = label => ui(row(label) + '?.querySelector("input").checked')
    const warning = () => ui(row('Active logins and cookies') + '?.innerText.includes("Replaces sign-ins OpenArc already has for the same sites.")')
    await page.loadURL('openarc://settings/#import')
    await click('Edge')
    await until(() => ui(dialog + '?.innerText.includes("Bring your Edge to OpenArc")'), 'first import choices')
    checks.firstImport = await marked('Active logins and cookies') && await marked('Website data') && await warning()
    await click('Back')
    signInsImported = true
    await click('Edge')
    await until(() => ui(dialog + '?.innerText.includes("Bring your Edge to OpenArc")'), 'repeat import choices')
    checks.openTabs = await ui(row('Open tabs') + '?.innerText.includes("4 tabs, added to Today")')
    checks.repeatImport = await marked('Bookmarks') && await marked('Open tabs') && await marked('Saved passwords') && await marked('Active logins and cookies') === false && await marked('Website data') === false && await warning()
    await ui(row('Active logins and cookies') + '.scrollIntoView({ block: "center" })')
    await wait(100)
    await capture('repeatImport')
    const repeatCount = imports.length
    await click('Import')
    checks.repeatPayload = imported(repeatCount + 1, 'edge', 'Default', ['bookmarks', 'tabs', 'history', 'passwords'])
    accessDenied = true
    const beforeDenied = [imports.length, accessChecks]
    await click('Edge')
    await until(() => ui(status + '?.includes("Fixture access needed")'), 'protected browser message')
    checks.protectedBrowser = imports.length === beforeDenied[0] && accessChecks === beforeDenied[1] + 1 && await ui(button('Edge') + '?.disabled === false')
    accessDenied = false
    await click('Safari')
    await until(() => ui(dialog + '?.innerText.includes("Reading List is not included.")'), 'Safari choices')
    checks.safariReadingList = await ui('!' + row('Open tabs'))
    await click('Back')
    checks.noRealImport = !Object.keys((await state()).folders).length && (await state()).profiles.length === 1
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const wc of intercepted) if (!wc.isDestroyed()) wc.ipc.removeHandler('action')
  }
}
