// Run via main-eval in a fresh isolated profile. All requests are loopback.
module.exports = async req => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const shells = () => webContents.getAllWebContents().filter(wc => wc.getURL().includes('view=shell'))
  const [regular] = shells()
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async read => {
    for (let n = 0; n < 120; n++) {
      const result = await read()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out ' + read)
  }
  const requests = []
  const server = req('node:http').createServer((request, response) => {
    requests.push(request.method + ' ' + request.url)
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>' + request.url + '</title><form method="POST" action="/submit"><input name="message"></form>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const checks = {}
  const exercise = async (shell, mode) => {
    const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
    const state = () => act('state.get')
    const initial = await state()
    if (Object.keys(initial.tabs).length) throw Error('Requires empty ' + mode + ' window')
    const win = Object.values(initial.windows).find(w => w.kind === mode)
    if (!win) throw Error('Missing test window')
    const owner = Object.keys(initial.windows).find(key => initial.windows[key] === win)
    const focused = async () => (await state()).windows[owner].focusedTabId
    const at = (id, path) => until(async () => {
      const tab = (await state()).tabs[id]
      const wc = webContents.fromId(tab?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getURL() === base + path && tab.url === wc.getURL() && wc
    })
    const duplicate = async (id, command = false) => {
      const previous = (await state()).tabs
      if (command) await act('command.run', { id: 'tab.duplicate' })
      else await act('tab.duplicate', { tabId: id })
      const tabs = (await state()).tabs
      const copy = Object.values(tabs).find(t => !previous[t.id])
      if (!copy) throw Error('Expected one copy')
      return copy
    }
    const show = async (id, path) => {
      await act('tab.activate', { tabId: id })
      return at(id, path)
    }
    const source = await act('tab.new', { url: base + '/a' })
    const page = await at(source, '/a')
    await page.loadURL(base + '/b')
    await at(source, '/b')
    await page.loadURL(base + '/c')
    await at(source, '/c')
    await act('tab.back', { tabId: source })
    await at(source, '/b')
    await page.executeJavaScript('document.querySelector("input").value = "keep on source"')
    // A desktop-level test window can be occluded by macOS independently of its active page.
    const content = BaseWindow.getAllWindows().find(w => w.id === Number(owner)).contentView
    const sourceView = await until(() => content.children.find(v => v.webContents === page && v.getVisible()))
    const before = requests.filter(x => x === 'GET /b').length
    const copy = await duplicate(source, true)
    await wait(150)
    checks[mode + 'Background'] = await focused() === source && !copy.live && !copy.webContentsId && content.children.includes(sourceView) && sourceView.getVisible() && requests.filter(x => x === 'GET /b').length === before
    checks[mode + 'Scope'] = copy.windowScope === (mode === 'main' ? null : Number(owner)) && copy.profileId === (await state()).tabs[source].profileId
    const clone = await show(copy.id, '/b')
    checks[mode + 'Independent'] = clone !== page && clone.session === page.session && await clone.executeJavaScript('document.querySelector("input").value === ""')
    checks[mode + 'History'] = clone.navigationHistory.canGoBack() && clone.navigationHistory.canGoForward() && clone.navigationHistory.length() === 3
    if (checks[mode + 'History']) {
      await act('tab.back', { tabId: copy.id })
      await at(copy.id, '/a')
      await act('tab.forward', { tabId: copy.id })
      await at(copy.id, '/b')
      await act('tab.forward', { tabId: copy.id })
      await at(copy.id, '/c')
      checks[mode + 'Movement'] = page.getURL() === base + '/b' && page.navigationHistory.getActiveIndex() === 1 && await page.executeJavaScript('document.querySelector("input").value === "keep on source"')
    }
    if (mode !== 'main') return
    if (await act('browser.unloadTab', { tabId: source }) !== 1) throw Error('Expected background page to sleep')
    const sleeping = await duplicate(source)
    checks.sleepingBackground = await focused() === copy.id && page.isDestroyed() && !sleeping.live
    const restored = await show(sleeping.id, '/b')
    checks.sleepingHistory = restored.navigationHistory.canGoBack() && restored.navigationHistory.canGoForward()
    const post = await act('tab.new', { url: base + '/form' })
    const form = await at(post, '/form')
    await form.executeJavaScript('document.querySelector("input").value="draft"; document.forms[0].submit()')
    await at(post, '/submit')
    const submitted = await duplicate(post)
    const result = await show(submitted.id, '/submit')
    checks.noPostReplay = requests.filter(x => x === 'POST /submit').length === 1 && requests.includes('GET /submit') && result.navigationHistory.canGoBack()
    await result.loadURL('data:text/html,<title>Private data</title>')
    await result.loadURL(base + '/ordinary')
    await at(submitted.id, '/ordinary')
    const restricted = await duplicate(submitted.id)
    const ordinary = await show(restricted.id, '/ordinary')
    checks.excludeNonWebHistory = result.navigationHistory.canGoBack() && !ordinary.navigationHistory.canGoBack()
    await act('app.newWindow', { incognito: true })
  }
  try {
    await exercise(regular, 'main')
    const incognito = await until(() => shells().find(w => w !== regular && !w.isLoading()))
    await exercise(incognito, 'incognito')
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
