// Run via main-eval.mjs in a fresh isolated instance.
const startup = require('./wait-for-startup.cjs')
const openWindow = require('./open-test-window.cjs')

module.exports = async (require) => {
  const { app, webContents } = require('electron')
  if (!app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const inv = (...args) => action(shell, ...args),
    state = () => inv('state.get'),
    delay = (ms) => new Promise((r) => setTimeout(r, ms))
  await inv('settings.update', { searchSuggestions: false })
  const start = await state()
  if (Object.keys(start.tabs).length || start.profiles.length !== 1) throw Error('must start blank')
  const out = { extensions: Object.values(start.extensions).map((x) => x.map?.((y) => y.name)) }

  const checks = {}
  const { readFileSync } = require('fs')
  const dir = app.getPath('userData')
  await inv('settings.update', { downloadPath: dir, askWhereToSave: false })
  const server = require('node:http').createServer((request, response) => {
    if (request.url === '/private.txt') return response.writeHead(200, { 'Content-Disposition': 'attachment; filename="private.txt"' }).end('file')
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Profile fixture</title>Hello')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const add = (url) => inv('tab.new', { url })
  const page = async (id) => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
  const loaded = async (id, path) => {
    for (let i = 0; i < 150; i++) {
      const wc = await page(id)
      if (wc && !wc.isDestroyed() && !wc.isLoading() && wc.getURL() === base + path && wc.getTitle() === 'Profile fixture') return wc
      await delay(50)
    }
    throw Error('Timed out loading profile fixture ' + path)
  }
  const visits = async () => (await inv('history.list', {})).map((h) => h.url)
  const spaceId = start.spaces[0].id
  try {
    const first = await add(base + '/default')
    const original = (await loaded(first, '/default')).session
    await original.cookies.set({ url: base, name: 'marker', value: 'keep' })
    const profileId = await inv('profile.new', { name: 'Temporary' })
    const alt = await inv('space.new', { name: 'Other', profileId })
    const tmp = await add(base + '/separate')
    await loaded(tmp, '/separate')
    checks.history = (await visits()).includes(base + '/separate') && !(await visits()).includes(base + '/default')
    checks.search = (await inv('search.query', { text: 'default' })).every((r) => r.kind !== 'history')
    await inv('tab.navigate', { tabId: tmp, input: base + '/more' })
    await loaded(tmp, '/more')
    checks.searchMatch = (await inv('search.query', { text: 'separate' })).some((r) => r.kind === 'history' && r.url === base + '/separate')
    await inv('profile.clearData', { profileId, what: ['history'] })
    await inv('space.activate', { spaceId })
    checks.preserved = (await visits()).includes(base + '/default')
    const another = await add(base + '/probe')
    await inv('space.update', { spaceId, profileId })
    const after = await state()
    const next = await add('about:blank')
    checks.switched = after.tabs[another].profileId === profileId && (await page(another)).session !== original && (await state()).tabs[next].profileId === profileId
    await inv('profile.delete', { profileId })
    await delay(500)
    checks.defaultCookies = !!(await original.cookies.get({ url: base, name: 'marker' })).length
    checks.fallback = (await state()).tabs[tmp].profileId === start.profiles[0].id && (await page(next)).session === original
    await inv('tab.rename', { tabId: next, title: 'Edited' })
    const last = await add('about:blank')
    await inv('tab.undo')
    checks.unrelated = !!(await state()).tabs[last] && !(await state()).tabs[next].customTitle
    await inv('tabs.move', { tabIds: [next, last], spaceId, location: 'pinned', index: 0 })
    await delay(400)
    const pinned = await state()
    checks.multiMove = pinned.tabs[next].order < pinned.tabs[last].order && pinned.tabs[last].location === 'pinned'
    const toggle = () => shell.executeJavaScript('document.querySelector("button[aria-expanded]")?.click()')
    await toggle()
    await delay(600)
    const visible = await shell.executeJavaScript('Array.from(document.querySelectorAll("[data-tab-row]"),el=>el.dataset.tabRow)')
    checks.collapsed = (await state()).spaces[0].pinnedOpen === false && visible.includes(last) && !visible.includes(next)
    await toggle()
    await delay(450)
    await inv('tab.undo')
    const unpinned = await state()
    checks.multiUndo = [next, last].every((id) => unpinned.tabs[id].location === 'today')
    await inv('split.addMany', { tabId: first, tabIds: [next, last], direction: 'row', position: 'end' })
    const grouped = await state()
    const group = grouped.splits[grouped.tabs[first].splitId]
    const expected = [first, next, last]
    checks.multiSplit = group?.direction === 'row' && group.tabIds.length === expected.length && expected.every((id, i) => group.tabIds[i] === id && grouped.tabs[id].splitId === group.id)
    await inv('tab.undo')
    const undone = await state()
    checks.multiSplitUndo = !!group && !undone.splits[group.id] && expected.every((id) => undone.tabs[id]?.splitId === null)
    await inv('split.add', { tabId: next, withTabId: last })
    await inv('split.add', { tabId: first, withTabId: last })
    await inv('tab.undo')
    const split = (await state()).tabs[next].splitId
    checks.split = !!split && (await state()).tabs[last].splitId === split
    await inv('tab.clearToday', { spaceId })
    checks.cleared = !(await state()).tabs[first]
    await inv('tab.undo')
    const restored = await state()
    checks.bulk = [first, another, next, last].every((id) => !!restored.tabs[id])
    await inv('tab.redo')
    checks.redo = !(await state()).tabs[first] && !!(await state()).tabs[tmp]
    await inv('space.activate', { spaceId: alt })
    const a = await add(base + '/same')
    const b = await add(base + '/same')
    await delay(500)
    for (const tabId of [a, b]) await inv('tab.close', { tabId })
    await inv('tab.reopenClosed')
    checks.sameUrl = (await state()).archive.filter((a) => a.url === base + '/same').length === 1
    const background = await inv('tab.new', { url: base + '/regular', background: true })
    await loaded(background, '/regular')
    const { win: owner, shell: inc } = await openWindow(require, 'incognito', () => inv('app.newWindow', { incognito: true }))
    const id = await action(inc, 'tab.new', { url: 'about:blank' })
    checks.privateRecent = !(await action(inc, 'state.get')).lastSession.mru.length && !(await action(inc, 'search.query', { text: '' })).length && !(await state()).lastSession.mru.includes(id)
    const privatePage = await startup('Incognito tab', async () => {
      const tab = (await action(inc, 'state.get')).tabs[id]
      const wc = webContents.fromId(tab?.webContentsId ?? -1)
      return tab?.windowScope === owner.id && wc && !wc.isDestroyed() && !wc.isLoading() && wc.getURL() === 'about:blank' && wc
    })
    if (privatePage.session.isPersistent() || privatePage.session === inc.session) throw Error('Expected an isolated Incognito page')
    const regularMemory = await inv('browser.tabMemory')
    const privateMemory = await action(inc, 'browser.tabMemory')
    checks.privateMemory = !regularMemory.tabs.some((t) => t.tabId === id) && privateMemory.tabs.some((t) => t.tabId === id) && privateMemory.tabs.every((t) => t.tabId === id)
    checks.privateUnload = regularMemory.tabs.some((t) => t.tabId === background && !t.visible) &&
      await action(inc, 'browser.unloadTab', { tabId: background }) === 0 &&
      await inv('browser.unloadTab', { tabId: background }) === 1
    // Use a committed, same-origin document. Opaque blank pages cannot initiate loopback downloads.
    await action(inc, 'tab.navigate', { tabId: id, input: base + '/private-source' })
    const sourceReady = () => !privatePage.isDestroyed() && privatePage.getURL() === base + '/private-source' && !privatePage.isLoading() && privatePage.getTitle() === 'Profile fixture'
    for (let i = 0; i < 100 && !sourceReady(); i++) await delay(50)
    if (!sourceReady() || (await action(inc, 'state.get')).tabs[id]?.webContentsId !== privatePage.id) throw Error('Private download source failed to load')
    privatePage.downloadURL(base + '/private.txt')
    let file
    for (let i = 0; i < 100; i++) {
      file = (await action(inc, 'state.get')).downloads.find(d => d.url === base + '/private.txt')
      if (file && file.state !== 'progressing') break
      await delay(50)
    }
    checks.privateList = file?.state === 'completed' && file.receivedBytes === 4 && !(await state()).downloads.length
    await action(inc, 'tab.close', { tabId: id })
    await delay(900)
    await inv('tab.reopenClosed')
    checks.incognito = !(await state()).tabs[id] && !readFileSync(require('path').join(dir, 'state.json'), 'utf8').includes(base + '/private.txt')
    return { checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    server.close()
  }
}
