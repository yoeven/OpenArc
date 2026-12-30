// Isolated settings navigation. Opens dialogs without importing, exporting, clearing data or changing the default browser.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const invoke = (...args) => action(shell, ...args)
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires a fresh profile')
  const checks = {}
  const samples = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await test()
      if (value) return value
      await wait(45)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const base = 'openarc://browser-settings/'
  const id = await invoke('tab.new', { url: base + 'privacy' })
  let page = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1), 'Settings tab')
  const run = expr => page.executeJavaScript(expr, true)
  const shot = async label => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + label + '.png', await require('./capture-view.cjs')(page))
  }
  const ready = expr => until(() => !page.isLoading() && run(expr), expr)
  const load = async (path, marker) => {
    await page.loadURL(path.startsWith('openarc:') ? path : base + path)
    await ready('document.body.innerText.includes(' + JSON.stringify(marker) + ')')
    await wait(130)
  }
  const button = (label, scope = 'button') => '[...document.querySelectorAll(' + JSON.stringify(scope) + ')].find(b => b.textContent.trim().startsWith(' + JSON.stringify(label) + '))'
  const click = async expression => {
    await ready('!!' + expression)
    await run('((el) => {el.focus(); el.click()})(' + expression + ')')
    await wait(100)
  }
  const key = async key => {
    await run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:' + JSON.stringify(key) + ',bubbles:true,cancelable:true}))')
    await wait(120)
  }
  const dialog = 'document.querySelector("[role=dialog]")'
  const back = 'document.querySelector("button[aria-label=Back]")'
  const main = 'document.querySelector("main")'
  const menu = 'document.querySelector("button[aria-label=\'Main menu\']")'
  const noOverflow = selector => run(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)})
    return !!root && [root, ...root.querySelectorAll('*')].every(el =>
      !el.clientWidth || el.scrollWidth <= el.clientWidth + 2 || el.matches('input, select, textarea, .truncate') || !!el.closest('.truncate'))
  })()`)
  const path = () => run('location.pathname + location.search')
  await ready('!!' + main)
  win.setSize(...win.getMinimumSize())
  await ready('innerWidth < 640 && innerHeight <= 480 && !!' + menu)
  samples.size = await run('[innerWidth, innerHeight]')
  await click(menu)
  checks.menuFocus = await run('!!document.activeElement.closest("nav")')
  await key('Escape')
  checks.menuEscape = await run('!document.querySelector("nav") && document.activeElement === ' + menu)
  if (await run('!!document.querySelector("nav")')) await click(button('Privacy and security', 'nav button'))
  await click(menu)
  win.setSize(1300, 820)
  await ready('!' + menu)
  win.setSize(...win.getMinimumSize())
  await ready('!!' + menu)
  checks.drawerResize = await run('!document.querySelector("nav")')

  await load('search/searchEngines', 'Site search')
  const siteField = async (index, text) => run(`(() => {
    const el = document.querySelectorAll('[role=dialog] input')[${index}]
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(text)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const siteButton = label => button(label, '[role=dialog] button')
  await click(button('Add', 'main button'))
  await ready('document.querySelectorAll("[role=dialog] input").length === 3')
  await siteField(0, 'Manuals')
  await siteField(1, 'GiTHub')
  await siteField(2, 'https://docs.example.test/search?q=%s')
  checks.duplicateShortcut = await run(siteButton('Add') + '.disabled')
  await siteField(1, '@docs')
  await siteField(2, 'https://%s.example.test/')
  checks.invalidTemplate = await run(siteButton('Add') + '.disabled')
  await siteField(2, 'https://docs.example.test/search?q=%s')
  await shot('siteShortcut')
  await click(siteButton('Add'))
  const siteAction = label => 'document.querySelector(' + JSON.stringify('[aria-label="' + label + ' Manuals"]') + ')'
  await ready('!!' + siteAction('Edit'))
  checks.addSite = (await state()).settings.siteSearches.some(s => s.keyword === '@docs') && await noOverflow('main')
  await click(siteAction('Edit'))
  await siteField(1, '@guide')
  await click(siteButton('Save'))
  checks.editSite = (await state()).settings.siteSearches.some(s => s.keyword === '@guide')
  await click(siteAction('Remove'))
  await click(siteButton('Remove'))
  checks.removeSite = !(await state()).settings.siteSearches.some(s => s.name === 'Manuals')
  await click(siteAction('Edit').replace('Manuals', 'GitHub'))
  await siteField(0, 'Rename')
  await click(siteButton('Cancel'))
  checks.cancelSite = (await state()).settings.siteSearches.some(s => s.name === 'GitHub')

  await load('people/importData', 'Import bookmarks and settings')
  await ready('!!' + dialog)
  checks.importSized = await noOverflow('[role=dialog]')
  checks.importSource = await run(`(() => {
    const select = document.querySelector('[aria-label=Browser]')
    const submit = [...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === 'Import')
    const files = !document.querySelector('[data-password-import]') && document.querySelector('[data-site-import]')?.disabled === false
    return files && !!submit && (select ? !!select.value && !submit.disabled : submit.disabled)
  })()`)
  await shot('import')
  for (const [sub, marker] of [['autofill', 'Password Manager'], ['privacy/security', 'Use secure DNS'], ['appearance', 'Sidebar position'], ['performance', 'Memory Saver']]) {
    await load(sub, marker)
    checks['fits.' + sub] = await noOverflow('main')
    if (sub === 'autofill') {
      const room = `(() => {
        const text = [...document.querySelectorAll('main [data-group] div')].findLast(el => el.textContent.startsWith('No passkeys saved'))
        return text.getBoundingClientRect().top + parseFloat(getComputedStyle(text).paddingTop) - text.closest('[data-group]').lastElementChild.getBoundingClientRect().top
      })()`
      checks.passkeysPadding = await run(room) >= 12
      await run('[...document.querySelectorAll("main h2")].at(-1).scrollIntoView()')
      await shot('autofill')
    }
    if (sub === 'performance') {
      await run(main + '.scrollTop = ' + main + '.scrollHeight')
      await wait(250)
      checks.memoryPanel = await run('document.body.innerText.includes("OpenArc uses")') && await noOverflow('main')
    }
  }
  await action(page, 'autofill.saveAddress', { name: 'Fixture address' })
  await load('autofill/addresses', 'Fixture address')
  await click('document.querySelector("button[title=\'Remove address\']")')
  checks.confirmAddress = await run(dialog + '.textContent.includes("Fixture address")')
  await key('Escape')
  checks.keptAddress = (await action(page, 'autofill.addresses', {})).some(a => a.name === 'Fixture address')
  for (const [route, marker, field] of [['addresses', 'Fixture address', 'Name'], ['payments', 'Payment methods', 'Card number']]) {
    if (route === 'payments') await load('autofill/payments', marker)
    await click(button('Add', 'main button'))
    await ready('!!' + dialog)
    checks[route + 'Field'] = await run('document.activeElement.ariaLabel === ' + JSON.stringify(field)) && await noOverflow('[role=dialog]')
    await key('Escape')
    checks[route + 'Escape'] = await run('!' + dialog)
  }
  await load('privacy/clear', 'Time range')
  await click(button('More', '[role=dialog] button'))
  checks.profileScope = await run(`!/(?:shared by|in) all profiles/i.test(${dialog}.textContent)`)
  checks.recoveryWarning = await run(dialog + '.innerText.split("Also deletes sidebar recovery points").length === 3')
  checks.rangeWarning = await run(dialog + '.innerText.includes("all time")')
  await run('document.querySelector("header input").focus()')
  checks.modalFocus = await run(dialog + '.contains(document.activeElement)')
  await shot('clear')
  const scroller = '[...' + dialog + '.querySelectorAll("*")].find(el => getComputedStyle(el).overflowY==="auto" && el.scrollHeight>el.clientHeight)'
  const point = await run('((el) => { if (!el) return null; el.scrollTop=0; const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })(' + scroller + ')')
  checks.modalScroll = false
  if (point) {
    const behind = await run(main + '.scrollTop')
    page.debugger.attach('1.3')
    try {
      for (const deltaY of [700, 120]) {
        await page.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY })
        await wait(320)
      }
      checks.modalScroll = await run(scroller + '.scrollTop > 0') && await run(main + '.scrollTop') === behind
    } finally {
      page.debugger.detach()
    }
  }
  await key('Escape')
  checks.dialogDismiss = await run('!' + dialog) && await path() === '/privacy'

  await load('privacy/content', 'Additional permissions')
  await click(button('Additional permissions'))
  await click(button('Local network'))
  checks.permissionForward = await path() === '/privacy/content/localNetwork'
  const entries = page.navigationHistory.length()
  await click(back)
  checks.parentHistory = await path() === '/privacy/content' && page.navigationHistory.length() === entries && page.navigationHistory.canGoForward()
  checks.expansion = await run('!!document.querySelector("[aria-expanded=true]")')
  checks.returnScroll = await run(main + '.scrollTop > 0')
  if (page.navigationHistory.canGoForward()) {
    page.navigationHistory.goForward()
    await ready('location.pathname.endsWith("/localNetwork")')
    checks.forward = await run('!!document.querySelector("[role=radiogroup]")')
  }
  await load('privacy/cookies', 'See all site data')
  await click(button('See all site data'))
  await click(back)
  checks.returnToCookies = await path() === '/privacy/cookies'

  await load('privacy?search=local%20network', 'Site settings')
  await run('window.searchInput = document.querySelector("header input"); searchInput.focus(); searchInput.setSelectionRange(2, 9)')
  const sameSearch = 'document.activeElement === searchInput && searchInput.value === "local network" && searchInput.selectionStart === 2 && searchInput.selectionEnd === 9'
  win.setSize(1300, 820)
  await ready('!' + menu)
  checks.searchWide = await run(sameSearch)
  win.setSize(...win.getMinimumSize())
  await ready('!!' + menu)
  checks.searchNarrow = await run(sameSearch)
  const match = button('Local network', 'main button')
  checks.permissionSearch = await run('!!' + match)
  if (checks.permissionSearch) {
    await click(match)
    checks.searchTarget = await path() === '/privacy/content/localNetwork'
    await click(back)
    checks.searchReturn = await run('document.querySelector("header input").value === "local network" && !!document.querySelector("mark")')
  }

  await invoke('space.update', { spaceId: initial.spaces[0].id, icon: 'icon:Rocket' })
  await load('people/manageProfile', 'Name your OpenArc profile')
  await ready(main + '.innerText.includes(' + JSON.stringify(initial.spaces[0].name) + ')')
  checks.spaceIcon = await run('!' + main + '.innerText.includes("icon:") && !!' + main + '.querySelector("svg.lucide-rocket")')
  await shot('profile-icon')
  await invoke('space.update', { spaceId: initial.spaces[0].id, icon: initial.spaces[0].icon })
  const profileField = 'document.querySelector(\'input[aria-label="Profile name"]\')'
  const renameElsewhere = name => invoke('profile.rename', { profileId: initial.profiles[0].id, name })
  const typeProfile = name => run(`(() => {
    const field = ${profileField}
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(name)})
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const blurProfile = () => run(profileField + '.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))')
  await renameElsewhere('Updated profile')
  await ready(profileField + '.value === "Updated profile"')
  const rejected = await invoke('profile.rename', { profileId: initial.profiles[0].id, name: 'Stale edit', previousName: initial.profiles[0].name })
  checks.renameConflict = rejected === false && (await state()).profiles[0].name === 'Updated profile'
  await typeProfile('   ')
  await blurProfile()
  checks.emptyProfileName = await run(profileField + '.value === "Updated profile"')
  await typeProfile('Unfinished edit')
  await renameElsewhere('Newer profile')
  // Wait for a subsequent visible patch instead of racing a store broadcast.
  await invoke('space.update', { spaceId: initial.spaces[0].id, name: 'Profile update applied' })
  await ready('document.body.innerText.includes("Profile update applied")')
  checks.renameKeepsDraft = await run(profileField + '.value === "Unfinished edit"')
  await blurProfile()
  checks.renameKeepsNewer = await run(profileField + '.value === "Newer profile"') && (await state()).profiles[0].name === 'Newer profile'
  await typeProfile('  👩‍💻 Updated again  ')
  await key('Enter')
  checks.renameCommitted = (await state()).profiles[0].name === '👩‍💻 Updated again' && await run(profileField + '.value === "👩‍💻 Updated again"')
  checks.avatar = await run(main + '.innerText.includes("👩‍💻")')
  await invoke('space.update', { spaceId: initial.spaces[0].id, name: initial.spaces[0].name })
  await renameElsewhere(initial.profiles[0].name)
  await load('onStartup', 'Continue where you left off')
  const radios = 'document.querySelectorAll("[role=radio]")'
  const original = await run('[...' + radios + '].findIndex(b=>b.getAttribute("aria-checked")==="true")')
  checks.radioTabStop = await run('[...' + radios + '].filter(b=>b.tabIndex===0).length===1')
  await run(radios + '[' + original + '].focus()')
  await key('ArrowDown')
  checks.radioKeyboard = await run('document.activeElement===' + radios + '[' + (1 - original) + '] && document.activeElement.getAttribute("aria-checked")==="true"')
  await click(radios + '[' + original + ']')

  const host = 'settings-journey.test'
  const origin = 'https://' + host
  await action(page, 'browser.setPermission', { origin, permission: 'popups', setting: 'block' })
  await load('privacy/content/popups', 'Default behavior')
  checks.popupException = await run('document.body.innerText.includes(' + JSON.stringify(host) + ')')
  const allow = initial.settings.allowPopups
  await click(radios + (allow ? '[1]' : '[0]'))
  checks.popupSetting = (await state()).settings.allowPopups === !allow
  await click(radios + (allow ? '[0]' : '[1]'))
  checks.popupReset = (await state()).settings.allowPopups === allow
  await load('privacy/content/autoPictureInPicture', 'Automatic picture-in-picture')
  checks.pipLink = await run('!!document.querySelector("main [role=switch]")')
  await action(page, 'browser.setPermission', { origin: 'http://all', permission: 'camera', setting: 'block' })
  await load('privacy/content/all', 'Delete all data')
  await click('document.querySelector("button[title=\'Delete data for all\']")')
  checks.singleSite = await run(dialog + '.textContent.includes("data all stored in this profile")')
  await click(button('Cancel', '[role=dialog] button'))
  await click(button('Delete all data'))
  checks.deleteAll = await run(dialog + '.textContent.includes("all cookies")')
  await click(button('Cancel', '[role=dialog] button'))

  const filter = 'document.querySelector("input[aria-label=\'Search sites\']")'
  await run('((el)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,"journey");el.dispatchEvent(new Event("input",{bubbles:true}))})(' + filter + ')')
  await click(button(host, 'main button'))
  await ready('!!document.querySelector("main select[aria-label=\'Pop-ups and redirects\']")')
  checks.siteDetails = await noOverflow('main') && await path() === '/privacy/content/site/' + host
  await click(back)
  checks.siteFilter = await run(filter + '?.value === "journey"')
  const route = async (url, expected, label) => {
    const tab = await invoke('tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state()).tabs[tab]?.webContentsId ?? -1), url)
    if ((await state()).tabs[tab]?.url !== base + expected) return false
    await until(() => !wc.isLoading() && wc.executeJavaScript('document.body.innerText.includes(' + JSON.stringify(label) + ')'), expected)
    return true
  }
  for (const [alias, path] of Object.entries({ usbDevices: 'usb', hidDevices: 'hid', bluetoothDevices: 'bluetooth', serialPorts: 'serial' })) {
    checks[alias] = await route('chrome://settings/content/' + alias, 'privacy/content/' + path, 'Saved connections')
  }
  const details = 'chrome://settings/content/siteDetails?site='
  const sitePath = origin => 'privacy/content/site/' + encodeURIComponent(origin)
  checks.siteDeepLink = await route(details + encodeURIComponent(origin + '/private?token=redact'), sitePath(origin), 'Reset permissions')
  checks.invalidSite = await route(details + encodeURIComponent('https://user@' + host), 'privacy/content/all', 'Delete all data')
  checks.invalidAuthority = await route(details + encodeURIComponent('https://@' + host), 'privacy/content/all', 'Delete all data')
  checks.ambiguousSite = await route(details + encodeURIComponent(origin) + '&site=http://localhost:8702', 'privacy/content/all', 'Delete all data')
  const fresh = 'https://localhost:8701'
  checks.newOrigin = await route(details + encodeURIComponent(fresh + '/private?token=redact') + '&search=redact', sitePath(fresh), 'Reset permissions')
  await invoke('tab.activate', { tabId: id })
  const neighbors = ['https://localhost:8702', 'http://localhost:8701', 'http://localhost:8702', 'https://b.example.test:8701']
  for (const origin of neighbors) await action(page, 'browser.setPermission', { origin, permission: 'camera', setting: 'block' })
  const camera = 'document.querySelector("main select[aria-label=Camera]")'
  const reset = button('Reset permissions', 'main button')
  const displayedOrigins = '[...document.querySelectorAll("main [role=group]")].map(el => el.ariaLabel).join(",")'
  await load(sitePath(fresh), 'Reset permissions')
  checks.noInheritedGrant = await run(camera + '.value === "ask" && ' + reset + '.disabled && ' + displayedOrigins + ' === ' + JSON.stringify(fresh))
  await run('((el) => {el.value="block"; el.dispatchEvent(new Event("change", {bubbles:true}))})(' + camera + ')')
  await ready(camera + '.value === "block" && !' + reset + '.disabled')
  const blocked = async () => (await action(page, 'browser.permissions')).filter(p => p.permission === 'camera' && p.setting === 'block').map(p => p.origin)
  checks.savedOrigin = (await blocked()).includes(fresh)
  await click(reset)
  await ready(camera + '?.value === "ask" && ' + reset + '.disabled')
  const remaining = await blocked()
  checks.originReset = !remaining.includes(fresh) && neighbors.every(o => remaining.includes(o))
  const subdomain = 'https://a.example.test:8701'
  await page.session.cookies.set({ url: subdomain, name: 'test', value: 'synthetic' })
  await load(sitePath(subdomain), 'Reset permissions')
  checks.subdomainIsolation = await run(camera + '.value === "ask" && ' + displayedOrigins + ' === ' + JSON.stringify(subdomain)) && await noOverflow('main')
  await ready('!' + button('Delete domain data') + '.disabled')
  await click(button('Delete domain data'))
  checks.domainWarning = await run(dialog + '.innerText.includes("example.test across all subdomains and ports")')
  await key('Escape')
  await click(button('All site settings'))
  checks.originToSettings = await path() === '/privacy/content'

  // Only the local page is loaded. Settings URLs above never contact their target origins.
  const server = req('node:http').createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" })
    response.end('<title>Site controls fixture</title>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const local = 'http://127.0.0.1:' + server.address().port
    const tabId = await invoke('tab.new', { url: local + '/private?token=redact#fragment' })
    await until(async () => (await state()).tabs[tabId]?.title === 'Site controls fixture', 'loopback page')
    await invoke('overlay.open', { kind: 'siteControls', tabId })
    const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
    await until(() => overlay.executeJavaScript('!!' + button('More')), 'Site Controls More')
    await overlay.executeJavaScript(button('More') + '.click()')
    const opened = await until(async () => Object.values((await state()).tabs).find(t => t.url === base + sitePath(local)), 'More settings for origin')
    checks.moreOrigin = opened.profileId === initial.profiles[0].id && opened.windowScope === null
  } finally {
    server.close()
  }
  await invoke('tab.activate', { tabId: id })
  await load('openarc://settings/#profiles', 'Your Profiles')
  await click('document.querySelector(\'button[aria-label="Rename Profile"]\')')
  await ready('!!' + profileField)
  await typeProfile('Pending rename')
  await renameElsewhere('Latest profile')
  await blurProfile()
  await ready('!' + profileField)
  await ready('!!' + button('Latest profile'))
  checks.preferencesRename = (await state()).profiles[0].name === 'Latest profile'
  await renameElsewhere(initial.profiles[0].name)
  await ready('!!' + button(initial.profiles[0].name))
  await load(base + 'help', 'OpenArc')
  await load('openarc://settings/#icon', 'Changes the OpenArc icon shown in the Dock.')
  const fs = req('node:fs')
  const dockIcon = app.getPath('userData') + '/dock-icon.png'
  const pixels = file => req('electron').nativeImage.createFromPath(file).toBitmap()
  const current = '[...document.querySelectorAll("button")].find(b => b.textContent.includes("Current Icon"))?.textContent'
  checks.defaultIcon = (await state()).settings.dockIcon === null && await run(current + '?.startsWith("Hologram")') &&
    await run('[...document.querySelectorAll("img")].length === 2 && [...document.querySelectorAll("img")].every(i => i.complete && i.naturalWidth === 1024)')
  await shot('icon-pane')
  await click(button('Classic'))
  await until(async () => (await state()).settings.dockIcon === 'classic' && fs.existsSync(dockIcon), 'Classic icon')
  // The canvas rounds colors in the translucent glass.
  const [saved, source] = [pixels(dockIcon), pixels(req('node:path').resolve(__dirname, '../../../../build/icon-classic.png'))]
  samples.iconDifference = saved.length && saved.length === source.length ? saved.reduce((most, value, i) => Math.max(most, Math.abs(value - source[i])), 0) : null
  checks.classicIcon = samples.iconDifference !== null && samples.iconDifference <= 2 && await run(current + '?.startsWith("Classic")')
  await click(button('Hologram'))
  await until(async () => (await state()).settings.dockIcon === null, 'default icon')
  checks.restoredIcon = !fs.existsSync(dockIcon) && await run(current + '?.startsWith("Hologram")')
  checks.profileSizing = await noOverflow('#root')
  await shot('profiles')
  for (const pane of ['Links', 'Shortcuts', 'Icon', 'Advanced', 'General']) {
    await click(button(pane, '.drag button'))
    checks['fits.' + pane] = await noOverflow('#root')
    // Keyboard focus on a pop-up menu needs a visible ring.
    if (pane === 'Links') {
      page.debugger.attach('1.3')
      // The background window has no focus of its own, so :focus-visible needs this.
      await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      checks.focusRing = await run(`(el => {
        el?.focus({ focusVisible: true })
        const style = el && getComputedStyle(el)
        return !!el?.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 1
      })(document.querySelector('#root select'))`)
      await shot('focus-ring')
      page.debugger.detach()
    }
  }
  checks.preferencesRoute = await run('location.hash === "#general"')
  if (checks.preferencesRoute) {
    page.navigationHistory.goBack()
    await wait(250)
    checks.preferencesBack = await run('location.hash === "#advanced" && document.body.innerText.includes("Export Data")')
    page.navigationHistory.goForward()
    await wait(250)
    checks.preferencesForward = await run('location.hash === "#general" && document.body.innerText.includes("Warn before quitting")')
  }
  await click(button('Import…'))
  checks.sheet = await run('!!' + dialog + ' && ' + dialog + '.contains(document.activeElement)')
  await shot('sheet')
  await key('Escape')
  checks.sheetEscape = await run('!' + dialog + ' && document.activeElement.textContent.trim() === "Import…"')
  checks.labels = await run('[...document.querySelectorAll("[role=switch]")].every(x=>x.ariaLabel||document.getElementById(x.getAttribute("aria-labelledby")))')
  const profile = await invoke('profile.new', { name: 'Fixture profile' })
  await click(button('Profiles', '.drag button'))
  await click(button('Fixture profile'))
  checks.unassigned = await run(button('Notifications') + '.disabled')
  const space = await invoke('space.new', { name: 'Fixture space', profileId: profile })
  await invoke('tab.activate', { tabId: id })
  await click(button('Profiles', '.drag button'))
  await click(button('Fixture profile'))
  await click(button('Notifications'))
  const target = await until(async () => Object.values((await state()).tabs).find(t => t.url === base + 'privacy/content/notifications'), 'selected profile settings')
  checks.selectedProfile = target.profileId === profile && target.spaceId === space
  const notices = await until(async () => webContents.fromId((await state()).tabs[target.id]?.webContentsId ?? -1), 'notification settings')
  checks.deliveryLimit = await until(() => !notices.isLoading() && notices.executeJavaScript('document.body.innerText.includes("no service configured for background Web Push")'), 'notification delivery limit')
  await invoke('app.newWindow', { incognito: true })
  const inc = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()), 'Incognito')
  const privateWin = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === inc))
  const incState = () => action(inc, 'state.get')
  const privateTab = await action(inc, 'tab.new', { url: base + 'privacy/clear' })
  page = await until(async () => webContents.fromId((await incState()).tabs[privateTab]?.webContentsId ?? -1), 'Incognito settings')
  await ready('!!' + dialog)
  await click(button('More', '[role=dialog] button'))
  checks.privateClear = await run('!/Browsing history|Archived tabs|sidebar recovery/.test(' + dialog + '.innerText)') && !page.session.isPersistent()
  await load(sitePath(neighbors[0]), 'Reset permissions')
  checks.privateOrigin = await run(camera + '.value === "ask" && document.querySelector("main select[aria-label=Notifications]").disabled')
  await load('people/importData', 'Import bookmarks and settings')
  checks.privateImports = await run('!' + dialog + ' && ' + button('Import bookmarks') + '.disabled && ' + button('Export data') + '.disabled')
  checks.privateDiscovery = !('importSources' in await action(page, 'browser.info')) && (await action(page, 'app.importSources')).length === 0
  await load('openarc://settings/#import', 'Warn before quitting')
  checks.privateSheet = await run('!' + dialog + ' && ' + button('Import…') + '.disabled')
  await load('openarc://settings/#profiles', 'Your Profiles')
  checks.privateLinks = await run(button('Notifications') + '.disabled && ' + button('Clear Browsing Data') + '.disabled')

  // Standalone Preferences keeps its own session while respecting an explicit regular profile opener.
  await invoke('tab.activate', { tabId: id })
  await invoke('app.newWindow', { incognito: false })
  const second = await until(() => webContents.getAllWebContents().find(w => w !== shell && w !== inc && w.getURL().includes('view=shell') && !w.isLoading()), 'Second regular window')
  const secondWin = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === second))
  secondWin.emit('focus')
  const peopleId = await action(second, 'tab.new', { spaceId: space, url: base + 'people' })
  page = await until(async () => webContents.fromId((await state()).tabs[peopleId]?.webContentsId ?? -1), 'Second profile settings')
  await ready('document.body.innerText.includes("Fixture profile")')
  const selectedProfile = name => button(name, 'button[aria-pressed=true]') + ' !== undefined'
  const selectedDefault = selectedProfile(initial.profiles[0].name)
  const selectedOther = selectedProfile('Fixture profile')
  let preferences
  const hide = (_e, w) => {
    preferences = w
    w.show = () => {}
  }
  app.on('browser-window-created', hide)
  try {
    await click(button('Manage profiles'))
    page = await until(() => preferences?.webContents, 'Standalone settings')
    await ready(selectedOther)
    checks.openerProfile = (await action(page, 'browser.info')).profileId === initial.profiles[0].id
    await click(button('Privacy and Security'))
    const opened = await state()
    const privacy = Object.values(opened.tabs).find(t => t.url === base + 'privacy' && t.profileId === profile)
    checks.openerSpace = privacy?.spaceId === space && opened.windows[secondWin.id].activeSpaceId === space && opened.windows[win.id].activeSpaceId === initial.spaces[0].id
    await click(button(initial.profiles[0].name, 'button[aria-pressed]'))
    await action(second, 'settings.open', {})
    checks.implicitKeepsSelection = await run(selectedDefault)
    await action(second, 'settings.open', { section: 'profiles' })
    await ready(selectedOther)
    checks.returnToProfile = await run(selectedOther)
    privateWin.emit('focus')
    await action(inc, 'settings.open', { section: 'profiles' })
    await ready(selectedDefault)
    checks.privateOpener = await run(selectedDefault)
    await click(button('Fixture profile'))
    await click(button('Privacy and Security'))
    const regular = Object.values((await state()).tabs).find(t => t.id !== privacy?.id && t.url === base + 'privacy' && t.profileId === profile)
    checks.standalone = regular?.spaceId === space && !!page.session.isPersistent() && !Object.values((await incState()).tabs).some(t => t.url === base + 'privacy')
    await action(inc, 'settings.open', { section: 'import' })
    const importShown = 'document.body.innerText.includes("Arc and ArcMod import every profile into its matching OpenArc profile")'
    await ready(importShown)
    await action(inc, 'settings.open', { section: 'profiles' })
    await ready('document.body.innerText.includes("Your Profiles")')
    await action(inc, 'settings.open', { section: 'general' })
    await ready('document.body.innerText.includes("Warn before quitting")')
    checks.staleImport = !await run(importShown)
  } finally {
    app.removeListener('browser-window-created', hide)
  }
  return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
}
