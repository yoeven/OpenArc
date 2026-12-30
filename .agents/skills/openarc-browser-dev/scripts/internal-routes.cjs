// Exercise real internal tabs without changing the default browser, deleting data or contacting a site.
module.exports = async (req, dir) => {
  const { app, Menu, webContents, shell: desktop } = req('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated test profile')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const checks = {}
  const until = async (label, test) => {
    for (let i = 0; i < 80; i++) {
      if (await test()) {
        checks[label] = true
        return
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }
  let page
  const run = expr => page.executeJavaScript(expr)
  const visible = (text, scope = 'body') => run(`document.querySelector(${JSON.stringify(scope)})?.innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`)
  const open = async (url, marker) => {
    const id = await invoke('tab.new', { url })
    await until(url + ' tab', async () => {
      const wcId = (await invoke('state.get')).tabs[id]?.webContentsId
      page = wcId && webContents.fromId(wcId)
      return page && !page.isLoading() && page.getURL() !== 'about:blank' && await visible(marker)
    })
  }
  const click = async (selector, label) => {
    const match = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent.trim() === ${JSON.stringify(label)})`
    await until(selector + ' ' + label, () => run('!!' + match))
    await run(match + '.click()')
  }
  const input = (selector, text) => run(`(el => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(text)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })(document.querySelector(${JSON.stringify(selector)}))`)

  await open('chrome://chrome-urls', 'OpenArc pages')
  await until('internal links', () => run(`['history','settings','extensions','downloads'].every(host => document.querySelector('a[href="chrome://' + host + '"]'))`))
  for (const [host, marker] of [['history', 'No matching history'], ['extensions', 'No extensions match']]) {
    await open('chrome://' + host, host)
    await input(`input[placeholder="Search ${host}"]`, 'oa-unmatched-test-item')
    await until(host + ' filtering', () => visible(marker))
  }

  await open('chrome://downloads', 'Clear List')
  for (const section of ['Media', 'Archived Tabs', 'Downloads', 'Spaces']) {
    await click('aside button', section)
    await until('Library ' + section, () => visible(section, 'main h1'))
  }
  await input('aside input', 'oa-unmatched-test-item')
  await until('Spaces filter', () => visible('No matching spaces', 'main'))
  await input('aside input', '')
  const count = (await invoke('state.get')).spaces.length
  await until('Spaces restored', async () => count > 0 && await run('document.querySelectorAll("main button").length') === count)
  if (dir) req('node:fs').writeFileSync(dir + '/library-spaces.png', await require('./capture-view.cjs')(page))
  await open('openarc://library/unknown', 'Clear List')

  await open('openarc://settings', 'Warn before quitting')
  for (const [label, marker] of Object.entries({
    Profiles: 'Your Profiles', Links: 'Little OpenArc', Shortcuts: 'Default Shortcuts',
    Icon: 'Changes the OpenArc icon', Advanced: 'Export Data', General: 'Warn before quitting'
  })) {
    await click('.drag button', label)
    await until('OpenArc settings ' + label, () => visible(marker))
  }

  await open('chrome://settings', 'Customize your OpenArc profile')
  for (const [label, marker] of Object.entries({
    'You and Google': 'Customize your OpenArc profile',
    'Autofill and passwords': 'Saved passkeys',
    'Privacy and security': 'Third-party cookies',
    Performance: 'Memory usage',
    Appearance: 'Show URL bar in the sidebar',
    'Search engine': 'Manage search engines and site search',
    'Default browser': 'Default browser',
    'On startup': 'On startup',
    Languages: 'Preferred languages',
    Downloads: 'Downloads',
    Accessibility: 'Font size and page zoom',
    System: 'System',
    'Reset settings': 'Reset settings',
    'About OpenArc': 'Versions'
  })) {
    await run(`document.querySelector('header button[aria-label="Main menu"]')?.click()`)
    await click('nav button', label)
    await until('Browser settings ' + label, () => visible(marker, 'main'))
  }
  await input('header input', 'Memory Saver')
  await until('Settings highlight', () => run(`!!document.querySelector('main mark') && !document.querySelector('main [data-empty]')?.offsetHeight`))
  await input('header input', 'oa-unmatched-test-item')
  await until('Settings empty results', () => visible('No search results found', 'main'))
  await run(`document.querySelector('button[aria-label="Clear search"]').click()`)
  await until('Settings search cleared', () => run(`!document.querySelector('main [data-empty]') && !!document.querySelector('main')?.innerText`))
  for (const [path, marker] of Object.entries({
    'privacy/content/site/%': 'All sites', 'content/all': 'All sites', siteData: 'All sites', 'content/siteData': 'On-device site data', thirdPartyCookies: 'Third-party cookies',
    searchEngines: 'Make default', 'search/searchEngines': 'Make default', 'content/notifications': 'Default behavior'
  })) await open('chrome://settings/' + path, marker)
  await open('chrome://settings/help', 'Versions')
  const configured = await visible('Report an issue', 'main')
  // A build with a homepage must never reach it from this test.
  if (configured) {
    await invoke('settings.update', { proxy: { mode: 'manual', server: '127.0.0.1:9' } })
    await until('Loopback proxy', async () => (await page.session.resolveProxy('https://github.com/')).includes('127.0.0.1:9'))
  }
  const help = Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items ?? []).find(item => item.label === 'OpenArc Help')
  const before = new Set(Object.keys((await invoke('state.get')).tabs))
  const external = desktop.openExternal
  const requests = []
  const capture = async url => { requests.push(url) }
  try {
    desktop.openExternal = capture
    if (desktop.openExternal !== capture) throw Error('Cannot intercept Help')
    help.click()
  } finally {
    desktop.openExternal = external
  }
  if (configured) {
    checks.helpStaysInside = !requests.length
    await until('Public Help', async () => Object.values((await invoke('state.get')).tabs).some(t => !before.has(t.id) && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+#readme$/.test(t.url)))
  } else {
    checks.localHelpNoNetwork = !requests.length
    await until('Built-in Help', async () => {
      const next = Object.values((await invoke('state.get')).tabs).find(t => !before.has(t.id) && t.url === 'openarc://browser-settings/about')
      page = next?.webContentsId && webContents.fromId(next.webContentsId)
      return page && !page.isLoading() && await visible('Keyboard shortcuts', 'main') && await visible('Chrome URLs', 'main')
    })
    if (dir) req('node:fs').writeFileSync(dir + '/local-help.png', await require('./capture-view.cjs')(page))
  }
  return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
}
