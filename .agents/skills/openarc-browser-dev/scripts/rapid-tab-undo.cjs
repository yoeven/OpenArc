const waitForStartup = require('./wait-for-startup.cjs')

// Exercise the registered keyboard handlers in the same main-process turn, before unload can finish.
module.exports = async (req, dir) => {
  const { app, ipcMain, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !globalThis.__prompts ||
      !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || initial.archive.length) throw Error('Start with an empty profile')
  const [win] = Object.keys(initial.windows)
  const focused = s => s.windows[win].focusedTabId
  const wc = (s, id) => webContents.fromId(s.tabs[id]?.webContentsId ?? -1)
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, ms = 3000) => {
    const end = performance.now() + ms
    do {
      const result = await read(await state())
      if (result) return result
      await delay(25)
    } while (performance.now() < end)
    return false
  }
  const key = (letter, shift = false, target = shell, isAutoRepeat = false) => {
    let used = false
    target.emit('before-input-event', { preventDefault: () => { used = true } },
      { type: 'keyDown', key: letter.toLowerCase(), code: 'Key' + letter, meta: process.platform === 'darwin', control: process.platform !== 'darwin', shift, isAutoRepeat })
    if (!used) throw Error('Unhandled shortcut ' + letter)
  }
  let held = false
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/Uncommitted' && !held) {
      held = true
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Rapid ' + request.url.slice(1) + '</title><textarea style="position:fixed;inset:0"></textarea>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  const add = async name => {
    const id = await invoke('tab.new', { url: base + name })
    if (!await until(s => focused(s) === id && wc(s, id)?.getTitle() === 'Rapid ' + name && !wc(s, id).isLoading())) throw Error('Page did not load ' + name)
    return id
  }
  const checks = {}
  const archive = s => s.archive.map(a => a.reopen?.id)
  const rows = s => Object.values(s.tabs).sort((a, b) => a.order - b.order).map(t => t.id).join()
  const burst = (...commands) => shell.executeJavaScript('Promise.all(' + JSON.stringify(commands) + '.map(id => window.openarc.invoke("command.run", { id })))')
  const capture = async (page, name) => req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), (await page.capturePage()).toPNG())
  const original = globalThis.__answer
  try {
    const library = await invoke('tab.new', { url: 'openarc://library/archive' })
    const view = await waitForStartup('Archive', async () => {
      const s = await state()
      const page = wc(s, library)
      return page?.getURL() === 'openarc://library/archive' && !page.isLoading() && await page.executeJavaScript('document.body.innerText.includes("Archived Tabs")') && page
    })
    view.setBackgroundThrottling(false)
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']
    const ids = []
    for (const name of names) ids.push(await add(name))
    const before = await state()
    const panelRows = () => shell.executeJavaScript(`Array.from(document.querySelectorAll('button[title="Restore"]'), button => button.parentElement.parentElement.querySelector('button[title^="http"]')?.title)`)
    const pageRows = () => view.executeJavaScript(`Array.from(document.querySelectorAll('button[title="Restore"]'), button => button.parentElement.querySelector('.truncate')?.textContent)`)
    const panelMatches = async expected => (await panelRows()).join() === expected.map(name => base + name).join()
    const pageMatches = async expected => (await pageRows()).join() === expected.map(name => 'Rapid ' + name).join()
    const page = wc(before, ids.at(-1))
    for (let i = 0; i < ids.length; i++) key('W', false, page)
    await invoke('command.run', { id: 'archive.view' })
    checks.individualCloses = !!await until(s => archive(s).join() === ids.join() && wc(s, focused(s)) === view)
    const after = await state()
    checks.archiveExactlyOnce = after.archive.length === ids.length && new Set(after.archive.map(a => a.id)).size === ids.length &&
      after.archive.every((a, i) => a.reason === 'closed' && a.url === base + names[i] && a.title === 'Rapid ' + names[i])
    checks.panelAll = !!await until(() => panelMatches(names))
    checks.pageAll = !!await until(() => pageMatches(names))
    const choose = (target, text) => target.executeJavaScript('[...document.querySelectorAll("button")].find(b => b.innerText.trim() === ' + JSON.stringify(text) + ')?.click()')
    await choose(shell, 'Filter')
    await until(() => shell.executeJavaScript('[...document.querySelectorAll("button")].some(b => b.innerText.trim() === "Closed")'))
    await choose(shell, 'Closed')
    await choose(view, 'Closed')
    const closedFilter = target => target.executeJavaScript('Array.from(document.querySelectorAll("button[aria-pressed=true]"), b => b.innerText.trim()).includes("Closed")')
    checks.closedFilter = !!await until(async () => await closedFilter(shell) && await closedFilter(view) && await panelMatches(names) && await pageMatches(names))
    await delay(220)
    await capture(shell, 'archived-panel')
    for (const [i, id] of ids.entries()) {
      key('Z')
      const s = await state()
      checks['undo' + names[i]] = focused(s) === id && !!s.tabs[id] && archive(s).join() === ids.slice(i + 1).join() &&
        !!await until(async () => await panelMatches(names.slice(i + 1)) && await pageMatches(names.slice(i + 1)))
    }
    const reopened = await state()
    checks.orderAndFocus = rows(reopened) === rows(before) && focused(reopened) === ids.at(-1) && !reopened.archive.length
    await shell.executeJavaScript('document.querySelector(\'button[aria-label="Close Library"]\')?.click()')
    const settledRows = () => shell.executeJavaScript('Array.from(document.querySelectorAll("[data-tab-row]")).filter(el => ' + JSON.stringify(ids) + '.includes(el.dataset.tabRow)).filter(el => el.parentElement.getBoundingClientRect().height >= 40 && el.getBoundingClientRect().width > 0).map(el => el.dataset.tabRow).join()')
    checks.sidebarRows = !!await until(async () => await settledRows() === ids.slice().reverse().join())
    await delay(230)
    await capture(shell, 'restored')

    const sentinel = await add('Sentinel')
    await invoke('tab.close', { tabId: sentinel })
    const quick = await add('Quick')
    const firstPage = wc(await state(), quick).id
    key('W')
    key('Z')
    checks.instantUndo = !!await until(s => focused(s) === quick && wc(s, quick) && wc(s, quick).id !== firstPage && archive(s)[0] === sentinel && !s.tabs[sentinel])
    key('Z', true)
    checks.redo = !!await until(s => !s.tabs[quick] && archive(s).slice(0, 2).join() === [quick, sentinel].join())
    key('Z')
    checks.undoAfterRedo = !!await until(s => focused(s) === quick && archive(s)[0] === sentinel)
    const positions = rows(await state())
    const wave = ['tab.close', 'tab.close', 'tab.close']
    await burst(...wave, 'tab.undo', 'tab.undo', 'tab.undo')
    const last = await state()
    checks.immediateTripleUndo = rows(last) === positions && focused(last) === quick && archive(last).join() === sentinel
    await burst('tab.close', 'tab.reopenClosed')
    const restored = await state()
    checks.shiftCommandT = rows(restored) === positions && focused(restored) === quick && archive(restored).join() === sentinel
    key('W', false, shell, true)
    checks.heldKey = !!(await state()).tabs[quick]

    const url = base + 'Uncommitted'
    const loading = await invoke('tab.new', { url })
    if (!await until(() => held)) throw Error('No pending navigation')
    await burst('tab.close')
    const pending = await state()
    checks.pendingIsArchived = !pending.tabs[loading] && pending.archive[0]?.url === url && pending.archive[0].reopen?.id === loading
    key('Z')
    checks.reopenLoading = !!await until(s => focused(s) === loading && wc(s, loading)?.getTitle() === 'Rapid Uncommitted' && !archive(s).includes(loading))

    const draft = await add('Draft')
    const editor = wc(await state(), draft)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) editor.sendInputEvent({ type, x: 32, y: 32, clickCount: 1, button: 'left' })
    if (!await until(() => editor.executeJavaScript('navigator.userActivation.hasBeenActive && document.activeElement.tagName === "TEXTAREA"'))) throw Error('Draft focus')
    await editor.insertText('Keep this draft')
    await editor.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())')
    globalThis.__answer = 1
    const promptCount = () => globalThis.__prompts.filter(p => p.message === 'Close this tab?').length
    const prompts = promptCount()
    await burst('tab.close', 'tab.close', 'tab.undo')
    const cancelled = await state()
    checks.cancelStopsBurst = promptCount() === prompts + 1 && focused(cancelled) === draft && archive(cancelled).join() === sentinel &&
      !editor.isDestroyed() && await editor.executeJavaScript('document.querySelector("textarea").value === "Keep this draft"')
    await editor.executeJavaScript('window.onbeforeunload = null')
    const other = await add('Other')
    const otherWc = wc(await state(), other)
    const frame = otherWc.mainFrame
    const send = frame.send
    const delayed = []
    frame.send = function (channel, ...args) {
      if (channel === 'openarc-check-storage') delayed.push(() => send.call(frame, channel, ...args))
      else return send.call(frame, channel, ...args)
    }
    try {
      key('W')
      key('W')
      await invoke('tab.activate', { tabId: ids[1] })
    } finally {
      frame.send = send
      for (const resume of delayed) resume()
    }
    checks.selectionChanged = delayed.length === 1 && !!await until(s => !s.tabs[other]) && focused(await state()) === ids[1] && !!(await state()).tabs[ids[1]]
    const first = await add('Twin')
    const second = await add('Twin')
    await burst('tab.close', 'tab.close')
    const same = await state()
    checks.duplicateLinks = archive(same).slice(0, 2).join() === [first, second].join() && same.archive[0].url === same.archive[1].url &&
      same.archive[0].id !== same.archive[1].id && !!await until(async () => (await pageRows()).filter(t => t === 'Rapid Twin').length === 2)
    key('Z')
    checks.firstTwin = !!await until(async s => focused(s) === first && archive(s)[0] === second && (await pageRows()).filter(t => t === 'Rapid Twin').length === 1)
    await invoke('tab.activate', { tabId: library })
    await view.executeJavaScript(`document.querySelector('button[title="Restore"]').click()`)
    checks.restoreSecondTwin = !!await until(s => focused(s) === second && s.tabs[first] && !archive(s).includes(first) && !archive(s).includes(second))
    const profileTab = await add('Profile')
    await burst('tab.close', 'tab.undo')
    const home = initial.windows[win].activeSpaceId
    const work = await invoke('profile.new', { name: 'Other profile' })
    await invoke('space.new', { name: 'Work', profileId: work })
    key('Z', true)
    const separate = await state()
    checks.redoIsolated = separate.windows[win].profileId === work && !!separate.tabs[profileTab] && !archive(separate).includes(profileTab)
    await invoke('space.activate', { spaceId: home })
    key('Z', true)
    checks.redoRetained = !!await until(s => archive(s)[0] === profileTab && !s.tabs[profileTab])

    // Opening a pane is the last undoable step, however long the user then works in it.
    const asked = message => globalThis.__prompts.filter(p => p.message === message).length
    const loaded = (id, name) => until(s => wc(s, id)?.getTitle() === 'Rapid ' + name && !wc(s, id).isLoading() && wc(s, id), 10000)
    const edit = async (page, text) => {
      page.focus()
      await page.executeJavaScript('document.querySelector("textarea").focus()', true)
      if (!await until(() => page.executeJavaScript('navigator.userActivation.hasBeenActive && document.activeElement.tagName === "TEXTAREA"'))) throw Error('Pane focus')
      if (!text) return
      let noticed = false
      const notice = (event, live) => { noticed ||= event.sender === page && !!live.formEdited }
      ipcMain.on('tab-live-state', notice)
      try {
        await page.insertText(text)
        if (!await until(() => noticed)) throw Error('Pane edit was not noticed')
      } finally {
        ipcMain.off('tab-live-state', notice)
      }
    }
    const typed = (page, text) => !page.isDestroyed() && page.executeJavaScript('document.querySelector("textarea").value === ' + JSON.stringify(text))
    const start = await add('Start')
    await invoke('split.add', { tabId: start })
    const pane = focused(await state())
    await invoke('overlay.close')
    await invoke('tab.navigate', { tabId: pane, input: base + 'Pane' })
    if (pane === start || !await loaded(pane, 'Pane')) throw Error('No split pane')
    const paneUrl = base + 'Pane'
    const saved = s => s.archive.filter(a => a.url === paneUrl)
    const dialogs = globalThis.__prompts.length
    key('Z')
    checks.undoPane = !!await until(s => !s.tabs[pane] && s.tabs[start] && !s.tabs[start].splitId && focused(s) === start)
    checks.undoPaneArchived = saved(await state()).length === 1 && globalThis.__prompts.length === dialogs
    key('Z', true)
    checks.redoPane = !!await until(s => s.tabs[pane]?.url === paneUrl && s.tabs[pane].splitId && s.tabs[pane].splitId === s.tabs[start].splitId && !saved(s).length)
    await invoke('tab.activate', { tabId: pane })
    let live = await loaded(pane, 'Pane')
    if (!live) throw Error('Redo did not return the page the user left')
    checks.redoPaneLoads = live.getURL() === paneUrl
    await edit(live)
    await live.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())')
    globalThis.__answer = 1
    let count = asked('Close this tab?')
    key('Z')
    checks.undoAsksPage = !!await until(() => asked('Close this tab?') === count + 1) && (await state()).tabs[pane]?.webContentsId === live.id && !live.isDestroyed()
    await live.executeJavaScript('window.onbeforeunload = null')
    await edit(live, 'Pane draft')
    // Steps that leave the page alone stay in the same turn and never ask.
    await invoke('tab.rename', { tabId: pane, title: 'Named' })
    count = globalThis.__prompts.length
    key('Z')
    checks.undoRenameInstant = (await state()).tabs[pane]?.customTitle === null && globalThis.__prompts.length === count && await typed(live, 'Pane draft')
    globalThis.__answer = 0
    count = asked('Undo and close this page?')
    key('Z')
    checks.undoDraftCancelled = asked('Undo and close this page?') === count + 1 && !!(await state()).tabs[pane]?.splitId && !!await typed(live, 'Pane draft')
    globalThis.__answer = 1
    key('Z')
    checks.undoDraftAccepted = !!await until(s => !s.tabs[pane] && focused(s) === start && saved(s).length === 1) && asked('Undo and close this page?') === count + 2

    // Undo reopens a closed tab. Redo must close the page it has become.
    const again = await add('Again')
    await burst('tab.close', 'tab.undo')
    await invoke('tab.navigate', { tabId: again, input: base + 'Later' })
    live = await loaded(again, 'Later')
    await edit(live, 'Later draft')
    globalThis.__answer = 0
    count = asked('Redo and close this page?')
    key('Z', true)
    checks.redoDraftCancelled = !!await until(() => asked('Redo and close this page?') === count + 1) && !!await typed(live, 'Later draft')
    globalThis.__answer = 1
    key('Z', true)
    checks.redoLatestPage = !!await until(s => !s.tabs[again] && s.archive[0]?.reopen?.id === again && s.archive[0].url === base + 'Later')

    // Another profile cannot keep the page, so taking a move back reloads it.
    await invoke('settings.update', { confirmProfileMove: false })
    const target = (await state()).spaces.find(sp => sp.profileId === work).id
    const mover = await add('Mover')
    await invoke('tab.moveToSpace', { tabId: mover, spaceId: target })
    if (!await until(s => s.tabs[mover]?.profileId === work)) throw Error('Tab did not move')
    await invoke('space.activate', { spaceId: target })
    await invoke('tab.activate', { tabId: mover })
    live = await loaded(mover, 'Mover')
    await edit(live, 'Work draft')
    globalThis.__answer = 0
    count = asked('Undo and reload this page?')
    key('Z')
    checks.undoMoveCancelled = asked('Undo and reload this page?') === count + 1 && (await state()).tabs[mover].profileId === work && !!await typed(live, 'Work draft')
    globalThis.__answer = 1
    key('Z')
    checks.undoMoveAccepted = !!await until(s => s.tabs[mover]?.profileId !== work && s.tabs[mover]?.spaceId === home)
    return { checks, closed: after.archive.length, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    globalThis.__answer = original
    server.close()
    server.closeAllConnections()
  }
}
