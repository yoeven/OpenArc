// Keep an open picker and its input while a second UI action changes its backing data.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !process.env.OA_TEST_WINDOW) throw Error('Use a fresh development fixture')
  const ui = view => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + view))
  const shell = ui('shell')
  const bar = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const read = expression => bar.executeJavaScript(expression)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await fn()
      if (result) return result
      await wait(45)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length || initial.archive.length) throw Error('Requires an empty profile')
  const checks = {}
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>RemoveFixture ' + request.url.slice(1) + '</title>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const loaded = async (id, name) => {
    const tab = (await state()).tabs[id]
    return tab?.url === base + '/' + name && tab.title === 'RemoveFixture ' + name && !tab.loading
  }
  const has = name => read('Array.from(document.querySelectorAll("[data-cmd-index]")).some(row => row.innerText.includes(' + JSON.stringify('RemoveFixture ' + name) + '))')
  const input = 'document.querySelector("input[role=combobox]")'
  const remember = () => read('window.field = ' + input + '; window.field === document.activeElement')
  const same = () => read('window.field === document.activeElement && window.field.value === "RemoveFixture"')
  const detach = () => until(() => !win.contentView.children.some(v => v.webContents === bar), 'dismissed editor')
  try {
    await act('settings.update', { searchSuggestions: false })
    const active = await act('tab.new', { url: base + '/history' })
    const visits = () => act('history.list', {})
    await until(() => loaded(active, 'history'), 'history page')
    // The provisional URL title also ends in "history". Wait for the searchable title before leaving.
    const past = await until(async () => (await visits()).find(h => h.url === base + '/history' && h.title === 'RemoveFixture history'), 'history visit')
    await act('tab.navigate', { tabId: active, input: base + '/archive' })
    await until(() => loaded(active, 'archive'), 'archive page')
    await act('tab.close', { tabId: active })
    const archived = await until(async () => (await state()).archive.find(item => item.url.endsWith('/archive')), 'archive record')
    const archiveVisit = (await visits()).find(h => h.url.endsWith('/archive'))
    if (archiveVisit) await act('history.delete', { id: archiveVisit.id })
    const live = await act('tab.new', { url: base + '/live' })
    await until(() => loaded(live, 'live'), 'current tab')
    await act('command.run', { id: 'tab.new' })
    await until(() => read('!!' + input + ' && document.activeElement === ' + input), 'focused bar')
    await remember()
    await bar.insertText('RemoveFixture')
    await until(same, 'typed query in the focused bar')
    for (const name of ['history', 'archive', 'live']) await until(() => has(name), name + ' result')
    await act('history.delete', { id: past.id })
    await wait(350)
    checks.clearedHistory = !await has('history') && await has('archive') && await has('live') && await same()
    await act('archive.delete', { id: archived.id })
    await wait(350)
    checks.clearedArchive = !await has('archive') && await has('live') && await same()
    const next = await act('profile.new', { name: 'Isolated picker' })
    const spaceId = initial.spaces[0].id
    await act('space.update', { spaceId, profileId: next })
    await wait(450)
    checks.newSurvives = await same() && !await has('history') && !await has('archive')
    await act('overlay.close')
    await detach()
    await act('overlay.open', { kind: 'commandBar', mode: 'current', tabId: live, query: base + '/live' })
    await until(() => read(input + '?.value === ' + JSON.stringify(base + '/live')), 'URL edit')
    await act('space.update', { spaceId, profileId: initial.profiles[0].id })
    await wait(330)
    checks.oldEditorClosed = !win.contentView.children.some(v => v.webContents === bar)
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
