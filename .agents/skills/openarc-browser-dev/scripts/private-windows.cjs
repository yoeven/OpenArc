// Concurrent Incognito windows in two disposable profiles. All documents use loopback.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Use a disposable development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 200; i++) {
      const result = await read()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const view = (role, id) => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === role && (!id || params.get('windowId') === String(id))
  })
  const root = view('shell')
  const invoke = (shell, ...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const main = (...args) => invoke(root, ...args)
  const state = shell => invoke(shell, 'state.get')
  const initial = await state(root)
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1 || Object.keys(initial.windows).length !== 1) throw Error('An empty regular window is required')
  const primary = Object.values(initial.windows)[0]
  const requests = new Map()
  const servers = []
  const serve = async () => {
    const server = req('node:http').createServer((request, response) => {
      requests.set(request.url, request.headers.cookie ?? '')
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      response.end('<title>Window session</title><link rel="icon" href="data:,">')
    })
    servers.push(server)
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    return 'http://127.0.0.1:' + server.address().port
  }
  const created = new Set()
  const incognito = async (source = root) => {
    const before = new Set(BaseWindow.getAllWindows())
    await invoke(source, 'app.newWindow', { incognito: true })
    const win = await until('private window', () => BaseWindow.getAllWindows().find(w => !before.has(w) && w.isVisible() && view('shell', w.id)))
    const shell = view('shell', win.id)
    const owner = (await state(shell)).windows[win.id]
    if (owner?.kind !== 'incognito' || shell.session.isPersistent()) throw Error('Expected a private window')
    created.add(win)
    const overlay = await until('private overlay', () => {
      const wc = view('overlay', win.id)
      return wc && !wc.isLoadingMainFrame() && wc
    })
    await invoke(shell, 'overlay.close')
    return { win, shell, overlay, profileId: owner.profileId }
  }
  const close = async ({ win, shell, overlay }, force = false) => {
    const pages = Object.values((await state(shell)).tabs).filter(tab => tab.windowScope === win.id).map(tab => webContents.fromId(tab.webContentsId ?? -1)).filter(Boolean)
    if (force) win.destroy()
    else win.close()
    await until('private window teardown', () => win.isDestroyed() && shell.isDestroyed() && overlay.isDestroyed() && pages.every(page => page.isDestroyed()))
    created.delete(win)
  }
  const open = async (shell, url) => {
    const id = await invoke(shell, 'tab.new', { url })
    const page = await until(url, async () => {
      const wc = webContents.fromId((await state(shell)).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getURL() === url && wc.getTitle() === 'Window session' && !wc.isLoadingMainFrame() && wc
    })
    return { id, page, session: page.session }
  }
  const write = ({ page }, value) => page.executeJavaScript(`(() => {
    const marker = ${JSON.stringify(value)}
    document.cookie = 'oa_window=' + marker + '; Max-Age=3600; Path=/; SameSite=Lax'
    localStorage.setItem('marker', marker)
    sessionStorage.setItem('marker', marker)
  })()`)
  const matches = async ({ page }, shared = null, own = null) => {
    const [cookie, local, session] = await page.executeJavaScript('[document.cookie, localStorage.getItem("marker"), sessionStorage.getItem("marker")]')
    return cookie === (shared ? 'oa_window=' + shared : '') && local === shared && session === own
  }
  const location = ({ page }) => page.executeJavaScript('navigator.permissions.query({ name: "geolocation" }).then(result => result.state)')
  const ownTab = async ({ win, shell }, { id }) => {
    const snapshot = await state(shell)
    const memory = await invoke(shell, 'browser.tabMemory')
    return Object.keys(snapshot.windows).length === 1 && !!snapshot.windows[win.id] && Object.keys(snapshot.tabs).length === 1 &&
      snapshot.tabs[id]?.windowScope === win.id && !snapshot.archive.length && memory.tabs.length === 1 && memory.tabs[0].tabId === id
  }
  const checks = {}
  try {
    await main('settings.update', { searchSuggestions: false })
    const origin = await serve()
    const neighbor = await serve()
    const privatePage = (owner, name) => open(owner.shell, origin + '/private-window-' + name)
    const rule = async (owner, permission) => (await invoke(owner.shell, 'browser.permissions')).find(r => r.origin === origin && r.permission === permission)?.setting
    const setLocation = (owner, setting) => invoke(owner.shell, 'browser.setPermission', { origin, permission: 'geolocation', setting })
    const retired = async session => until('private cookie removal', async () => !(await session.cookies.get({ url: origin, name: 'oa_window' })).length)
    const ordinary = await open(root, origin + '/regular')
    await write(ordinary, 'ordinary')
    const profileId = await main('profile.new', { name: 'Other' })
    const spaceId = await main('space.new', { name: 'Other', profileId })
    const other = await open(root, origin + '/other')
    await write(other, 'other')
    const isolated = await incognito()
    const separate = await privatePage(isolated, 'other')
    checks.otherClean = isolated.profileId === profileId && await matches(separate)
    await write(separate, 'isolated')
    checks.preventProfileRemoval = await main('profile.delete', { profileId }) === 'incognito' &&
      (await state(root)).profiles.some(p => p.id === profileId) && await ownTab(isolated, separate) && await matches(separate, 'isolated', 'isolated')
    await main('space.activate', { spaceId: primary.activeSpaceId })

    const first = await incognito()
    const a = await privatePage(first, 'first')
    checks.profileBoundary = first.profileId === primary.profileId && new Set([a.session, separate.session, ordinary.session, other.session]).size === 4 &&
      ordinary.session.isPersistent() && other.session.isPersistent() && !a.session.isPersistent() && !separate.session.isPersistent() && await matches(a)
    await write(a, 'first')
    await setLocation(first, 'block')
    await first.shell.executeJavaScript('localStorage.setItem("privateWindow", "first")')
    const second = await incognito(first.shell)
    const b = await privatePage(second, 'second')
    const listeners = a.session.listenerCount('will-download')
    checks.sameSession = a.session === b.session && !a.session.extensions.getAllExtensions().length && listeners > 0
    checks.uiIsolated = new Set([first.shell.session, second.shell.session, isolated.shell.session, root.session, a.session]).size === 5 &&
      first.shell.session === first.overlay.session && second.shell.session === second.overlay.session &&
      await first.overlay.executeJavaScript('localStorage.getItem("privateWindow") === "first"') &&
      await second.shell.executeJavaScript('localStorage.getItem("privateWindow") === null')
    checks.sharedStorage = requests.get('/private-window-second') === 'oa_window=first' && await matches(b, 'first')
    await write(b, 'second')
    checks.separateSessionStorage = await matches(a, 'second', 'first') && await matches(b, 'second', 'second')
    checks.ownTabs = await ownTab(first, a) && await ownTab(second, b) && await ownTab(isolated, separate)
    await until('private developer toolbar', () => second.shell.executeJavaScript('!!document.querySelector(".oa-dev-address")'))
    await invoke(second.shell, 'command.run', { id: 'tab.openLocation' })
    const suggestions = await until('private address suggestions', () => second.overlay.executeJavaScript(`(() => {
      const input = document.querySelector('.oa-dev-address input')
      const rows = Array.from(document.querySelectorAll('[data-cmd-index]'), option => option.innerText)
      if (input && input === document.activeElement && rows.length) return { rows, url: input.value, selected: input.selectionEnd - input.selectionStart }
    })()`))
    checks.privateLocation = suggestions.url === b.page.getURL() && suggestions.selected === suggestions.url.length &&
      suggestions.rows[0] === 'Window session' && suggestions.rows.length === 5 && suggestions.rows[1] === 'Privacy and security'
    await invoke(second.shell, 'overlay.close')
    const primaryName = (await state(root)).spaces.find(s => s.id === primary.activeSpaceId).name
    await invoke(first.shell, 'space.update', { spaceId: primary.activeSpaceId, name: 'Invalid' })
    await invoke(first.shell, 'folder.new', { spaceId: primary.activeSpaceId, tabIds: [ordinary.id], name: 'Invalid' })
    const unchanged = await state(root)
    checks.privateSelection = unchanged.spaces.find(s => s.id === primary.activeSpaceId).name === primaryName &&
      unchanged.tabs[ordinary.id].location === 'today' && !Object.keys(unchanged.folders).length &&
      !Object.keys((await state(first.shell)).lastSession.activeTabBySpace).length
    const { Menu } = req('electron')
    const popup = Menu.prototype.popup
    let opened = 0
    try {
      Menu.prototype.popup = options => { opened++; options?.callback?.() }
      await invoke(first.shell, 'command.run', { id: 'menu.tabs', arg: [a.id, b.id] })
      await invoke(first.shell, 'command.run', { id: 'menu.tab', arg: ordinary.id })
      await main('tab.menu', { tabId: b.id })
      await invoke(first.shell, 'tab.menu', { tabId: a.id })
      checks.menuOwner = opened === 1
    } finally {
      Menu.prototype.popup = popup
    }
    for (const [source, target] of [[first.shell, b], [root, a], [first.shell, ordinary], [isolated.shell, b]]) {
      await invoke(source, 'tab.rename', { tabId: target.id, title: 'Foreign action' })
      await invoke(source, 'tab.mute', { tabId: target.id })
      await invoke(source, 'tab.navigate', { tabId: target.id, input: origin + '/foreign-navigation' })
      await invoke(source, 'tab.close', { tabId: target.id })
    }
    checks.actionOwner = await ownTab(first, a) && await ownTab(second, b) && !requests.has('/foreign-navigation') &&
      (await Promise.all([[first.shell, a], [second.shell, b], [root, ordinary]].map(async ([shell, t]) => {
        const tab = (await state(shell)).tabs[t.id]
        return !!tab && !tab.muted && tab.customTitle !== 'Foreign action' && !t.page.isDestroyed()
      }))).every(Boolean)
    checks.sharedPermission = await rule(second, 'geolocation') === 'block' && await location(a) === 'denied' && await location(b) === 'denied'
    await invoke(second.shell, 'site.setPermission', { tabId: b.id, permission: 'popups', setting: 'allow' })
    await invoke(first.shell, 'site.setPermission', { tabId: b.id, permission: 'popups', setting: 'block' })
    checks.permissionOwner = !(await invoke(first.shell, 'site.permissions', { tabId: b.id })).length &&
      (await invoke(first.shell, 'site.permissions', { tabId: a.id })).some(row => row.permission === 'popups' && row.setting === 'allow') && await rule(second, 'popups') === 'allow'
    const differentOrigin = await open(second.shell, neighbor + '/private-window-neighbor')
    checks.permissionOrigin = await location(differentOrigin) === 'prompt'
    await invoke(second.shell, 'tab.close', { tabId: differentOrigin.id })
    await until('neighbor closed', () => differentOrigin.page.isDestroyed())
    checks.unaffected = !await rule(isolated, 'geolocation') && !await rule(isolated, 'popups') && await location(separate) === 'prompt' &&
      await location(ordinary) === 'prompt' && await location(other) === 'prompt'
    const file = req('node:path').join(app.getPath('userData'), 'state.json')
    const fs = req('node:fs')
    const disk = async title => {
      await main('tab.rename', { tabId: ordinary.id, title })
      const data = await until('regular state checkpoint', () => {
        const text = fs.existsSync(file) && fs.readFileSync(file, 'utf8')
        return text && text.includes(title) && text
      })
      return !data.includes('/private-window-')
    }
    checks.diskWhileOpen = await disk('With private windows')
    checks.hiddenFromRegular = !JSON.stringify(await state(root)).includes('/private-window-') && !(await invoke(first.shell, 'history.list', {})).length

    await close(first)
    checks.olderClosed = a.page.isDestroyed() && await ownTab(second, b) && await matches(b, 'second', 'second') && await location(b) === 'denied' &&
      await rule(second, 'popups') === 'allow' && b.session.listenerCount('will-download') === listeners
    const keeper = await incognito()
    await close(second)
    checks.blankKeeper = !Object.keys((await state(keeper.shell)).tabs).length && await rule(keeper, 'geolocation') === 'block' &&
      a.session.listenerCount('will-download') === listeners
    const kept = await privatePage(keeper, 'keeper')
    checks.firstPageAfterGap = kept.session === a.session && await matches(kept, 'second') && await location(kept) === 'denied' && await rule(keeper, 'popups') === 'allow'
    await close(keeper)

    const survivor = await incognito()
    const c = await privatePage(survivor, 'fresh')
    checks.afterLastClose = c.session !== a.session && await matches(c) && !await rule(survivor, 'geolocation') && !await rule(survivor, 'popups') && await location(c) === 'prompt'
    checks.firstRetired = await retired(a.session) && a.session.listenerCount('will-download') < listeners
    await write(c, 'survivor')
    const newer = await incognito()
    const d = await privatePage(newer, 'newer')
    await setLocation(newer, 'block')
    checks.reverseGrant = await matches(d, 'survivor') && await rule(survivor, 'geolocation') === 'block'
    await close(newer, true)
    checks.newerDestroyed = d.page.isDestroyed() && await ownTab(survivor, c) && await matches(c, 'survivor', 'survivor') && await location(c) === 'denied'
    const blank = await incognito()
    await close(survivor)
    checks.blankStillOwns = await rule(blank, 'geolocation') === 'block' && (await c.session.cookies.get({ url: origin, name: 'oa_window' }))[0]?.value === 'survivor'
    await close(blank)
    const final = await incognito()
    const fresh = await privatePage(final, 'after-blank')
    checks.blankClosedLast = fresh.session !== c.session && await matches(fresh) && !await rule(final, 'geolocation') && await retired(c.session)
    checks.otherSurvives = await ownTab(isolated, separate) && await matches(separate, 'isolated', 'isolated') && await location(separate) === 'prompt'
    await close(final)
    await close(isolated)
    checks.otherRetired = await retired(separate.session)
    checks.regularUnchanged = await matches(ordinary, 'ordinary', 'ordinary') && await matches(other, 'other', 'other')
    const history = async path => {
      const visits = await main('history.list', {})
      return visits.some(row => row.url === origin + path) && !visits.some(row => row.url.includes('/private-window-'))
    }
    checks.primaryHistory = await history('/regular')
    await main('space.activate', { spaceId })
    checks.otherHistory = await history('/other')
    await main('space.activate', { spaceId: primary.activeSpaceId })
    checks.noArchive = !(await state(root)).archive.some(row => row.url.includes('/private-window-'))
    checks.diskAfterClose = await disk('After private windows')
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const win of created) if (!win.isDestroyed()) win.close()
    for (const server of servers) server.close()
  }
}
