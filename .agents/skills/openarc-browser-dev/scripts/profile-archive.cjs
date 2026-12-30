// Profile timer selection and Library descriptions. Only use an isolated, empty development profile.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const invoke = (...args) => action(shell, ...args)
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1 || initial.spaces.length !== 1) throw Error('Requires an empty profile')
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const preferences = 'openarc://settings/#profiles'
  const archive = 'openarc://library/archive'
  const open = async (wc, url, spaceId) => {
    const id = await action(wc, 'tab.new', { url, spaceId })
    const page = await until(async () => webContents.fromId((await action(wc, 'state.get')).tabs[id]?.webContentsId ?? -1), url)
    page.setBackgroundThrottling(false)
    const ready = url === preferences ? 'Your Profiles' : 'Archived Tabs'
    await until(() => !page.isLoading() && page.executeJavaScript('document.body.innerText.includes(' + JSON.stringify(ready) + ')'), ready)
    return page
  }
  const select = '[...document.querySelectorAll("select")].find(el => document.getElementById(el.getAttribute("aria-labelledby"))?.textContent.includes("Archive tabs after"))'
  const timer = page => page.executeJavaScript(select + '?.value')
  const enabled = page => page.executeJavaScript('(' + select + ')?.disabled === false')
  const choose = async (page, label) => {
    const button = '[...document.querySelectorAll("button[aria-pressed]")].find(el => el.textContent.startsWith(' + JSON.stringify(label) + '))'
    await until(() => page.executeJavaScript('!!' + button), label)
    await page.executeJavaScript(button + '.click()')
    await until(() => page.executeJavaScript(button + '.getAttribute("aria-pressed") === "true"'), 'selected profile')
  }
  const saved = async id => (await state()).profiles.find(p => p.id === id)?.archiveAfter
  const change = async (page, id, value) => {
    await page.executeJavaScript('((el) => {el.value=' + JSON.stringify(value) + ';el.dispatchEvent(new Event("change", {bubbles:true}))})(' + select + ')')
    await until(async () => await saved(id) === value, value + ' saved to selected profile')
    await until(async () => await timer(page) === value, value + ' rendered for selected profile')
  }
  const personal = initial.profiles[0]
  const home = initial.spaces[0].id
  await invoke('settings.update', { archiveAfter: 'never' })
  const work = await invoke('profile.new', { name: 'Archive fixture' })
  const page = await open(shell, preferences, home)
  await until(() => enabled(page), 'profile select')
  checks.legacyNever = await timer(page) === 'never'
  await choose(page, 'Archive fixture')
  checks.unassigned = await enabled(page) && await timer(page) === 'never'
  await change(page, work, '7d')
  checks.activeUntouched = await saved(personal.id) === undefined && (await state()).settings.archiveAfter === 'never'
  await choose(page, personal.name)
  checks.selectionTracksTimer = await timer(page) === 'never'
  await change(page, personal.id, '24h')
  await choose(page, 'Archive fixture')
  checks.distinct = await timer(page) === '7d' && await saved(personal.id) === '24h'
  if (dir) req('node:fs').writeFileSync(dir + '/profile-timers.png', await require('./capture-view.cjs')(page))
  const workSpace = await invoke('space.new', { name: 'Work', profileId: work })
  const workPage = await open(shell, preferences, workSpace)
  await until(() => enabled(workPage), 'second profile')
  checks.workDefault = await timer(workPage) === '7d'
  const summary = wc => wc.executeJavaScript('[...document.querySelectorAll("p")].find(p => p.textContent.includes("90 days"))?.textContent')
  const workArchive = await open(shell, archive, workSpace)
  checks.workArchive = await until(async () => (await summary(workArchive))?.includes('7 days'), 'Work summary')
  await change(workPage, work, '30d')
  checks.liveChange = await until(async () => (await summary(workArchive))?.includes('30 days') && await timer(page) === '30d', 'live timer change')
  const homeArchive = await open(shell, archive, home)
  checks.personalArchive = await until(async () => (await summary(homeArchive))?.includes('24 hours'), 'personal summary')
  await change(page, work, 'never')
  checks.disabledSummary = await until(async () => (await summary(workArchive))?.includes('Tabs you close are kept'), 'Never summary')
  checks.otherSummaryIntact = (await summary(homeArchive)).includes('24 hours')
  await invoke('app.newWindow', { incognito: true })
  const privateShell = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()), 'private shell')
  const privatePage = await open(privateShell, preferences)
  await until(() => privatePage.executeJavaScript('document.body.textContent.includes("Open a regular window")'), 'private controls')
  checks.privateReadOnly = !await enabled(privatePage)
  await action(privatePage, 'profile.setArchiveAfter', { profileId: work, archiveAfter: '12h' })
  checks.privateCannotWrite = await saved(work) === 'never'
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
