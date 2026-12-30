const startup = require('./wait-for-startup.cjs')

// Delay only the picker's view of settings or the selected profile. All pages are synthetic.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Expected isolated browser')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || Object.keys(initial.windows).length !== 1) throw Error('Start with a blank window')
  const home = initial.spaces[0].id
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      if (await fn()) return
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const requests = []
  const sessions = []
  let pending
  const docs = { name: 'Manuals', keyword: '@docs', url: 'https://manual.example.test/?q=%s' }
  const seed = async (name) => {
    const id = await act('tab.new', { url: 'about:blank' })
    const ses = webContents.fromId((await state()).tabs[id].webContentsId).session
    sessions.push(ses)
    ses.protocol.handle('https', async request => {
      requests.push(request.url)
      const url = new URL(request.url)
      if (['suggestqueries.google.com', 'api.bing.com'].includes(url.hostname)) {
        const text = url.searchParams.get('q') ?? url.searchParams.get('query')
        if (text.startsWith('delayed')) await pending.promise
        return Response.json([text, [text + ' reply']])
      }
      return new Response('<title>' + name + ' handbook</title>', { headers: { 'Content-Type': 'text/html' } })
    })
    const url = docs.url.replace('%s', name + '+sample')
    await act('tab.navigate', { tabId: id, input: url })
    await startup('seed ' + name, async () => (await act('history.list', {})).some(h => h.url === url && h.title === name + ' handbook'))
    await act('tab.navigate', { tabId: id, input: 'about:blank' })
    await until(async () => (await state()).tabs[id].url === 'about:blank', 'navigate away')
  }
  const field = () => bar.executeJavaScript(`(() => {
    const input = document.activeElement
    return { label: input?.getAttribute('aria-label'), text: input?.value, rows: [...document.querySelectorAll('[data-cmd-index]')].map(r => r.innerText).join('|') }
  })()`)
  const key = key => bar.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ' + JSON.stringify(key) + ', bubbles: true, cancelable: true }))')
  const open = async (site = false) => {
    await act('command.run', { id: 'tab.new' })
    await until(async () => (await field()).text === '', 'new picker')
    if (site) {
      await bar.insertText('@docs')
      await key('Tab')
      await until(async () => (await field()).label === 'Search Manuals', 'enter site')
    }
  }
  const close = async () => {
    await act('overlay.close')
    await wait(300)
  }
  const hold = async fn => {
    const send = bar.send
    const queue = []
    bar.send = function (event, ...args) {
      if (event === 'statePatch') queue.push(structuredClone(args))
      else send.call(this, event, ...args)
    }
    try {
      await fn()
      if (!queue.length) throw Error('No held state patch')
    } finally {
      bar.send = send
      for (const args of queue) send.call(bar, 'statePatch', ...args)
    }
  }
  try {
    await act('settings.update', { searchEngine: 'google', siteSearches: [docs], searchSuggestions: false })
    await seed('home')
    const profileId = await act('profile.new', { name: 'Alternate' })
    const other = await act('space.new', { name: 'Other', icon: '●', profileId })
    await seed('alternate')
    for (const site of [false, true]) {
      const name = site ? 'site' : 'history'
      await act('space.activate', { spaceId: home })
      await open(site)
      await bar.insertText('sam')
      await until(async () => (await field()).rows.includes(site ? 'home sample' : 'home handbook'), name + ' before switch')
      await hold(async () => {
        await act('space.activate', { spaceId: other })
        await bar.insertText('p')
        await wait(350)
        const f = await field()
        checks[name + 'Isolated'] = f.text === 'samp' && !f.rows.includes('alternate')
      })
      await until(async () => (await field()).rows.includes(site ? 'alternate sample' : 'alternate handbook'), name + ' after switch')
      const current = await field()
      checks[name + 'Updated'] = current.text === 'samp' && !current.rows.includes('home')
      if (site && dir) req('node:fs').writeFileSync(dir + '/site.png', await require('./capture-view.cjs')(bar))
      await close()
    }
    await open()
    await bar.insertText('alternate')
    const remove = `document.querySelector('[aria-label="Remove from History"]')`
    const recorded = async () => (await act('history.list', {})).some(h => h.title === 'alternate handbook')
    await until(() => bar.executeJavaScript('!!' + remove), 'alternate history row')
    await hold(async () => {
      await act('space.activate', { spaceId: home })
      await act('space.activate', { spaceId: other })
      await bar.executeJavaScript(remove + '.click()')
      await wait(180)
      checks.staleRemoval = await recorded()
    })
    if (checks.staleRemoval) {
      await wait(180)
      await until(() => bar.executeJavaScript('!!' + remove), 'refreshed history row')
      await bar.executeJavaScript(remove + '.click()')
      await until(async () => !await recorded(), 'remove after refresh')
      checks.freshRemoval = (await field()).text === 'alternate'
    }
    await close()
    await act('settings.update', { searchSuggestions: true })
    await hold(async () => {
      await act('space.activate', { spaceId: home })
      await open()
      await bar.insertText('roundtripquery')
      await act('space.activate', { spaceId: other })
      await wait(400)
      checks.roundTripLocal = !requests.some(u => u.includes('roundtripquery'))
    })
    await wait(300)
    checks.roundTripStillLocal = (await field()).text === 'roundtripquery' && !requests.some(u => u.includes('roundtripquery'))
    await bar.insertText('x')
    await until(() => requests.some(u => u.includes('roundtripqueryx')), 'fresh edit after round trip')
    checks.roundTripEdit = requests.filter(u => u.includes('roundtripqueryx')).length === 1
    await close()
    const destination = initial.spaces[0].name
    const reviews = await act('folder.new', { spaceId: other, name: 'Reviews' })
    await act('folder.new', { spaceId: other, parentId: reviews, name: 'Cafe\u0301' })
    const similar = await act('folder.new', { spaceId: home, name: 'Old Reviews' })
    await act('folder.new', { spaceId: home, parentId: similar, name: 'Café' })
    for (const [name, text, title] of [
      ['restore', 'Reopen Last Closed Tab', 'Restore Last Closed Tab'],
      ['reload', 'Hard Reload Page', 'Force Refresh the Page'],
      ['copy', 'Copy Current URL as Markdown', 'Copy URL as Markdown'],
      ['spaceTheme', 'Edit Space Theme...', 'Edit Theme…'],
      ['downloads', 'Downloads', 'View Downloads…'],
      ['settings', 'Browser Settings', 'Settings'],
      ['preferences', 'Settings…', 'Open General Preferences'],
      ['inspect', 'Inspect Element', 'Inspect Elements'],
      ['shortcuts', 'Keyboard Shortcuts', 'Edit Keyboard Shortcuts'],
      ['move', 'Move to Today in ' + destination.slice(0, -1), 'Move to Today in'],
      ['focus', 'Focus on ' + destination, 'Focus on'],
      ['folderPin', 'Pin to Reviews/Café', 'Pin to'],
      ['folderOpen', 'Open Other / Reviews / Caf', 'Open'],
      ['folderParent', 'Open Reviews/', 'Open'],
      ['customSite', 'Search Manuals', 'Search Manuals']
    ]) {
      await open()
      const before = requests.length
      await bar.insertText(text)
      await wait(370)
      const current = await field()
      checks[name + 'First'] = current.rows.startsWith(title)
      checks[name + 'Local'] = !requests.slice(before).some(url => new URL(url).searchParams.get('q') === text)
      if (name.startsWith('folder')) {
        const top = current.rows.split('|')[0].normalize()
        checks[name + 'Destination'] = top.includes('Other') && top.includes('Reviews') && top.includes('Café') && !top.includes('Old Reviews')
        if (dir && name === 'folderPin') req('node:fs').writeFileSync(dir + '/pin-path.png', await require('./capture-view.cjs')(bar))
      }
      if (dir && name === 'restore') req('node:fs').writeFileSync(dir + '/menu-query.png', await require('./capture-view.cjs')(bar))
      await close()
    }
    await open()
    const start = requests.length
    await bar.insertText('Reviews/Café')
    await wait(370)
    const paths = (await field()).rows.split('|').filter(row => row.startsWith('Open'))
    checks.folderPath = paths.length === 1 && paths[0].includes('Other') && !paths[0].includes('Old Reviews')
    checks.folderPathLocal = !requests.slice(start).some(url => new URL(url).searchParams.get('q') === 'Reviews/Café')
    await close()
    const suggest = text => act('search.suggest', { text })
    const beforePaths = requests.length
    await suggest('Open Renamed/Café')
    await suggest('Reviews/Caf')
    checks.mainFolderPathLocal = requests.length === beforePaths
    checks.otherSuggestions = (await suggest('audio/video')).includes('audio/video reply')
    for (const [text, change] of [['delayedengine', { searchEngine: 'bing' }], ['delayedpreference', { searchSuggestions: false }]]) {
      pending = Promise.withResolvers()
      await open()
      await bar.insertText(text)
      await until(() => requests.some(u => u.includes(text)), 'pending suggestion')
      await hold(async () => {
        await act('settings.update', change)
        pending.resolve()
        await wait(220)
        const f = await field()
        checks[text] = f.text === text && !f.rows.includes('reply')
      })
      await close()
    }
    await act('settings.update', { searchEngine: 'google', searchSuggestions: true })
    await open()
    await hold(async () => {
      await act('settings.update', { siteSearches: [docs, { ...docs, name: 'Private', keyword: 'localkeyword' }] })
      await bar.insertText('localkeyword')
      await wait(380)
      checks.freshShortcutLocal = !requests.some(u => u.includes('localkeyword')) && (await field()).text === 'localkeyword'
    })
    await close()
    await act('settings.update', { searchSuggestions: false })
    await open()
    await bar.insertText('search manuals')
    await until(async () => (await field()).rows.startsWith('Search Manuals'), 'site action')
    await key('ArrowDown')
    await key('ArrowUp')
    await until(async () => (await field()).text === 'Search Manuals', 'chosen site action')
    await act('settings.update', { siteSearches: [{ ...docs, url: 'https://edited.example.test/?q=%s' }] })
    await wait(260)
    await key('Enter')
    await wait(180)
    const stale = await field()
    checks.changedAction = stale.text === 'search manuals' && stale.label === 'Search or Enter URL'
    if (checks.changedAction) {
      await key('ArrowDown')
      await key('Enter')
      await until(async () => (await field()).label === 'Search Manuals', 'choose edited site')
      checks.chooseAgain = true
    }
    await close()
    await act('settings.update', { siteSearches: [docs] })
    await open()
    await bar.insertText('chosen provider')
    await until(async () => (await field()).rows.startsWith('chosen provider'), 'literal search')
    await key('ArrowDown')
    await key('ArrowUp')
    await act('settings.update', { searchEngine: 'bing' })
    await wait(260)
    await key('Enter')
    await wait(350)
    checks.chosenProvider = !requests.some(u => u.includes('chosen%20provider')) && (await field()).text === 'chosen provider'
    await close()
    await act('settings.update', { searchEngine: 'google' })
    for (const site of [true, false]) {
      const name = site ? 'shortcut' : 'engine'
      const text = name + ' draft'
      await open(site)
      await bar.insertText(text)
      await until(async () => (await field()).rows.includes(text), name + ' search row')
      await wait(150)
      const before = Object.keys((await state()).tabs).length
      const sent = () => requests.filter(u => u.includes(name + '%20draft'))
      await hold(async () => {
        await act('settings.update', site ? { siteSearches: [{ ...docs, url: 'https://new.example.test/?q=%s' }] } : { searchEngine: 'bing' })
        await key('Enter')
        await wait(350)
        checks[name + 'Held'] = !(sent().length) && (await field()).text === text && Object.keys((await state()).tabs).length === before
      })
      if (!checks[name + 'Held']) {
        await close()
        continue
      }
      await until(async () => (await field()).label === 'Search or Enter URL', name + ' refresh')
      if (site) {
        checks.shortcutReset = (await field()).text === text && !sent().length
        await key('Enter')
        await wait(350)
        checks.noFallbackSearch = (await field()).text === text && !sent().length && Object.keys((await state()).tabs).length === before
        await act('space.activate', { spaceId: home })
        await wait(300)
        await key('Enter')
        await wait(350)
        checks.noFallbackAfterSwitch = !sent().length
        checks.keptDraftAfterSwitch = (await field()).text === text && Object.keys((await state()).tabs).length === before
        await close()
        await act('space.activate', { spaceId: other })
      } else {
        await key('Enter')
        await until(() => sent().length, 'confirmed new engine')
        checks.engineRetry = sent().length === 1 && new URL(sent()[0]).hostname === 'www.bing.com'
      }
    }
    await wait(300)
    for (const [keyword, label, host] of [['@docs', 'Manuals', 'new.example.test'], ['google', 'Google', 'www.google.com']]) {
      await open()
      await bar.insertText(keyword)
      await key('Tab')
      await until(async () => (await field()).label === 'Search ' + label, label)
      await bar.insertText('confirmed ' + label)
      await key('Enter')
      await wait(360)
      const matches = requests.filter(u => u.includes('confirmed%20' + label))
      checks[label] = matches.length === 1 && new URL(matches[0]).hostname === host
      if (!checks[label]) await close()
    }
    await act('space.activate', { spaceId: home })
    const count = Object.keys((await state()).tabs).length
    await open()
    await bar.executeJavaScript(`(() => {
      document.execCommand('insertText', false, 'Select Next Space')
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })()`)
    await wait(550)
    const after = await state()
    checks.fastMenuCommand = Object.values(after.windows)[0].activeSpaceId === other && Object.keys(after.tabs).length === count
    checks.noMenuSearch = !requests.some(url => new URL(url).searchParams.get('q') === 'Select Next Space')
    await act('space.activate', { spaceId: home })
    const typed = 'bücher.test/東京'
    const url = new URL('https://' + typed).href
    const id = await act('tab.new', { url })
    await until(async () => (await act('history.list', {})).some(h => h.url === url), 'international visit')
    const results = text => act('search.query', { text, limit: 5 })
    checks.internationalTab = (await results('BÜCH'))[0]?.tabId === id
    checks.internationalPath = (await results(typed)).some(r => r.tabId === id)
    await open()
    await bar.insertText('büch')
    await until(async () => (await field()).rows.includes('Switch to Tab'), 'international Switch to Tab')
    await act('tab.rename', { tabId: id, title: 'Updated handbook' })
    await wait(300)
    const changed = await field()
    checks.internationalRename = changed.rows.includes('Updated handbook') && changed.rows.includes('Switch to Tab')
    if (dir) req('node:fs').writeFileSync(dir + '/international-rename.png', await require('./capture-view.cjs')(bar))
    await act('tab.navigate', { tabId: id, input: 'about:blank' })
    await until(async () => (await state()).tabs[id].url === 'about:blank', 'leave international page')
    await wait(200)
    const departed = await field()
    checks.internationalDeparture = departed.text === 'büch' && !departed.rows.includes('Switch to Tab')
    await close()
    await act('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'domain', value: 'bücher.test' }], destination: 'space:' + other }
    ] } })
    checks.internationalVisit = (await results('bu\u0308cher.test')).some(r => r.kind === 'history' && r.url === url)
    await act('space.activate', { spaceId: other })
    checks.internationalProfile = !(await results('bücher')).some(r => r.url === url)
    await act('space.activate', { spaceId: home })
    const landed = async (space, session) => {
      const s = await state()
      const tab = s.tabs[Object.values(s.windows)[0].focusedTabId]
      return tab?.url === url && tab.spaceId === space && webContents.fromId(tab.webContentsId)?.session === session && !tab.loading
    }
    await open()
    await bar.insertText(typed)
    await wait(350)
    const history = '[aria-label="Remove from History"]'
    checks.internationalChoice = await bar.executeJavaScript('!!document.querySelector(' + JSON.stringify(history) + ')')
    if (checks.internationalChoice) {
      if (dir) req('node:fs').writeFileSync(dir + '/international.png', await require('./capture-view.cjs')(bar))
      await bar.executeJavaScript('document.querySelector(' + JSON.stringify(history) + ').closest("[data-cmd-index]").click()')
      await until(() => landed(home, sessions[0]), 'history stays in original account')
      checks.internationalHistorySession = true
    } else await close()
    await open()
    // A bare .test name opens over HTTP. Only HTTPS is intercepted here.
    await bar.insertText('https://' + typed)
    await wait(350)
    await key('Enter')
    await until(() => landed(other, sessions[1]), 'direct input follows the domain rule')
    checks.internationalRoute = true
    const encoded = 'https://manual.example.test/find?q=C%2B%2B+guide&src=tab'
    const guide = await act('tab.new', { url: encoded })
    await until(async () => (await act('history.list', {})).some(h => h.url === encoded), 'encoded query visit')
    checks.encodedTab = (await results('c++ guide')).some(r => r.tabId === guide && r.url === encoded)
    await act('tab.navigate', { tabId: guide, input: 'about:blank' })
    await until(async () => (await state()).tabs[guide].url === 'about:blank', 'leave encoded page')
    checks.encodedHistory = (await results('C++ guide')).some(r => r.kind === 'history' && r.url === encoded)
    await act('space.activate', { spaceId: home })
    checks.encodedProfile = !(await results('C++ guide')).some(r => r.url === encoded)
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    pending?.resolve()
    for (const ses of sessions) ses.protocol.unhandle('https')
  }
}
