const waitForStartup = require('./wait-for-startup.cjs')

// Run via main-eval.mjs in a fresh isolated instance.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const originalAnswer = globalThis.__answer
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Requires a blank profile')
  const checks = {}
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (test) => {
    for (let i = 0; i < 100; i++) {
      const value = await test(await state())
      if (value) return value
      await wait(35)
    }
    return false
  }
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/redirect') return response.writeHead(302, { Location: '/child' }).end()
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<!doctype html><title>History ${request.url}</title>
      <style>body{padding:40px;font:16px system-ui}a{display:block;width:200px;padding:15px}</style>
      <a id="open" target="_blank" href="/redirect">Open child</a>
      <a id="next" href="/next">Visit next page</a>
      <a id="hash" href="#section">Visit fragment</a>
      <button id="script" style="padding:14px" onclick="window.open('/script')">Scripted child</button>
      <input id="draft" style="padding:14px">`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const focused = (s, id) => Object.values(s.windows).some((w) => w.focusedTabId === id)
  const ready = (s, id, path) => {
    const tab = s.tabs[id]
    const wc = tab?.webContentsId && webContents.fromId(tab.webContentsId)
    return wc && focused(s, id) && !wc.isLoading() && wc.getURL() === base + path && tab.url === wc.getURL() && wc
  }
  const at = (id, path) => until((s) => ready(s, id, path))
  const initialPage = (id, path) => waitForStartup(path, async () => {
    const wc = ready(await state(), id, path)
    return wc && wc.getTitle() === 'History ' + path && wc
  })
  const click = async (wc, id, modifiers = []) => {
    const rect = await wc.executeJavaScript('document.getElementById("' + id + '").getBoundingClientRect().toJSON()')
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
      wc.sendInputEvent({ type, modifiers, x: Math.round(rect.x + 30), y: Math.round(rect.y + 16), clickCount: 1, button: 'left' })
    }
  }
  const openChild = async (parent, button = 'open') => {
    const before = (await state()).tabs
    await click(parent, button)
    const path = button === 'open' ? '/child' : '/script'
    const id = await until((s) => Object.keys(s.tabs).find((id) => !before[id] && ready(s, id, path)))
    if (!id) throw Error('Expected a focused new tab at ' + path)
    return id
  }
  const buttons = 'document.querySelector(\'button[title^="Toggle Sidebar"]\').parentElement.querySelectorAll("button")'
  const toolbar = (id, back, forward) => until(async (s) => focused(s, id) && s.tabs[id]?.canGoBack === back && s.tabs[id]?.canGoForward === forward &&
    shell.executeJavaScript(`!${buttons}[1].disabled === ${back} && !${buttons}[2].disabled === ${forward}`))
  const clickBack = () => shell.executeJavaScript(buttons + '[1].click()')
  try {
    const source = await invoke('tab.new', { url: base + '/source' })
    const parent = await initialPage(source, '/source')
    const parentSession = parent.session
    checks.initial = await toolbar(source, false, false)
    await parent.executeJavaScript('document.getElementById("draft").value = "keep"')
    const child = await openChild(parent)
    const page = await at(child, '/child')
    checks.noopener = await page.executeJavaScript('window.opener === null')
    checks.noSyntheticHistory = !page.navigationHistory.canGoBack()
    checks.backEnabled = await toolbar(child, true, false)
    if (dir) req('node:fs').writeFileSync(dir + '/child.png', await require('./capture-view.cjs')(shell))
    await page.executeJavaScript('history.back()')
    await wait(200)
    checks.domBackStays = (await at(child, '/child')) === page && !page.isDestroyed()
    await click(page, 'next')
    checks.childNavigation = !!(await at(child, '/next')) && page.navigationHistory.canGoBack()
    await clickBack()
    checks.nativeBack = !!(await at(child, '/child')) && await toolbar(child, true, true)
    await invoke('command.run', { id: 'tab.forward' })
    checks.nativeForward = !!(await at(child, '/next')) && await toolbar(child, true, false)
    await invoke('command.run', { id: 'tab.back' })
    checks.rootAgain = !!(await at(child, '/child')) && await toolbar(child, true, true)
    await clickBack()
    checks.returnToSource = await until((s) => !s.tabs[child] && focused(s, source) && page.isDestroyed())
    checks.originalDocument = (await at(source, '/source')) === parent && await parent.executeJavaScript('document.getElementById("draft").value === "keep"')
    checks.sourceHistory = await toolbar(source, false, false)

    const ordinary = await invoke('tab.new', { url: base + '/plain', afterTabId: source })
    const plain = await at(ordinary, '/plain')
    checks.plainDisabled = await toolbar(ordinary, false, false)
    await invoke('tab.back', { tabId: ordinary })
    await wait(150)
    checks.plainStays = (await at(ordinary, '/plain')) === plain
    await click(plain, 'hash')
    checks.fragment = !!(await at(ordinary, '/plain#section')) && await toolbar(ordinary, true, false)
    await clickBack()
    checks.fragmentBack = !!(await at(ordinary, '/plain')) && await toolbar(ordinary, false, true)
    await click(plain, 'next')
    checks.forwardCleared = !!(await at(ordinary, '/next')) && await toolbar(ordinary, true, false)

    await invoke('tab.activate', { tabId: source })
    await at(source, '/source')
    const middle = await openChild(parent, 'script')
    const middlePage = await at(middle, '/script')
    const nested = await openChild(middlePage, 'script')
    const nestedPage = await at(nested, '/script')
    checks.nestedBack = await toolbar(nested, true, false)
    checks.nestedOpener = await nestedPage.executeJavaScript('!!window.opener')
    await invoke('tab.activate', { tabId: ordinary })
    checks.unrelatedSelected = (await at(ordinary, '/next')) === plain
    await invoke('tab.activate', { tabId: nested })
    checks.nestedReactivated = await toolbar(nested, true, false)
    await click(nestedPage, 'draft')
    await nestedPage.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())')
    const prompts = globalThis.__prompts.length
    globalThis.__answer = 1
    await clickBack()
    checks.cancelPrompt = await until(() => globalThis.__prompts.length > prompts && globalThis.__prompts.at(-1).message === 'Close this tab?')
    checks.cancelKeepsChild = (await at(nested, '/script')) === nestedPage && await toolbar(nested, true, false)
    globalThis.__answer = 0
    await invoke('command.run', { id: 'tab.back' })
    checks.returnToMiddle = await until((s) => !s.tabs[nested] && focused(s, middle) && nestedPage.isDestroyed() && !!s.tabs[ordinary] && !!s.tabs[source])
    checks.confirmPrompt = globalThis.__prompts.length === prompts + 2 && globalThis.__prompts.at(-1).message === 'Close this tab?'
    globalThis.__answer = originalAnswer
    checks.middleBack = await toolbar(middle, true, false)
    await clickBack()
    checks.returnToRoot = await until((s) => !s.tabs[middle] && focused(s, source) && middlePage.isDestroyed() && !!s.tabs[ordinary])

    const swipe = await openChild(parent)
    const swipePage = await at(swipe, '/child')
    checks.swipeReady = await toolbar(swipe, true, false)
    swipePage.debugger.attach('1.3')
    const wheel = deltaX => swipePage.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 310, y: 66, deltaX, deltaY: 0 })
    await wheel(-60)
    await wait(450)
    checks.shortSwipe = !!(await state()).tabs[swipe]
    await wheel(-340)
    checks.swipeToSource = await until(s => !s.tabs[swipe] && focused(s, source) && swipePage.isDestroyed())

    const saved = await openChild(parent)
    const savedPage = await at(saved, '/child')
    await invoke('tab.pin', { tabId: saved })
    checks.pinProtected = await toolbar(saved, false, false)
    await click(savedPage, 'next')
    checks.pinNavigates = !!(await at(saved, '/next'))
    await invoke('tab.activate', { tabId: source })
    await at(source, '/source')
    checks.sleep = await invoke('browser.unloadTab', { tabId: saved }) === 1
    await invoke('command.run', { id: 'space.reset' })
    await invoke('tab.activate', { tabId: saved })
    const reset = await at(saved, '/child')
    checks.sleepReset = !!reset && await toolbar(saved, false, false)
    if (reset) {
      await click(reset, 'next')
      await at(saved, '/next')
      await invoke('command.run', { id: 'space.reset' })
      checks.visibleReset = !!(await at(saved, '/child')) && await toolbar(saved, false, false)
    }
    await invoke('tab.activate', { tabId: source })
    await at(source, '/source')
    const beforeClick = (await state()).tabs
    await click(parent, 'next', ['meta'])
    const background = await until(s => Object.keys(s.tabs).find(id => !beforeClick[id] && s.tabs[id].url === base + '/next' && !s.tabs[id].loading))
    checks.background = !!background && focused(await state(), source)
    if (background) {
      checks.backgroundSleep = await invoke('browser.unloadTab', { tabId: background }) === 1
      await invoke('tab.activate', { tabId: background })
      checks.wake = !!(await at(background, '/next')) && await toolbar(background, true, false)
      await clickBack()
      checks.backgroundReturn = await until(s => !s.tabs[background] && focused(s, source))
    }
    const orphan = await openChild(parent)
    checks.beforeSourceClose = await toolbar(orphan, true, false)
    await invoke('tab.close', { tabId: source })
    checks.sourceClosed = await until((s) => !s.tabs[source])
    checks.orphanDisabled = await toolbar(orphan, false, false)
    await invoke('command.run', { id: 'tab.back' })
    await wait(150)
    checks.orphanStays = !!(await at(orphan, '/child')) && !!(await state()).tabs[ordinary]
    const profileId = await invoke('profile.new', { name: 'History separation' })
    const spaceId = await invoke('space.new', { name: 'Isolated', profileId })
    const other = await invoke('tab.new', { url: base + '/isolated' })
    await initialPage(other, '/isolated')
    await invoke('tab.move', { tabId: ordinary, location: 'today', spaceId, index: 0 })
    await invoke('tab.activate', { tabId: ordinary })
    const moved = await at(ordinary, '/next')
    checks.profileMoved = !!moved && moved.session !== parentSession
    await invoke('tab.navigate', { tabId: ordinary, input: base + '/private' })
    checks.laterVisit = !!(await at(ordinary, '/private'))
    await invoke('tab.activate', { tabId: other })
    await at(other, '/isolated')
    checks.profileSleep = await invoke('browser.unloadTab', { tabId: ordinary }) === 1
    await invoke('tab.undo')
    await invoke('tab.activate', { tabId: ordinary })
    const undone = await at(ordinary, '/next')
    checks.profileUndo = !!undone && undone.session === parentSession && !undone.navigationHistory.getAllEntries().some(e => e.url.endsWith('/private'))
    return { checks, failed: Object.keys(checks).filter((key) => !checks[key]) }
  } finally {
    globalThis.__answer = originalAnswer
    server.close()
    server.closeAllConnections()
  }
}
