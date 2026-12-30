// Run through main-eval in an empty development profile. All HTTPS responses are synthetic.
module.exports = async (req, dir) => {
  const { app, webContents, session } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const view = (name) => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const query = (text, limit = 15) => act('search.query', { text, limit })
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (condition, label) => {
    for (let i = 0; i < 150; i++) {
      if (await condition()) return
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const loaded = (id, url) => until(async () => {
    const tab = (await state()).tabs[id]
    return tab?.url === url && tab.title === 'Fixture' && !tab.loading
  }, url)
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires an empty profile')
  await act('settings.update', { searchEngine: 'google', searchSuggestions: true })
  const blank = await act('tab.new', { url: 'about:blank' })
  const ses = webContents.fromId((await state()).tabs[blank].webContentsId).session
  const profileId = await act('profile.new', { name: 'Second' })
  const other = session.fromPartition((await state()).profiles.find(p => p.id === profileId).partition)
  if (other === ses) throw Error('Requires separate sessions')
  const checks = {}
  const samples = {}
  const requests = []
  const intercept = profile => request => {
    const url = new URL(request.url)
    if (url.hostname === 'suggestqueries.google.com' || url.hostname === 'api.bing.com') {
      requests.push([profile, url.hostname, url.searchParams.get('q') ?? url.searchParams.get('query')])
      return Response.json(['rankprobe', [' Rankprobe ', ' One ', 'one', 'ONE', 'Two']])
    }
    return new Response('<!doctype html><title>Fixture</title>', { headers: { 'Content-Type': 'text/html' } })
  }
  ses.protocol.handle('https', intercept('default'))
  other.protocol.handle('https', intercept('other'))
  try {
    const hostUrl = 'https://www.youtube.com/watch?v=fixture'
    const host = await act('tab.new', { url: hostUrl })
    await loaded(host, hostUrl)
    const newer = []
    for (let i = 0; i < 9; i++) {
      const tabId = await act('tab.new', { url: 'about:blank' })
      await act('tab.rename', { tabId, title: 'YouTube notes www.you ' + i })
      newer.push(tabId)
    }
    const { tabs } = await state()
    checks.setup = newer.every(id => tabs[id].customTitle.startsWith('YouTube') && tabs[id].lastActiveAt > tabs[host].lastActiveAt)
    for (const limit of [5, 15]) {
      const rows = await query('you', limit)
      samples[limit] = rows.map(r => r.kind + ' ' + r.title)
      checks['host' + limit] = rows.length <= limit && rows[0]?.kind === 'tab' && rows[0].tabId === host && rows.some(r => newer.includes(r.tabId))
      for (const text of ['www.you', 'https://www.you']) {
        const explicit = await query(text, limit)
        checks[text + limit] = explicit.find(r => r.kind === 'tab')?.tabId === host
      }
    }

    const pathUrl = 'https://fixture.example/%E6%9D%B1%E4%BA%AC'
    const tabId = await act('tab.new', { url: pathUrl })
    await act('tab.rename', { tabId, title: 'ÉCOLE' })
    await loaded(tabId, pathUrl)
    const hasTab = async text => (await query(text)).some(r => r.kind === 'tab' && r.tabId === tabId)
    checks.path = await hasTab('東京')
    checks.composed = await hasTab('école')
    checks.decomposed = await hasTab('e\u0301cole')

    await act('command.run', { id: 'tab.new' })
    await until(() => bar.executeJavaScript('document.activeElement?.matches("input[role=combobox]") && document.activeElement.value === ""'), 'empty focused Command Bar')
    await bar.executeJavaScript('window.testInput = document.querySelector("input[role=combobox]"); window.testInput.focus()')
    await bar.insertText('rankprobe')
    for (let i = 0; i < 60; i++) {
      await wait(50)
      samples.suggestions = await bar.executeJavaScript('Array.from(document.querySelectorAll("[data-cmd-index]"), el => el.textContent)')
      if (requests.length && samples.suggestions.includes('Two')) break
    }
    checks.suggestions = requests.length > 0 && samples.suggestions.join('|') === 'rankprobe|One|Two'
    if (dir) req('node:fs').writeFileSync(dir + '/suggestions.png', await require('./capture-view.cjs')(bar))

    // Carry the local query across profile and preference changes. Only a fresh edit may contact a provider.
    let text = 'rankprobe'
    const retained = async () => bar.executeJavaScript('document.activeElement === window.testInput && window.testInput.value === ' + JSON.stringify(text))
    const local = async change => {
      const before = requests.length
      await change()
      await wait(500)
      return await retained() && requests.length === before && !await bar.executeJavaScript('Array.from(document.querySelectorAll("[data-cmd-index]")).some(el => el.textContent === "Two")')
    }
    const edit = async (letter, profile, host) => {
      const before = requests.length
      text += letter
      await bar.insertText(letter)
      for (let i = 0; i < 60 && requests.length === before; i++) await wait(50)
      return await retained() && requests.length === before + 1 && requests.at(-1).join('|') === [profile, host, text].join('|')
    }
    checks.switchLocal = await local(() => act('space.new', { name: 'Second', profileId }))
    checks.switchEdit = await edit('b', 'other', 'suggestqueries.google.com')
    checks.returnLocal = await local(() => act('space.activate', { spaceId: initial.spaces[0].id }))
    checks.returnEdit = await edit('a', 'default', 'suggestqueries.google.com')
    checks.engineLocal = await local(() => act('settings.update', { searchEngine: 'bing' }))
    const stale = async (searchEngine, searchSuggestions) => {
      const overlayId = await bar.executeJavaScript('Number(document.querySelector("[data-scroll-behind]").dataset.scrollBehind)')
      const context = { overlayId, profileId: initial.profiles[0].id, spaceId: initial.spaces[0].id, spaceRevision: Object.values((await state()).windows)[0].spaceRevision ?? 0 }
      const payload = { text, context, searchEngine, searchSuggestions }
      const before = requests.length
      const answer = await bar.executeJavaScript('window.openarc.invoke("search.suggest", ' + JSON.stringify(payload) + ')')
      return Number.isInteger(overlayId) && !answer.length && requests.length === before
    }
    checks.staleEngine = await stale('google', true)
    checks.engineEdit = await edit('e', 'default', 'api.bing.com')
    checks.disabled = await local(async () => {
      await act('settings.update', { searchSuggestions: false })
      await wait(200)
      text += 'n'
      await bar.insertText('n')
    })
    checks.enabledLocal = await local(() => act('settings.update', { searchSuggestions: true }))
    checks.stalePreference = await stale('bing', false)
    checks.enabledEdit = await edit('d', 'default', 'api.bing.com')
    checks.restoreEngineLocal = await local(() => act('settings.update', { searchEngine: 'google' }))
    await bar.executeJavaScript('window.testInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))')
    const submitted = () => state().then(s => Object.values(s.tabs).some(t => t.url === 'https://www.google.com/search?q=' + text))
    for (let i = 0; i < 50 && !await submitted(); i++) await wait(50)
    checks.explicitSubmit = await submitted()

    // Escape preserves site search text locally. Only a new edit can request default-engine suggestions.
    await act('command.run', { id: 'tab.new' })
    await until(() => bar.executeJavaScript('document.activeElement?.matches("input[role=combobox]") && document.activeElement.value === ""'), 'reopened Command Bar')
    await bar.executeJavaScript('window.testInput = document.activeElement; true')
    const key = key => bar.executeJavaScript('testInput.dispatchEvent(new KeyboardEvent("keydown", { key: ' + JSON.stringify(key) + ', bubbles: true, cancelable: true }))')
    await bar.insertText('github.com')
    await key('Tab')
    await until(() => bar.executeJavaScript('testInput === document.activeElement && testInput.getAttribute("aria-label") === "Search GitHub"'), 'GitHub site search')
    text = 'siteprobe'
    await bar.insertText(text)
    checks.siteEscapeLocal = await local(() => key('Escape')) && await bar.executeJavaScript('testInput.getAttribute("aria-label") === "Search or Enter URL"')
    checks.siteEscapeEdit = await edit('x', 'default', 'suggestqueries.google.com')
    const docs = { keyword: '@docs', name: 'Manuals', url: 'https://manual.example.test/?q=%s' }
    await act('settings.update', { siteSearches: [docs] })
    await bar.executeJavaScript('testInput.select()')
    text = '@docs'
    checks.shortcutLocal = await local(() => bar.insertText(text))
    await key('Tab')
    await until(() => bar.executeJavaScript('testInput.getAttribute("aria-label") === "Search Manuals"'), 'custom site search')
    text = 'keep this draft'
    checks.shortcutTermsLocal = await local(() => bar.insertText(text))
    checks.removedShortcutLocal = await local(() => act('settings.update', { siteSearches: [] })) &&
      await bar.executeJavaScript('testInput.getAttribute("aria-label") === "Search or Enter URL"')
    // "js" is not a public suffix, so the text is a search with suggestions.
    checks.fileName = (await query('node.js'))[0]?.kind === 'search'
    const asked = requests.length
    checks.fileNameSuggestions = (await act('search.suggest', { text: 'node.js' })).length > 0 && requests.length === asked + 1 && requests.at(-1)[2] === 'node.js'
    samples.requests = requests
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]), samples }
  } finally {
    ses.protocol.unhandle('https')
    other.protocol.unhandle('https')
  }
}
